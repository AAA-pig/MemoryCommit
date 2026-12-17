import { DatabaseSync } from 'node:sqlite';
import type { ItemKind, ItemStatus, TimeQuality, DisclosureLevel, FrameType } from '../core/types/constitution.js';
import { FRAME_TYPES } from '../core/types/constitution.js';
import type { EvidenceSpan, MemoryItem, MemorySource } from '../core/types/source-item.js';
import type { SuppressionRecord, TombstoneRecord } from '../core/types/ledger-egress.js';
import type { CoreState } from '../core/store/db.js';
import { checkTombstones, makeTombstoneFromContent } from '../core/ledger/tombstone.js';
import { computeSaltedContentHash } from '../core/ledger/fingerprint.js';
import { assertLegacyArchivePath, resolveStorageLayout } from '../core/storage/layout-resolver.js';
import type { StorageLayoutConfig } from '../core/types/storage-layout.js';
import { classifyLegacyRecord, type LegacyClass, type LegacyRecord } from './classifier.js';
import { detectHighImpactDomains } from '../core/gate-write/high-impact.js';
import { normalizeLegacyTime } from './time-normalizer.js';
import {
  buildMigrationAuditReport,
  contentChecksum,
  type ExcludedOrDowngradedEntry,
  type LegacyTableCount,
  type MigrationAuditReport,
} from './audit-report.js';

export interface LegacyImportRow extends LegacyRecord {
  readonly denial?: boolean;
  readonly rawValidTime?: string | number | null;
  readonly recordedAtUtc?: string | null;
  readonly sessionId?: string | null;
  readonly audience?: readonly string[];
  readonly sourceText?: string;
  readonly evidenceSpan?: EvidenceSpan;
  readonly candidateKind?: ItemKind | null;
  readonly disclosure?: DisclosureLevel;
  readonly topicSlot?: string;
  readonly isRoleplaySegment?: boolean;
  readonly autoSink?: boolean;
  readonly importanceHint?: number;
  readonly createdSeq?: number;
  readonly lastAccessSeq?: number;
  readonly accessCount?: number;
  readonly workingTier?: 0 | 1;
  readonly corePinned?: boolean;
  readonly legacyTags?: readonly string[];
  readonly createdAtUtc?: string;
  readonly updatedAtUtc?: string;
}

export interface LegacySummaryView {
  readonly legacyId: string;
  readonly legacyTable: string;
  readonly summaryViewId: string;
  readonly sourceId?: string;
  readonly content: string;
}

export interface LegacyImportOptions {
  readonly migrationRunId: string;
  readonly tzAssumption: string;
  readonly startedAtUtc: string;
  readonly completedAtUtc: string;
  readonly salt: string;
  readonly retainUntilUtc?: string;
  readonly existingTombstones?: readonly TombstoneRecord[];
  readonly existingSuppressions?: readonly SuppressionRecord[];
}

export interface LegacyImportPlan {
  readonly report: MigrationAuditReport;
  readonly items: readonly MemoryItem[];
  readonly sources: readonly MemorySource[];
  readonly tombstones: readonly TombstoneRecord[];
  readonly summaryViews: readonly LegacySummaryView[];
  readonly excludedOrDowngraded: readonly ExcludedOrDowngradedEntry[];
}

class LegacyArchiveReader {
  private closed = false;

  private constructor(
    private readonly db: DatabaseSync,
    public readonly filePath: string,
  ) {}

  static open(dbPath: string, layout: StorageLayoutConfig = resolveStorageLayout()): LegacyArchiveReader {
    assertLegacyArchivePath(dbPath, layout);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA query_only = ON');
    } catch {
      // query_only is an extra guard; readOnly:true is the primary contract.
    }
    return new LegacyArchiveReader(db, dbPath);
  }

  private quoteIdent(name: string): string {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Unsafe SQL identifier: ${name}`);
    return `"${name}"`;
  }

  listTables(): string[] {
    const rows = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[];
    return rows.map((r) => r.name);
  }

  countRows(table: string): number {
    const row = this.db.prepare(`SELECT count(*) AS n FROM ${this.quoteIdent(table)}`).get() as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  readRows(table: string, limit = 100): Record<string, unknown>[] {
    const rows = this.db.prepare(`SELECT * FROM ${this.quoteIdent(table)} LIMIT ?`).all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({ ...r }));
  }

  /** Read-only parameterised SELECT for migration joins (never writes). */
  query(sql: string, ...params: readonly unknown[]): Record<string, unknown>[] {
    if (!/^\s*select\b/i.test(sql)) throw new Error('LegacyArchiveReader.query only accepts SELECT statements');
    const stmt = this.db.prepare(sql);
    const rows = (stmt.all as (...args: unknown[]) => unknown[])(...params);
    return (rows as Record<string, unknown>[]).map((r) => ({ ...r }));
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}

/** Opens a legacy archive strictly read-only (mode=ro/readOnly + archive path check). */
export function openLegacyArchiveReadOnly(
  dbPath: string,
  layout: StorageLayoutConfig = resolveStorageLayout(),
): LegacyArchiveReader {
  return LegacyArchiveReader.open(dbPath, layout);
}

function normalizedFrame(value: string | null | undefined): FrameType {
  if (value && (FRAME_TYPES as readonly string[]).includes(value)) return value as FrameType;
  return 'unknown';
}

function defaultKind(record: LegacyImportRow, classification: ReturnType<typeof classifyLegacyRecord>): ItemKind {
  if (classification.kindOverride) return classification.kindOverride;
  if (record.candidateKind) return record.candidateKind;
  return 'experience';
}

function defaultDisclosure(record: LegacyImportRow): DisclosureLevel {
  if (record.disclosure) return record.disclosure;
  return record.highImpact === true ? 'D0' : 'D1';
}

export function emptyExcludedEntry(
  legacyId: string,
  assignedClass: LegacyClass,
  reasonCode: ExcludedOrDowngradedEntry['reasonCode'],
  reasonSummary: string,
): ExcludedOrDowngradedEntry {
  return { legacyId, assignedClass, reasonCode, reasonSummary };
}

/**
 * Deterministic controlled import plan: tombstones are built first, then every
 * record is classified, checked against the tombstones, and normalised. The
 * function is pure; applyLegacyImportToState() writes the plan atomically.
 */
export function prepareLegacyImport(
  records: readonly LegacyImportRow[],
  options: LegacyImportOptions,
): LegacyImportPlan {
  const retainUntil = options.retainUntilUtc ?? '9999-12-31T23:59:59.999Z';
  const tombstones: TombstoneRecord[] = [];
  const summaryViews: LegacySummaryView[] = [];
  const items: MemoryItem[] = [];
  const sourcesById = new Map<string, MemorySource>();
  const excluded: ExcludedOrDowngradedEntry[] = [];
  const primaryKeyMap: Record<string, string> = {};
  const contentChecksumMap: Record<string, string> = {};
  const migratedByTable = new Map<string, number>();
  const excludedByTable = new Map<string, number>();
  const legacyCountByTable = new Map<string, number>();
  const convertedByTable = new Map<string, number>();
  const convertedIds = new Set<string>();

  const allTombstones: TombstoneRecord[] = [...(options.existingTombstones ?? [])];

  for (const row of records) {
    legacyCountByTable.set(row.legacyTable, (legacyCountByTable.get(row.legacyTable) ?? 0) + 1);
    contentChecksumMap[row.legacyId] = contentChecksum(row.content ?? '');
    if (row.denial === true) {
      const tombstone = makeTombstoneFromContent({
        tombstoneId: `legacy-tomb:${options.migrationRunId}:${row.legacyId}`,
        content: row.content,
        salt: options.salt,
        originReason: 'legacy_denial',
        createdAtUtc: options.startedAtUtc,
        retainUntilUtc: retainUntil,
        ...(row.subject ? { subject: row.subject } : {}),
        ...(row.topicSlot ? { topicSlot: row.topicSlot } : {}),
      });
      tombstones.push(tombstone);
      allTombstones.push(tombstone);
      convertedByTable.set(row.legacyTable, (convertedByTable.get(row.legacyTable) ?? 0) + 1);
      convertedIds.add(row.legacyId);
      continue;
    }

    const time = normalizeLegacyTime(row.rawValidTime ?? row.validTimeUtc ?? null, {
      tzAssumption: options.tzAssumption,
    });
    const evidenceSpan = row.evidenceSpan;
    const spanValid =
      evidenceSpan !== undefined &&
      row.sourceText !== undefined &&
      evidenceSpan.startOffset >= 0 &&
      evidenceSpan.endOffset <= row.sourceText.length &&
      row.sourceText.slice(evidenceSpan.startOffset, evidenceSpan.endOffset) === evidenceSpan.quotedText;
    const hasSourceAnchor = row.hasSourceAnchor ?? evidenceSpan !== undefined;
    const classification = classifyLegacyRecord({
      ...row,
      validTimeUtc: time.validTimeUtc,
      timeQuality: time.timeQuality,
      hasSourceAnchor,
      evidenceSpanValid: row.evidenceSpanValid ?? spanValid,
    });

    const topicSlot = row.topicSlot ?? row.legacyTable;
    const tombstoneCheck = checkTombstones(
      {
        subject: row.subject ?? 'unknown',
        topicSlot,
        content: row.content,
      },
      allTombstones,
      options.existingSuppressions ?? [],
      { salt: options.salt, nowUtc: options.startedAtUtc },
    );

    if (tombstoneCheck.blocked) {
      excluded.push(
        emptyExcludedEntry(
          row.legacyId,
          classification.assignedClass,
          tombstoneCheck.reasonCode ?? 'TOMBSTONE_HIT',
          tombstoneCheck.reasonSummary ?? 'Legacy record blocked by tombstone replay.',
        ),
      );
      excludedByTable.set(row.legacyTable, (excludedByTable.get(row.legacyTable) ?? 0) + 1);
      continue;
    }

    if (!classification.isMemoryItem) {
      const summaryViewId = `legacy-summary:${options.migrationRunId}:${row.legacyId}`;
      summaryViews.push({
        legacyId: row.legacyId,
        legacyTable: row.legacyTable,
        summaryViewId,
        ...(evidenceSpan !== undefined ? { sourceId: evidenceSpan.sourceId } : {}),
        content: row.content,
      });
      primaryKeyMap[row.legacyId] = summaryViewId;
      migratedByTable.set(row.legacyTable, (migratedByTable.get(row.legacyTable) ?? 0) + 1);
      excluded.push(
        emptyExcludedEntry(
          row.legacyId,
          classification.assignedClass,
          classification.reasonCode ?? 'LEGACY_MACHINE_SUMMARY',
          classification.reasonSummary,
        ),
      );
      excludedByTable.set(row.legacyTable, (excludedByTable.get(row.legacyTable) ?? 0) + 1);
      continue;
    }

    const itemId = `legacy-item:${options.migrationRunId}:${row.legacyId}`;
    primaryKeyMap[row.legacyId] = itemId;

    const evidenceSpans: EvidenceSpan[] = evidenceSpan !== undefined && spanValid ? [evidenceSpan] : [];

    if (evidenceSpan !== undefined && spanValid && row.sourceText !== undefined && !sourcesById.has(evidenceSpan.sourceId)) {
      sourcesById.set(evidenceSpan.sourceId, {
        id: evidenceSpan.sourceId,
        sessionId: row.sessionId ?? `legacy:${row.legacyTable}`,
        speaker: row.speaker ?? 'unknown',
        audience: row.audience ?? [],
        rawText: row.sourceText,
        frame: normalizedFrame(row.frame),
        isRoleplaySegment: row.isRoleplaySegment === true,
        validTimeUtc: time.validTimeUtc,
        timeQuality: time.timeQuality,
        recordedAtUtc: row.recordedAtUtc ?? options.startedAtUtc,
        provenance: 'legacy_import',
      });
    }

    const status = classification.targetStatus ?? 'candidate';
    const highImpactDomains = detectHighImpactDomains(`${row.subject ?? ''}\n${topicSlot}\n${row.content}`);
    const item: MemoryItem = {
      id: itemId,
      namespace: 'user_memory',
      kind: defaultKind(row, classification),
      status,
      subject: classification.flags.unknownAttribution ? 'unknown' : (row.subject ?? 'unknown'),
      topicSlot,
      content: row.content,
      disclosure: defaultDisclosure(row),
      ...(highImpactDomains[0] !== undefined ? { highImpactDomain: highImpactDomains[0] } : {}),
      evidenceSpans,
      supportingSourceIds: evidenceSpans.map((span) => span.sourceId),
      distinctDayCount: evidenceSpans.length > 0 ? 1 : 0,
      corePinned: row.corePinned === true,
      createdAtUtc: row.createdAtUtc ?? options.startedAtUtc,
      updatedAtUtc: row.updatedAtUtc ?? options.completedAtUtc,
      timeQuality: time.timeQuality as TimeQuality,
      ...(row.importanceHint !== undefined ? { importanceHint: row.importanceHint } : {}),
      ...(row.createdSeq !== undefined ? { createdSeq: row.createdSeq } : {}),
      ...(row.lastAccessSeq !== undefined ? { lastAccessSeq: row.lastAccessSeq } : {}),
      ...(row.accessCount !== undefined ? { accessCount: row.accessCount } : {}),
      ...(row.workingTier !== undefined ? { workingTier: row.workingTier } : {}),
      ...(row.autoSink === true ? { autoSink: true } : {}),
      ...(row.legacyTags !== undefined ? { legacyTags: row.legacyTags } : {}),
      ...(classification.flags.legacyUnanchored ? { legacyUnanchored: true } : {}),
      ...(classification.flags.unknownOrigin ? { unknownOrigin: true } : {}),
      migrationRunId: options.migrationRunId,
    };
    items.push(item);
    migratedByTable.set(row.legacyTable, (migratedByTable.get(row.legacyTable) ?? 0) + 1);

    if (classification.reasonCode !== undefined) {
      excluded.push(
        emptyExcludedEntry(row.legacyId, classification.assignedClass, classification.reasonCode, classification.reasonSummary),
      );
      excludedByTable.set(row.legacyTable, (excludedByTable.get(row.legacyTable) ?? 0) + 1);
    }
  }

  const tableNames = [...legacyCountByTable.keys()].sort();
  const excludedIds = new Set(excluded.map((entry) => entry.legacyId));
  const accountedIdsByTable = new Map<string, Set<string>>();
  for (const row of records) {
    if (primaryKeyMap[row.legacyId] === undefined && !excludedIds.has(row.legacyId) && !convertedIds.has(row.legacyId)) continue;
    const bucket = accountedIdsByTable.get(row.legacyTable) ?? new Set<string>();
    bucket.add(row.legacyId);
    accountedIdsByTable.set(row.legacyTable, bucket);
  }
  const tableCounts: LegacyTableCount[] = tableNames.map((table) => {
    const legacyCount = legacyCountByTable.get(table) ?? 0;
    const migratedCount = migratedByTable.get(table) ?? 0;
    const converted = convertedByTable.get(table) ?? 0;
    const accountedCount = accountedIdsByTable.get(table)?.size ?? 0;
    return {
      table,
      legacyCount,
      accountedCount,
      migratedCount,
      excludedOrDowngradedCount: excludedByTable.get(table) ?? 0,
      unaccountedCount: Math.max(0, legacyCount - accountedCount),
      convertedToTombstoneCount: converted,
    };
  });

  const report = buildMigrationAuditReport({
    migrationRunId: options.migrationRunId,
    tzAssumption: options.tzAssumption,
    startedAtUtc: options.startedAtUtc,
    completedAtUtc: options.completedAtUtc,
    tableCounts,
    primaryKeyMap,
    contentChecksumMap,
    excludedOrDowngraded: excluded,
    tombstoneReplaySummary: {
      replayedAtUtc: options.startedAtUtc,
      tombstonesApplied: tombstones.length,
      suppressionsApplied: options.existingSuppressions?.length ?? 0,
      appliedBeforeImport: true,
    },
  });

  return {
    report,
    items,
    sources: [...sourcesById.values()],
    tombstones,
    summaryViews,
    excludedOrDowngraded: excluded,
  };
}

/**
 * Applies an import plan transactionally. Repeating the same migrationRunId is
 * a no-op (idempotent); a new run whose ids collide with existing data throws.
 */
export function applyLegacyImportToState(
  state: CoreState,
  plan: LegacyImportPlan,
): { readonly applied: boolean; readonly report: MigrationAuditReport } {
  const runId = plan.report.migrationRunId;
  const existing = state.migrationReports[runId];
  if (existing) return { applied: false, report: existing };

  state.tombstoneReplayCompleted = false;
  for (const tombstone of plan.tombstones) {
    if (!state.tombstones.some((t) => t.tombstoneId === tombstone.tombstoneId)) state.tombstones.push(tombstone);
  }
  for (const source of plan.sources) {
    if (state.sources[source.id] !== undefined) throw new Error(`Legacy source id collision: ${source.id}`);
    state.sources[source.id] = source;
    state.sourceStates[source.id] = 'active';
  }
  for (const item of plan.items) {
    if (state.items[item.id] !== undefined) throw new Error(`Legacy item id collision: ${item.id}`);
    state.items[item.id] = item;
  }
  for (const view of plan.summaryViews) {
    state.legacySummaryViews[view.summaryViewId] = view;
  }
  state.migrationReports[runId] = plan.report;
  state.tombstoneReplayCompleted = true;
  return { applied: true, report: plan.report };
}
