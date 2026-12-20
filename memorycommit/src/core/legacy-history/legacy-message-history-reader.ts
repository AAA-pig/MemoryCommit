import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StorageLayoutConfig } from '../types/storage-layout.js';
import { assertLegacyArchivePath, resolveStorageLayout } from '../storage/layout-resolver.js';
import { normalizeLegacyTime } from '../../migrate/time-normalizer.js';
import { bm25Scores, tokenizeMemoryText } from '../search.js';

export const LEGACY_MESSAGE_CANDIDATE_CAP = 200;
export const LEGACY_MESSAGE_EXPANDED_CAP = 2000;
export const LEGACY_MESSAGE_NOTICE = 'Legacy message ledger (read-only, historical). Original words are still 原话; not Active Memory and never used as new evidence.';

export interface LegacyMessageChainVerification {
  readonly ok: boolean;
  readonly checked: number;
  readonly count: number;
  readonly head: string;
  readonly expectedHead: string;
  readonly expectedCount: number;
  readonly actualCount: number;
  readonly brokenAt?: string;
  readonly reason: string;
}

export interface LegacyMessageRecord {
  readonly id: string;
  readonly legacyId: string;
  readonly legacyTable: 'message';
  readonly legacySeq: number;
  readonly role: string;
  readonly speaker: string;
  readonly content: string;
  readonly rawText: string;
  readonly at: string;
  readonly recordedAtUtc: string;
  readonly digest: string;
  readonly prevId: string;
  readonly archive: true;
  readonly legacy: true;
  readonly notice: string;
}

export interface LegacyMessageSearchResult {
  readonly available: boolean;
  readonly readOnly: true;
  readonly query: string;
  readonly total: number;
  readonly scanned: number;
  readonly expanded: boolean;
  readonly truncated: boolean;
  readonly records: readonly LegacyMessageRecord[];
  readonly verification: LegacyMessageChainVerification;
  readonly notice: string;
  readonly error?: string;
}

export interface LegacyMessageHistoryReaderOptions {
  readonly dbPath?: string;
  readonly layout?: StorageLayoutConfig;
  readonly tzAssumption?: string;
}

interface MessageRow {
  readonly id: string;
  readonly session_id: string;
  readonly role: string;
  readonly content: string;
  readonly at: string;
  readonly seq: number;
  readonly prev_id: string;
  readonly digest: string;
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(table) as { name?: string } | undefined;
  return row?.name === table;
}

export function legacyMessageDigest(prevDigest: string, role: string, at: string, content: string): string {
  return createHash('sha256').update(`${prevDigest}|${role}|${at}|${content}`, 'utf8').digest('hex').slice(0, 32);
}

/** Read/verify the old v1.7 hash-chained message ledger without writing it. */
export class LegacyMessageHistoryReader {
  readonly dbPath: string;
  private readonly layout: StorageLayoutConfig;
  private readonly tzAssumption: string;

  constructor(options: LegacyMessageHistoryReaderOptions = {}) {
    this.layout = options.layout ?? resolveStorageLayout();
    this.dbPath = options.dbPath ?? path.join(this.layout.legacyArchivePaths.jingjingMemory, 'ledger.db');
    assertLegacyArchivePath(this.dbPath, this.layout);
    this.tzAssumption = options.tzAssumption ?? 'Asia/Shanghai';
  }

  isAvailable(): boolean {
    try {
      void assertLegacyArchivePath(this.dbPath, this.layout);
      if (!statSync(this.dbPath).isFile()) return false;
      const db = new DatabaseSync(this.dbPath, { readOnly: true });
      try { db.exec('PRAGMA query_only = ON'); return tableExists(db, 'message'); } finally { db.close(); }
    } catch { return false; }
  }

  private record(row: MessageRow): LegacyMessageRecord {
    const at = text(row.at);
    return {
      id: `legacy-message:${text(row.id)}`,
      legacyId: text(row.id),
      legacyTable: 'message',
      legacySeq: Number(row.seq),
      role: text(row.role),
      speaker: text(row.role),
      content: text(row.content),
      rawText: text(row.content),
      at,
      recordedAtUtc: normalizeLegacyTime(at, { tzAssumption: this.tzAssumption }).validTimeUtc ?? at,
      digest: text(row.digest),
      prevId: text(row.prev_id),
      archive: true, legacy: true, notice: LEGACY_MESSAGE_NOTICE,
    };
  }

  search(query: string, limit = 8): LegacyMessageSearchResult {
    const q = query.trim();
    const lim = Math.max(1, Math.min(20, Math.trunc(Number.isFinite(limit) ? limit : 8)));
    const empty: LegacyMessageSearchResult = {
      available: this.isAvailable(), readOnly: true, query: q, total: 0, scanned: 0, expanded: false, truncated: false,
      records: [], verification: { ok: false, checked: 0, count: 0, head: '', expectedHead: '', expectedCount: 0, actualCount: 0, reason: 'unavailable' }, notice: LEGACY_MESSAGE_NOTICE,
    };
    if (!empty.available) return empty;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      db.exec('PRAGMA query_only = ON');
      const total = Number((db.prepare('SELECT count(*) AS n FROM message').get() as { n?: number }).n ?? 0);
      const scan = (cap: number): MessageRow[] => {
        const rows = db!.prepare('SELECT id, session_id, role, content, at, seq, prev_id, digest FROM message ORDER BY seq DESC LIMIT ?').all(Math.max(1, cap)) as unknown as MessageRow[];
        if (q.length === 0) return rows.slice(0, lim);
        const tokens = tokenizeMemoryText(q);
        if (q.length === 1 || tokens.length === 0) return rows.filter((row) => text(row.content).includes(q)).slice(0, lim);
        const docs = rows.map((row) => tokenizeMemoryText(text(row.content)));
        const scores = bm25Scores(docs, tokens);
        return rows.map((row, i) => ({ row, score: scores[i] ?? 0 }))
          .filter((entry) => entry.score > 0)
          .sort((a, b) => b.score - a.score || b.row.seq - a.row.seq)
          .slice(0, lim).map((entry) => entry.row);
      };
      let rows = scan(LEGACY_MESSAGE_CANDIDATE_CAP);
      let scanned = Math.min(LEGACY_MESSAGE_CANDIDATE_CAP, total);
      let expanded = false;
      if (q.length > 0 && rows.length === 0 && total > scanned) {
        rows = scan(LEGACY_MESSAGE_EXPANDED_CAP);
        scanned = Math.min(LEGACY_MESSAGE_EXPANDED_CAP, total);
        expanded = true;
      }
      const records = rows.slice(0, lim).map((row) => this.record(row));
      const verification = this.verifyChain();
      return { available: true, readOnly: true, query: q, total, scanned, expanded, truncated: total > scanned, records, verification, notice: LEGACY_MESSAGE_NOTICE };
    } catch (error) {
      return { ...empty, available: true, error: error instanceof Error ? error.message : String(error) };
    } finally { db?.close(); }
  }

  verifyChain(): LegacyMessageChainVerification {
    const fail = (rows: number, head: string, expectedHead: string, expectedCount: number, reason: string, brokenAt?: string): LegacyMessageChainVerification => ({
      ok: false, checked: rows, count: rows, head, expectedHead, expectedCount, actualCount: rows, ...(brokenAt !== undefined ? { brokenAt } : {}), reason,
    });
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      db.exec('PRAGMA query_only = ON');
      if (!tableExists(db, 'message')) return fail(0, '', '', 0, 'message table is missing');
      const rows = db.prepare('SELECT id, role, content, at, seq, prev_id, digest FROM message ORDER BY seq').all() as unknown as MessageRow[];
      const actualCount = rows.length;
      const metaRows = db.prepare("SELECT k, v FROM meta WHERE k IN ('message_no','message_head')").all() as unknown as { k: string; v: string }[];
      const meta = new Map(metaRows.map((r) => [text(r.k), text(r.v)]));
      const expectedCount = Number(meta.get('message_no') ?? '0') || 0;
      const expectedHead = meta.get('message_head') ?? '';
      const actualHead = actualCount > 0 ? text(rows[actualCount - 1]?.digest) : '';
      if (expectedCount !== actualCount) return fail(actualCount, actualHead, expectedHead, expectedCount, 'meta.message_no != message count');
      if (expectedHead !== actualHead) return fail(actualCount, actualHead, expectedHead, expectedCount, 'meta.message_head != last digest');
      let prevDigest = '';
      let prevId = '';
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i] as MessageRow;
        if (Number(row.seq) !== i + 1) return fail(actualCount, actualHead, expectedHead, expectedCount, `seq is not contiguous at ${text(row.id)}`, text(row.id));
        if (text(row.prev_id) !== prevId) return fail(actualCount, actualHead, expectedHead, expectedCount, `prev_id is broken at ${text(row.id)}`, text(row.id));
        if (legacyMessageDigest(prevDigest, text(row.role), text(row.at), text(row.content)) !== text(row.digest)) {
          return fail(actualCount, actualHead, expectedHead, expectedCount, `digest chain is broken at ${text(row.id)}`, text(row.id));
        }
        prevDigest = text(row.digest);
        prevId = text(row.id);
      }
      return { ok: true, checked: actualCount, count: actualCount, head: prevDigest, expectedHead, expectedCount, actualCount, reason: '' };
    } catch (error) {
      return fail(0, '', '', 0, error instanceof Error ? error.message : String(error));
    } finally { db?.close(); }
  }
}
