import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { MemoryCore } from '../core/memory-core.js';
import type { MemoryItem } from '../core/types/source-item.js';
import type { ItemKind } from '../core/types/constitution.js';
import { ITEM_KINDS } from '../core/types/constitution.js';
import { assertLegacyArchivePath, resolveStorageLayout } from '../core/storage/layout-resolver.js';
import type { StorageLayoutConfig } from '../core/types/storage-layout.js';
import { normalizeLegacyTime, isValidTimeZone } from './time-normalizer.js';
import { buildMigrationAuditReport } from './audit-report.js';

export const DEFAULT_LEGACY_MEMORY_CORE_RUN_ID = 'legacy-memory-core-20261220-v1';

export interface LegacyMemoryCoreImportOptions {
  readonly layout?: StorageLayoutConfig;
  readonly dbPath?: string;
  readonly migrationRunId?: string;
  readonly tzAssumption?: string;
}

export interface LegacyMemoryCoreImportResult {
  readonly migrationRunId: string;
  readonly totalRead: number;
  readonly importedIds: readonly string[];
  readonly importedAutoSinkIds: readonly string[];
  readonly skippedExisting: number;
}

interface OldItemRow {
  readonly id: string;
  readonly type: string;
  readonly content: string;
  readonly tags: string | null;
  readonly event_time: string | null;
  readonly created_at: string | null;
  readonly updated_at: string | null;
}

function contentHash(content: string): string {
  return createHash('sha256').update(content.trim(), 'utf8').digest('hex');
}

function splitLegacyTags(value: unknown): string[] {
  return String(value ?? '').split(/[,，、;；\s]+/).map((tag) => tag.trim()).filter((tag) => tag.length > 0);
}

function readOldItems(dbPath: string): OldItemRow[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON');
    return db.prepare('SELECT id, type, content, tags, event_time, created_at, updated_at FROM mc_item').all() as unknown as OldItemRow[];
  } finally {
    db.close();
  }
}

/** Import only memory_core rows whose content is not already represented in the v2 active state. */
export async function importLegacyMemoryCoreExtras(
  core: MemoryCore,
  options: LegacyMemoryCoreImportOptions = {},
): Promise<LegacyMemoryCoreImportResult> {
  const layout = options.layout ?? resolveStorageLayout();
  const dbPath = options.dbPath ?? path.join(layout.legacyArchivePaths.jingjingMemory, 'memory_core.db');
  assertLegacyArchivePath(dbPath, layout);
  const migrationRunId = options.migrationRunId ?? DEFAULT_LEGACY_MEMORY_CORE_RUN_ID;
  const tzAssumption = options.tzAssumption ?? 'Asia/Shanghai';
  if (!isValidTimeZone(tzAssumption)) throw new Error(`Invalid tzAssumption: ${tzAssumption}`);
  const rows = readOldItems(dbPath);
  return core.store.transact((draft) => {
    const known = new Set(Object.values(draft.items).map((item) => contentHash(item.content)));
    const imported: string[] = [];
    const autoSink: string[] = [];
    const primaryKeyMap: Record<string, string> = {};
    const contentChecksumMap: Record<string, string> = {};
    let skippedExisting = 0;
    for (const row of rows) {
      const content = String(row.content ?? '');
      if (!content.trim()) throw new Error(`Legacy memory_core item ${row.id} has empty content`);
      const hash = contentHash(content);
      if (known.has(hash)) { skippedExisting += 1; continue; }
      const kind = String(row.type);
      if (!ITEM_KINDS.includes(kind as ItemKind)) throw new Error(`Unsupported legacy memory_core kind: ${kind}`);
      const created = normalizeLegacyTime(row.created_at, { tzAssumption }).validTimeUtc;
      if (created === null) throw new Error(`Legacy memory_core item ${row.id} has no valid created time`);
      const updated = normalizeLegacyTime(row.updated_at, { tzAssumption }).validTimeUtc ?? created;
      const event = normalizeLegacyTime(row.event_time, { tzAssumption });
      const tags = splitLegacyTags(row.tags);
      const isAutoSink = tags.includes('type:auto_sink') || tags.includes('自动沉淀');
      const id = `legacy-item:${migrationRunId}:${row.id}`;
      if (draft.items[id] !== undefined) throw new Error(`Legacy memory_core item id collision: ${id}`);
      const item: MemoryItem = {
        id, namespace: 'user_memory', kind: kind as ItemKind, status: 'candidate', subject: 'user',
        topicSlot: `legacy:memory-core:${row.id}`, content, disclosure: 'D1', evidenceSpans: [],
        supportingSourceIds: [], distinctDayCount: 0, corePinned: false,
        createdAtUtc: created, updatedAtUtc: updated, validToUtc: null,
        importanceHint: 0.5, revision: 1, legacyTags: tags, legacyUnanchored: true,
        timeQuality: event.timeQuality,
        ...(event.validTimeUtc !== null ? { validFromUtc: event.validTimeUtc } : {}),
        ...(isAutoSink ? { autoSink: true } : {}),
        migrationRunId,
      };
      draft.items[id] = item;
      imported.push(id);
      if (isAutoSink) autoSink.push(id);
      primaryKeyMap[row.id] = id;
      contentChecksumMap[row.id] = hash;
      known.add(hash);
    }
    if (imported.length > 0) {
      const now = core.nowUtc();
      draft.migrationReports[migrationRunId] = buildMigrationAuditReport({
        migrationRunId, tzAssumption, startedAtUtc: now, completedAtUtc: now,
        tableCounts: [{
          table: 'mc_item_extra', legacyCount: imported.length, accountedCount: imported.length,
          migratedCount: imported.length, excludedOrDowngradedCount: 0, unaccountedCount: 0,
        }],
        primaryKeyMap, contentChecksumMap, excludedOrDowngraded: [],
        tombstoneReplaySummary: { replayedAtUtc: now, tombstonesApplied: 0, suppressionsApplied: 0, appliedBeforeImport: true },
      });
    }
    return { migrationRunId, totalRead: rows.length, importedIds: imported, importedAutoSinkIds: autoSink, skippedExisting };
  });
}
