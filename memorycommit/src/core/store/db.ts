import type { LegacyClueGraph } from '../clue-graph.js';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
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
import { assertActiveStoragePath } from '../storage/layout-resolver.js';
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
export class JsonFileStore implements TransactionalStore {
  private state: CoreState;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly filePath: string,
    state: CoreState,
  ) {
    this.state = state;
  }

  static async open(filePath: string, options: OpenJsonFileStoreOptions = {}): Promise<JsonFileStore> {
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
    return this.state;
  }

  transact<T>(work: (draft: CoreState) => T | Promise<T>): Promise<T> {
    const task = this.queue.then(async () => {
      const draft = structuredClone(this.state);
      const result = await work(draft);
      await this.writeState(draft);
      this.state = draft;
      return result;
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
