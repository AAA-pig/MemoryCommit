import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { MemorySource } from '../types/source-item.js';
import type { StorageLayoutConfig } from '../types/storage-layout.js';
import { assertWritableStoragePath, freezeStorageLayout, resolveStorageLayout } from '../storage/layout-resolver.js';
import { computeSaltedContentHash } from '../ledger/fingerprint.js';

export interface ConversationArchiveRecord extends MemorySource {
  /** Monotonic archive sequence, assigned by the archive rather than callers. */
  readonly seq: number;
  readonly role: 'user' | 'assistant';
  readonly messageId?: string;
}

export interface ArchiveReadResult {
  readonly records: readonly ConversationArchiveRecord[];
  readonly nextCursor: string;
  readonly hasMore: boolean;
}

/**
 * Append-oriented raw conversation archive. It is intentionally not part of
 * CoreState/state.json: state re-writes must never rewrite full conversation
 * history. Purge is the only operation allowed to rewrite the file.
 */
export class ConversationArchive {
  private records: ConversationArchiveRecord[] = [];
  private byId = new Map<string, ConversationArchiveRecord>();
  private nextSeq = 1;
  private readonly layout: StorageLayoutConfig;

  constructor(readonly filePath?: string, layout?: StorageLayoutConfig) {
    this.layout = freezeStorageLayout(layout ?? resolveStorageLayout());
    if (filePath !== undefined) {
      // This archive is append-only except purge, never a legacy-archive write target.
      assertWritableStoragePath(filePath, this.layout);
      this.load();
    }
  }

  /** Read-only boundary captured when the archive was constructed or opened. */
  get storageLayout(): StorageLayoutConfig {
    return this.layout;
  }

  private assertWritablePath(): void {
    if (this.filePath !== undefined) assertWritableStoragePath(this.filePath, this.layout);
  }

  private load(): void {
    if (this.filePath === undefined || !existsSync(this.filePath)) return;
    const text = readFileSync(this.filePath, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      let record: ConversationArchiveRecord;
      try { record = JSON.parse(line) as ConversationArchiveRecord; }
      catch { throw new Error(`Conversation archive has invalid JSON at ${this.filePath}`); }
      if (typeof record.seq !== 'number' || !Number.isInteger(record.seq) || record.seq < 1 || typeof record.id !== 'string') {
        throw new Error(`Conversation archive has an invalid record in ${this.filePath}`);
      }
      if (this.byId.has(record.id)) throw new Error(`Conversation archive has duplicate id: ${record.id}`);
      this.records.push(record);
      this.byId.set(record.id, record);
      this.nextSeq = Math.max(this.nextSeq, record.seq + 1);
    }
  }

  append(source: MemorySource, messageId?: string): { readonly record: ConversationArchiveRecord; readonly appended: boolean } {
    this.assertWritablePath();
    if (source.rawText.length === 0) throw new Error('Conversation archive source rawText must be non-empty.');
    const existing = this.byId.get(source.id);
    if (existing !== undefined) {
      if (existing.rawText !== source.rawText) throw new Error(`Conversation archive id collision with different text: ${source.id}`);
      return { record: existing, appended: false };
    }
    const record: ConversationArchiveRecord = {
      ...source,
      seq: this.nextSeq,
      role: source.speaker === 'assistant' ? 'assistant' : 'user',
      ...(messageId !== undefined ? { messageId } : {}),
    };
    if (this.filePath !== undefined) {
      mkdirSync(path.dirname(this.filePath), { recursive: true });
      appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, 'utf8');
    }
    this.nextSeq += 1;
    this.records.push(record);
    this.byId.set(record.id, record);
    return { record, appended: true };
  }

  get(id: string): ConversationArchiveRecord | undefined {
    return this.byId.get(id);
  }

  count(): number {
    return this.records.length;
  }

  list(limit?: number): readonly ConversationArchiveRecord[] {
    if (limit === undefined) return [...this.records];
    return this.records.slice(-Math.max(1, Math.trunc(limit) || 1));
  }

  readAfter(cursor: string | undefined, limit = 100): ArchiveReadResult {
    const after = cursor === undefined || cursor === '' ? 0 : Number(cursor);
    if (!Number.isInteger(after) || after < 0) throw new Error(`Invalid conversation archive cursor: ${String(cursor)}`);
    const n = Math.max(1, Math.min(1000, Math.trunc(limit) || 100));
    const records = this.records.filter((record) => record.seq > after).slice(0, n);
    const last = records.at(-1);
    return {
      records,
      nextCursor: last === undefined ? String(after) : String(last.seq),
      hasMore: last !== undefined && this.records.some((record) => record.seq > last.seq),
    };
  }

  /** User-authorized purge is the one exception to append-only writes. */
  purgeByIds(ids: readonly string[], saltedHashes: readonly string[], salt: string): number {
    this.assertWritablePath();
    const idSet = new Set(ids);
    const hashSet = new Set(saltedHashes);
    const kept = this.records.filter((record) =>
      !idSet.has(record.id) && !hashSet.has(computeSaltedContentHash(record.rawText, salt)),
    );
    const removed = this.records.length - kept.length;
    if (removed === 0) return 0;
    if (this.filePath !== undefined) {
      const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      try {
        mkdirSync(path.dirname(this.filePath), { recursive: true });
        this.persistArchiveReplacement(
          tmp,
          kept.map((record) => JSON.stringify(record)).join('\n') + (kept.length > 0 ? '\n' : ''),
        );
      } catch (error) {
        try { this.assertWritablePath(); unlinkSync(tmp); } catch { /* temp absent or cleanup refused; keep the original failure */ }
        throw error;
      }
    }
    this.records = kept;
    this.byId = new Map(kept.map((record) => [record.id, record]));
    return removed;
  }

  /**
   * One narrow seam around the replacement write/rename pair so tests can
   * inject a local filesystem failure without replacing the global fs module.
   * No fsync is performed here; this is process-level failure atomicity only.
   */
  protected persistArchiveReplacement(tempPath: string, contents: string): void {
    if (this.filePath === undefined) throw new Error('Conversation archive has no file path.');
    this.assertWritablePath();
    writeFileSync(tempPath, contents, 'utf8');
    renameSync(tempPath, this.filePath);
  }

  /** File-backed residual verification rereads the durable JSONL, not the cache. */
  private recordsForVerification(): readonly ConversationArchiveRecord[] {
    if (this.filePath === undefined) return this.records;
    return new ConversationArchive(this.filePath, this.layout).records;
  }

  countResidualHashes(saltedHashes: readonly string[], salt: string): number {
    if (saltedHashes.length === 0) return 0;
    const wanted = new Set(saltedHashes);
    let residual = 0;
    for (const record of this.recordsForVerification()) {
      if (wanted.has(computeSaltedContentHash(record.rawText, salt))) residual += 1;
    }
    return residual;
  }

  countResiduals(ids: readonly string[], saltedHashes: readonly string[], salt: string): number {
    const idSet = new Set(ids);
    const hashSet = new Set(saltedHashes);
    return this.recordsForVerification().filter((record) =>
      idSet.has(record.id) || hashSet.has(computeSaltedContentHash(record.rawText, salt)),
    ).length;
  }
}
