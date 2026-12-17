import type { MemoryCore } from '../core/memory-core.js';
import type { MigrationAuditReport } from './audit-report.js';
import type { StorageLayoutConfig } from '../core/types/storage-layout.js';
import type { PersonaChangeResult } from '../core/persona/persona-manager.js';
import type { LegacyClueGraph } from '../core/clue-graph.js';
import { readLegacyLedger, readLegacyLedgerClueGraph } from './legacy-ledger.js';
import { prepareLegacyImport } from './importer.js';

export interface LegacyLedgerMigrationOptions {
  readonly migrationRunId: string;
  readonly tzAssumption?: string;
  readonly layout?: StorageLayoutConfig;
  readonly startedAtUtc?: string;
  readonly completedAtUtc?: string;
}

export interface LegacyLedgerMigrationResult {
  readonly applied: boolean;
  readonly report: MigrationAuditReport;
  readonly itemCount: number;
  readonly sourceCount: number;
  readonly tombstoneCount: number;
  readonly personaAdded: number;
  readonly personaSkipped: number;
  readonly warnings: readonly string[];
}

/**
 * Controlled one-way import of the legacy jingjing-memory ledger into the
 * active TS store. Reads legacy strictly read-only; writes through
 * MemoryCore.applyLegacyImport (single engine, one transaction). Re-running
 * the same migrationRunId is a no-op for items and for personas.
 */
export async function runLegacyLedgerMigration(
  core: MemoryCore,
  dbPath: string,
  options: LegacyLedgerMigrationOptions,
): Promise<LegacyLedgerMigrationResult> {
  const tzAssumption = options.tzAssumption ?? 'Asia/Shanghai';
  let state = core.readState();
  const existing = state.migrationReports[options.migrationRunId];
  if (existing !== undefined) {
    await attachLegacyLedgerClueGraph(core, dbPath, options.migrationRunId, {
      tzAssumption,
      ...(options.layout !== undefined ? { layout: options.layout } : {}),
    });
    return {
      applied: false,
      report: existing,
      itemCount: Object.values(state.items).filter((i) => i.migrationRunId === options.migrationRunId).length,
      sourceCount: Object.values(state.sources).filter((s) => s.provenance === 'legacy_import').length,
      tombstoneCount: Object.keys(state.tombstones).length,
      personaAdded: 0,
      personaSkipped: 0,
      warnings: [],
    };
  }

  const startedAtUtc = options.startedAtUtc ?? core.nowUtc();
  const completedAtUtc = options.completedAtUtc ?? core.nowUtc();
  const extract = readLegacyLedger(dbPath, { tzAssumption, ...(options.layout !== undefined ? { layout: options.layout } : {}) });
  const plan = prepareLegacyImport(extract.records, {
    migrationRunId: options.migrationRunId,
    tzAssumption,
    startedAtUtc,
    completedAtUtc,
    salt: state.salt,
    ...(state.tombstones.length > 0 ? { existingTombstones: state.tombstones } : {}),
    ...(state.suppressions.length > 0 ? { existingSuppressions: state.suppressions } : {}),
  });
  if (plan.report.unaccountedCount !== 0) {
    throw new Error(`Legacy import audit has ${plan.report.unaccountedCount} unaccounted rows; refusing to apply.`);
  }
  const appliedResult = await core.applyLegacyImport(plan);
  if (!appliedResult.applied) {
    // A concurrent/repeated run won the race. Return its report without touching personas.
    state = core.readState();
    return {
      applied: false,
      report: appliedResult.report,
      itemCount: Object.values(state.items).filter((i) => i.migrationRunId === options.migrationRunId).length,
      sourceCount: Object.values(state.sources).filter((s) => s.provenance === 'legacy_import').length,
      tombstoneCount: Object.keys(state.tombstones).length,
      personaAdded: 0,
      personaSkipped: 0,
      warnings: [...extract.warnings],
    };
  }

  let personaAdded = 0;
  let personaSkipped = 0;
  const warnings: string[] = [...extract.warnings];
  state = core.readState();
  const existingSelf = new Set(state.personaEntries.filter((e) => e.partition === 'self').map((e) => e.content));
  for (const seed of extract.personaSelf) {
    if (existingSelf.has(seed.content)) {
      personaSkipped += 1;
      continue;
    }
    const result: PersonaChangeResult = await core.applyPersonaChange({
      actor: 'jingjing_owner',
      action: 'add',
      partition: 'self',
      id: `legacy-self:${seed.legacyId}`,
      key: `legacy-core-rule:${seed.legacyId}`,
      content: seed.content,
      priority: seed.priority,
    });
    if (result.ok) {
      personaAdded += 1;
      existingSelf.add(seed.content);
    } else {
      warnings.push(`persona ${seed.legacyId}: ${result.reasonCode ?? 'failed'} ${result.reasonSummary ?? ''}`);
    }
  }
  if (extract.personaCore.length > 0) {
    await core.seedPersonaCore(
      extract.personaCore.map((seed) => ({
        id: `legacy-core:${seed.legacyId}`,
        key: `legacy-core-rule:${seed.legacyId}`,
        content: seed.content,
        priority: seed.priority,
      })),
    );
  }

  // Maintain the working-memory/flush clock so imported createdSeq values do
  // not appear infinitely recent relative to the fresh state's eventSeq=0.
  const maxSeq = Math.max(0, ...Object.values(core.readState().items).map((item) => item.createdSeq ?? 0));
  await core.store.transact((draft) => {
    if (draft.eventSeq < maxSeq) draft.eventSeq = maxSeq;
  });

  await attachLegacyLedgerClueGraph(core, dbPath, options.migrationRunId, {
    tzAssumption,
    ...(options.layout !== undefined ? { layout: options.layout } : {}),
  });

  state = core.readState();
  return {
    applied: true,
    report: appliedResult.report,
    itemCount: Object.values(state.items).filter((i) => i.migrationRunId === options.migrationRunId).length,
    sourceCount: Object.values(state.sources).filter((s) => s.provenance === 'legacy_import').length,
    tombstoneCount: Object.keys(state.tombstones).length,
    personaAdded,
    personaSkipped,
    warnings,
  };
}

/** Map legacy clue/memory_link rows onto the already-imported TS items and install them. */
export async function attachLegacyLedgerClueGraph(
  core: MemoryCore,
  dbPath: string,
  migrationRunId: string,
  options: Pick<LegacyLedgerMigrationOptions, 'tzAssumption' | 'layout'> = {},
): Promise<{ clues: number; memoryClues: number; links: number }> {
  const state = core.readState();
  const report = state.migrationReports[migrationRunId];
  if (report === undefined) {
    throw new Error(`No migration report for runId ${migrationRunId}; import memories first.`);
  }
  const draft = readLegacyLedgerClueGraph(dbPath, {
    tzAssumption: options.tzAssumption ?? 'Asia/Shanghai',
    ...(options.layout !== undefined ? { layout: options.layout } : {}),
  });
  const mapped = new Map<string, string>();
  for (const [legacyId, itemId] of Object.entries(report.primaryKeyMap)) {
    if (state.items[itemId] !== undefined) mapped.set(legacyId, itemId);
  }
  const knownClueIds = new Set(draft.clues.map((c) => c.id));
  const graph: LegacyClueGraph = {
    clues: draft.clues,
    memoryClues: draft.memoryClues
      .filter((m) => knownClueIds.has(m.clueId) && mapped.has(m.memoryId))
      .map((m) => ({ clueId: m.clueId, itemId: mapped.get(m.memoryId) as string, weight: m.weight })),
    links: draft.links
      .filter((l) => mapped.has(l.fromMemoryId) && mapped.has(l.toMemoryId))
      .map((l) => ({
        fromItemId: mapped.get(l.fromMemoryId) as string,
        toItemId: mapped.get(l.toMemoryId) as string,
        concept: l.concept,
        strength: l.strength,
      })),
  };
  return core.setLegacyClueGraph(graph);
}
