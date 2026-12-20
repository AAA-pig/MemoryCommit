import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import path from 'node:path';
import type { StorageLayoutConfig } from '../types/storage-layout.js';
import type { TimeQuality } from '../types/constitution.js';
import { assertLegacyArchivePath, resolveStorageLayout } from '../storage/layout-resolver.js';
import { normalizeLegacyTime } from '../../migrate/time-normalizer.js';

export const LEGACY_MEMORY_CORE_NOTICE =
  'Legacy memory_core archive (read-only, historical). It is not Active Memory and is never used as evidence.';

export interface LegacyMemoryCoreRecord {
  readonly legacyId: string;
  readonly legacyTable: 'memory_core';
  readonly legacyKind: string;
  readonly content: string;
  readonly createdAtUtc?: string;
  readonly validTimeUtc: null;
  readonly timeQuality: TimeQuality;
  readonly archive: true;
  readonly notice: string;
}

export interface LegacyMemoryCoreSearchResult {
  readonly available: boolean;
  readonly readOnly: true;
  readonly query: string;
  readonly total: number;
  readonly records: readonly LegacyMemoryCoreRecord[];
  readonly notice: string;
  readonly error?: string;
}

export interface LegacyMemoryCoreHistoryReaderOptions {
  readonly dbPath?: string;
  readonly layout?: StorageLayoutConfig;
  readonly tzAssumption?: string;
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function timeInput(value: unknown): string | number | null {
  return typeof value === 'string' || typeof value === 'number' ? value : null;
}

function tableExists(db: DatabaseSync): boolean {
  const row = db.prepare(
    "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = 'mc_item'",
  ).get() as { name?: string } | undefined;
  return row?.name === 'mc_item';
}

/** Read-only access to the retired Python memory_core.db archive. It never writes or promotes records. */
export class LegacyMemoryCoreHistoryReader {
  readonly dbPath: string;
  private readonly layout: StorageLayoutConfig;
  private readonly tzAssumption: string;

  constructor(options: LegacyMemoryCoreHistoryReaderOptions = {}) {
    this.layout = options.layout ?? resolveStorageLayout();
    this.dbPath = options.dbPath ?? path.join(this.layout.legacyArchivePaths.jingjingMemory, 'memory_core.db');
    assertLegacyArchivePath(this.dbPath, this.layout);
    this.tzAssumption = options.tzAssumption ?? 'Asia/Shanghai';
  }

  isAvailable(): boolean {
    try {
      void assertLegacyArchivePath(this.dbPath, this.layout);
      return statSync(this.dbPath).isFile();
    } catch {
      return false;
    }
  }

  search(query: string, limit = 5): LegacyMemoryCoreSearchResult {
    const q = query.trim();
    const clamped = Math.max(1, Math.min(20, Math.trunc(Number.isFinite(limit) ? limit : 5)));
    const empty = {
      available: this.isAvailable(), query: q, total: 0, records: [],
      notice: LEGACY_MEMORY_CORE_NOTICE, readOnly: true as const,
    };
    if (q.length === 0 || !empty.available) return empty;
    const db = new DatabaseSync(this.dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA query_only = ON');
      if (!tableExists(db)) return empty;
      const count = db.prepare('SELECT count(*) AS n FROM mc_item WHERE instr(lower(content), lower(?)) > 0').get(q) as { n?: number } | undefined;
      const total = Number(count?.n ?? 0);
      const rows = db.prepare(
        'SELECT id, type, content, created_at FROM mc_item WHERE instr(lower(content), lower(?)) > 0 ORDER BY created_at DESC, id LIMIT ?',
      ).all(q, clamped) as Record<string, unknown>[];
      const records: LegacyMemoryCoreRecord[] = rows.map((row) => {
        const recorded = normalizeLegacyTime(timeInput(row.created_at), { tzAssumption: this.tzAssumption });
        return {
          legacyId: 'memory-core:' + text(row.id),
          legacyTable: 'memory_core',
          legacyKind: text(row.type),
          content: text(row.content),
          ...(recorded.validTimeUtc !== null ? { createdAtUtc: recorded.validTimeUtc } : {}),
          validTimeUtc: null,
          timeQuality: 'unknown',
          archive: true,
          notice: LEGACY_MEMORY_CORE_NOTICE,
        };
      });
      return { available: true, readOnly: true, query: q, total, records, notice: LEGACY_MEMORY_CORE_NOTICE };
    } catch (error) {
      return { ...empty, error: error instanceof Error ? error.message : String(error) };
    } finally {
      db.close();
    }
  }
}
