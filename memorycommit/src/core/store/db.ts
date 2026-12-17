import type { LegacyClueGraph } from '../clue-graph.js';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { SourceState } from '../types/constitution.js';
import type {
  LeakBlockLogEntry,
  PersonaEntry,
  SuppressionRecord,
  TombstoneRecord,
} from '../types/ledger-egress.js';
import type { CommitReceipt, RejectionLogEntry } from '../types/proposal-receipt.js';
import type { CommitAlert } from '../gate-write/commit-pipeline.js';
import type { AccessLogEntry } from '../working-memory.js';
import type { MemoryItem, MemorySource } from '../types/source-item.js';
import type { ConfirmationQueueEntry, ConfirmationQuotaUsage } from '../confirm-queue/confirmation-queue.js';
import type { MigrationAuditReport } from '../../migrate/audit-report.js';
import type { LegacySummaryView } from '../../migrate/importer.js';
import { generateFingerprintSalt } from '../ledger/fingerprint.js';
import { assertActiveStoragePath, assertWritableStoragePath } from '../storage/layout-resolver.js';
import type { StorageLayoutConfig } from '../types/storage-layout.js';

export interface StoredSnapshot {
  readonly runId: string;
  readonly cycle: 'small' | 'large' | 'manual';
  readonly createdAtUtc: string;
  readonly snapshotHash: string;
  readonly sourceIds: readonly string[];
  readonly itemIds: readonly string[];
  readonly sourceStateDigest: string;
}

/** The complete durable state of the single Core. */
export interface CoreState {
  readonly schemaVersion: 1;
  readonly salt: string;
  sources: Record<string, MemorySource>;
  sourceStates: Record<string, SourceState>;
  items: Record<string, MemoryItem>;
  tombstones: TombstoneRecord[];
  suppressions: SuppressionRecord[];
  confirmationQueue: ConfirmationQueueEntry[];
  rejections: RejectionLogEntry[];
  leakBlockLog: LeakBlockLogEntry[];
  personaEntries: PersonaEntry[];
  snapshots: Record<string, StoredSnapshot>;
  quotaUsage: Record<string, ConfirmationQuotaUsage>;
  receiptsByDigest: Record<string, CommitReceipt>;
  idCounters: Record<string, number>;
  leakBlockCounts: Record<string, number>;
  tombstoneReplayCompleted: boolean;
  migrationReports: Record<string, MigrationAuditReport>;
  legacySummaryViews: Record<string, LegacySummaryView>;
  schemaAlerts: CommitAlert[];
  meta: Record<string, string>;
  eventSeq: number;
  workingCapacity: number;
  accessLog: AccessLogEntry[];
  legacyClueGraph?: LegacyClueGraph;
  /** Legacy injection cooldown memory: itemId → last surfaced UTC. */
  injectionRecency?: Record<string, string>;
}

export function createEmptyCoreState(salt: string = generateFingerprintSalt()): CoreState {
  return {
    schemaVersion: 1,
    salt,
    sources: {},
    sourceStates: {},
    items: {},
    tombstones: [],
    suppressions: [],
    confirmationQueue: [],
    rejections: [],
    leakBlockLog: [],
    personaEntries: [],
    snapshots: {},
    quotaUsage: {},
    receiptsByDigest: {},
    idCounters: {},
    leakBlockCounts: {},
    tombstoneReplayCompleted: true,
    migrationReports: {},
    legacySummaryViews: {},
    schemaAlerts: [],
    meta: {},
    eventSeq: 0,
    workingCapacity: 3,
    accessLog: [],
  };
}

export interface TransactionalStore {
  read(): CoreState;
  transact<T>(work: (draft: CoreState) => T | Promise<T>): Promise<T>;
}

/** In-memory store with the same atomic copy-on-write transaction semantics. */
export class InMemoryStore implements TransactionalStore {
  private state: CoreState;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(initial?: CoreState) {
    this.state = initial ?? createEmptyCoreState();
  }

  read(): CoreState {
    return this.state;
  }

  transact<T>(work: (draft: CoreState) => T | Promise<T>): Promise<T> {
    const task = this.queue.then(async () => {
      const draft = structuredClone(this.state);
      const result = await work(draft);
      this.state = draft;
      return result;
    });
    this.queue = task.catch(() => undefined);
    return task;
  }
}

export interface OpenJsonFileStoreOptions {
  readonly layout?: StorageLayoutConfig;
  readonly salt?: string;
}

/**
 * A lean durable store: one JSON document, replaced atomically (temp file +
 * rename) after every successful transaction. Mutations happen on a clone, so
 * a thrown error never leaves a partial write behind.
 */
const LOCK_TIMEOUT_MS = 20_000;
const LOCK_STALE_MS = 120_000;

async function acquireFileLock(lockPath: string): Promise<() => Promise<void>> {
  await mkdir(path.dirname(lockPath), { recursive: true });
  const start = Date.now();
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx');
      await handle.writeFile(`${process.pid} ${Date.now()}\n`, 'utf8');
      return async () => {
        try { await handle.close(); } finally { await unlink(lockPath).catch(() => undefined); }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch { /* lock vanished; retry */ }
      if (Date.now() - start >= LOCK_TIMEOUT_MS) {
        throw new Error(`STATE_LOCK_TIMEOUT: could not lock ${lockPath}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10 + Math.floor(Math.random() * 20)));
    }
  }
}

export class JsonFileStore implements TransactionalStore {
  private state: CoreState;
  private queue: Promise<unknown> = Promise.resolve();
  private lastMtimeMs = -1;
  private lastSize = -1;

  private constructor(
    private readonly filePath: string,
    state: CoreState,
  ) {
    this.state = state;
  }

  static async open(filePath: string, options: OpenJsonFileStoreOptions = {}): Promise<JsonFileStore> {
    // Always block writes into a legacy archive, even when callers omit layout options.
    assertWritableStoragePath(filePath, options.layout);
    if (options.layout) assertActiveStoragePath(filePath, options.layout);
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const fresh = createEmptyCoreState(options.salt);
      const store = new JsonFileStore(filePath, fresh);
      await store.writeState(fresh);
      return store;
    }
    const parsed = JSON.parse(raw) as CoreState;
    if (parsed.schemaVersion !== 1) {
      throw new Error(`Unsupported core state schemaVersion: ${String(parsed.schemaVersion)}`);
    }
    return new JsonFileStore(filePath, parsed);
  }

  read(): CoreState {
    // Other bridge processes may have written since our last read. A stat check
    // is cheap; parse only when the file actually changed.
    try {
      const info = statSync(this.filePath);
      if (info.mtimeMs !== this.lastMtimeMs || info.size !== this.lastSize) {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as CoreState;
        if (parsed.schemaVersion === 1) {
          this.state = parsed;
          this.lastMtimeMs = info.mtimeMs;
          this.lastSize = info.size;
        }
      }
    } catch { /* keep the last known state if the file is momentarily unavailable */ }
    return this.state;
  }

  transact<T>(work: (draft: CoreState) => T | Promise<T>): Promise<T> {
    const task = this.queue.then(async () => {
      const release = await acquireFileLock(`${this.filePath}.lock`);
      try {
        // Reload inside the lock so two bridges never apply transactions to a
        // stale snapshot and overwrite each other's writes.
        const raw = await readFile(this.filePath, 'utf8');
        const latest = JSON.parse(raw) as CoreState;
        if (latest.schemaVersion !== 1) throw new Error(`Unsupported core state schemaVersion: ${String(latest.schemaVersion)}`);
        this.state = latest;
        const draft = structuredClone(latest);
        const result = await work(draft);
        await this.writeState(draft);
        this.state = draft;
        this.lastMtimeMs = -1;
        this.lastSize = -1;
        return result;
      } finally {
        await release();
      }
    });
    this.queue = task.catch(() => undefined);
    return task;
  }

  private async writeState(state: CoreState): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    await rename(tmp, this.filePath);
  }
}
