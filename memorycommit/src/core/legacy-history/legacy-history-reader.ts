import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import path from 'node:path';
import type { StorageLayoutConfig } from '../types/storage-layout.js';
import type { TimeQuality } from '../types/constitution.js';
import { assertLegacyArchivePath, resolveStorageLayout } from '../storage/layout-resolver.js';
import { normalizeLegacyTime } from '../../migrate/time-normalizer.js';

export const LEGACY_HISTORY_NOTICE =
  'Legacy History archive (read-only, historical). It is not Active Memory and is never used as evidence.';

export interface LegacyHistoryRecord {
  readonly legacyId: string;
  readonly legacyTable: 'memory' | 'profile';
  readonly content: string;
  readonly createdAtUtc?: string;
  readonly validTimeUtc?: string | null;
  readonly timeQuality: TimeQuality;
  readonly archive: true;
  readonly notice: string;
}

export interface LegacyHistorySearchResult {
  readonly available: boolean;
  readonly readOnly: true;
  readonly query: string;
  readonly total: number;
  readonly records: readonly LegacyHistoryRecord[];
  readonly notice: string;
  readonly error?: string;
}

export interface LegacyHistoryReaderOptions {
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

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db.prepare(
    "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?",
  ).get(table) as { name?: string } | undefined;
  return row?.name === table;
}

/**
 * The only runtime entry point to Legacy History. Opens ledger.db strictly
 * read-only, returns only historical records for explicit recall, and never
 * classifies, promotes, migrates, or writes them into Active Memory.
 */
export class LegacyHistoryReader {
  readonly dbPath: string;
  private readonly layout: StorageLayoutConfig;
  private readonly tzAssumption: string;

  constructor(options: LegacyHistoryReaderOptions = {}) {
    this.layout = options.layout ?? resolveStorageLayout();
    this.dbPath = options.dbPath ?? path.join(this.layout.legacyArchivePaths.jingjingMemory, 'ledger.db');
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

  search(query: string, limit = 5): LegacyHistorySearchResult {
    const q = query.trim();
    const clamped = Math.max(1, Math.min(20, Math.trunc(Number.isFinite(limit) ? limit : 5)));
    const empty = { available: this.isAvailable(), query: q, total: 0, records: [], notice: LEGACY_HISTORY_NOTICE, readOnly: true } as const;
    if (q.length === 0 || !empty.available) return empty;
    const db = new DatabaseSync(this.dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA query_only = ON');
      const records: LegacyHistoryRecord[] = [];
      let total = 0;
      if (tableExists(db, 'memory')) {
        const count = db.prepare('SELECT count(*) AS n FROM memory WHERE instr(lower(summary), lower(?)) > 0').get(q) as { n?: number } | undefined;
        total += Number(count?.n ?? 0);
        const rows = db.prepare(
          'SELECT id, summary, created_at, start_time FROM memory WHERE instr(lower(summary), lower(?)) > 0 ORDER BY id LIMIT ?',
        ).all(q, clamped) as Record<string, unknown>[];
        for (const row of rows) {
          const valid = normalizeLegacyTime(timeInput(row.start_time), { tzAssumption: this.tzAssumption });
          const recorded = normalizeLegacyTime(timeInput(row.created_at), { tzAssumption: this.tzAssumption });
          records.push({
            legacyId: text(row.id),
            legacyTable: 'memory',
            content: text(row.summary),
            ...(recorded.validTimeUtc !== null ? { createdAtUtc: recorded.validTimeUtc } : {}),
            validTimeUtc: valid.validTimeUtc,
            timeQuality: valid.timeQuality,
            archive: true,
            notice: LEGACY_HISTORY_NOTICE,
          });
        }
      }
      if (tableExists(db, 'profile')) {
        const count = db.prepare('SELECT count(*) AS n FROM profile WHERE instr(lower(fact), lower(?)) > 0').get(q) as { n?: number } | undefined;
        total += Number(count?.n ?? 0);
        const rows = db.prepare(
          'SELECT id, fact, updated_at FROM profile WHERE instr(lower(fact), lower(?)) > 0 ORDER BY id LIMIT ?',
        ).all(q, clamped) as Record<string, unknown>[];
        for (const row of rows) {
          const recorded = normalizeLegacyTime(timeInput(row.updated_at), { tzAssumption: this.tzAssumption });
          records.push({
            legacyId: 'profile:' + text(row.id),
            legacyTable: 'profile',
            content: text(row.fact),
            ...(recorded.validTimeUtc !== null ? { createdAtUtc: recorded.validTimeUtc } : {}),
            validTimeUtc: null,
            timeQuality: 'unknown',
            archive: true,
            notice: LEGACY_HISTORY_NOTICE,
          });
        }
      }
      return {
        available: true,
        readOnly: true,
        query: q,
        total,
        records: records.slice(0, clamped),
        notice: LEGACY_HISTORY_NOTICE,
      };
    } catch (error) {
      return { ...empty, error: error instanceof Error ? error.message : String(error) };
    } finally {
      db.close();
    }
  }
}
