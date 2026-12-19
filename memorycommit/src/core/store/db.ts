import type { LegacyClueGraph } from '../clue-graph.js';
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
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
import { assertActiveStoragePath, assertWritableStoragePath, freezeStorageLayout, resolveStorageLayout } from '../storage/layout-resolver.js';
import type { StorageLayoutConfig } from '../types/storage-layout.js';
import type { MemoryRelationship } from '../types/relationship.js';
import type { ConversationSessionState } from '../types/conversation.js';
import type { DeletionRequestRecord } from '../types/forget-request.js';
import type { ModelRoutingAuditRecord } from '../../model/model-access-policy.js';
import type { FollowUpPlan, FollowUpState } from '../types/follow-up.js';
import { createEmptySupervisorLedger, type SupervisorLedgerState } from '../supervisor/supervisor-ledger.js';
import type { EvolutionRequest } from '../types/evolution-request.js';
import { CURRENT_CORE_SCHEMA_VERSION, migrateCoreState } from './schema-migrations.js';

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
  readonly schemaVersion: typeof CURRENT_CORE_SCHEMA_VERSION;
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
  /** Persistent Active Memory edges; only the proposal pipeline may add one. */
  relationships: Record<string, MemoryRelationship>;
  /** Session-scoped summaries and the response-side egress guard; never MemoryItems. */
  conversationSessions: Record<string, ConversationSessionState>;
  /** Named incremental read cursors into the separate conversation archive. */
  archiveCursors: Record<string, string>;
  /** Persistent two-stage deletion requests; pending ones never expire automatically. */
  deletionRequests: Record<string, DeletionRequestRecord>;
  /** Content-free model-routing decisions recorded by Dreaming runs. */
  modelRoutingAuditLog: ModelRoutingAuditRecord[];
  /** Explicit owner-authored time-bound follow-ups; never generated from ordinary memories. */
  followUpPlans: Record<string, FollowUpPlan>;
  followUpState: FollowUpState;
  /** Bounded content-free supervision observations; never memory content or thresholds. */
  supervisorLedger: SupervisorLedgerState;
  /** Scoped owner-authorised EvolutionRequests; protocol records only, not deployment. */
  evolutionRequests: Record<string, EvolutionRequest>;
  legacyClueGraph?: LegacyClueGraph;
  /** Audited owner promotions from candidate to active (batch confirm). */
  promotionAudits?: PromotionAuditEntry[];
  /** Legacy injection cooldown memory: itemId → last surfaced UTC. */
  injectionRecency?: Record<string, string>;
}

export function createEmptyCoreState(salt: string = generateFingerprintSalt()): CoreState {
  return {
    schemaVersion: CURRENT_CORE_SCHEMA_VERSION,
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
    promotionAudits: [],
    schemaAlerts: [],
    meta: {},
    eventSeq: 0,
    workingCapacity: 3,
    accessLog: [],
    relationships: {},
    conversationSessions: {},
    archiveCursors: {},
    deletionRequests: {},
    modelRoutingAuditLog: [],
    followUpPlans: {},
    followUpState: { enabled: true, deliveredByUtcDay: {} },
    supervisorLedger: createEmptySupervisorLedger(),
    evolutionRequests: {},
  };
}

export interface PromotionAuditEntry {
  readonly auditId: string;
  readonly timestampUtc: string;
  readonly actor: string;
  readonly count: number;
  readonly pinned: number;
  readonly itemIds: readonly string[];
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
  /** Test seam: runs after the temp file is fsynced and before the rename. */
  readonly beforeRename?: () => void | Promise<void>;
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

type StateDocument = CoreState & { legacyClueGraphRef?: string };

export class ColdClueGraphUnavailableError extends Error {
  constructor(readonly graphPath: string, readonly digest: string, detail: string) {
    super(
      `Cold clue graph sidecar unavailable at ${graphPath} (expected sha256 ${digest}). ` +
      `Recovery: restore state via importBackup from the JSONL export, then reopen. ${detail}`,
    );
    this.name = 'ColdClueGraphUnavailableError';
  }
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try { await rename(from, to); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '') || attempt === 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * 2 ** attempt));
    }
  }
}

async function fsyncDirectory(dir: string): Promise<void> {
  try {
    const handle = await open(dir, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  } catch { /* directory fsync is not supported on every platform */ }
}

export class JsonFileStore implements TransactionalStore {
  private state: CoreState;
  private queue: Promise<unknown> = Promise.resolve();
  private lastMtimeMs = -1;
  private lastSize = -1;
  private graphDigest: string | undefined;
  private readonly layout: StorageLayoutConfig;

  private constructor(
    private readonly filePath: string,
    state: CoreState,
    graphDigest: string | undefined,
    private readonly beforeRename?: () => void | Promise<void>,
    layout: StorageLayoutConfig = resolveStorageLayout(),
    private readonly requireActive: boolean = false,
  ) {
    this.state = state;
    this.graphDigest = graphDigest;
    this.layout = freezeStorageLayout(layout);
  }

  private graphFilePath(digest: string): string {
    return `${this.filePath}.clue-${digest}.json`;
  }

  get stateFilePath(): string {
    return this.filePath;
  }

  /** Read-only authoritative layout captured when this Store was opened. */
  get storageLayout(): StorageLayoutConfig {
    return this.layout;
  }

  private assertWritablePath(): void {
    assertWritableStoragePath(this.filePath, this.layout);
    if (this.requireActive) assertActiveStoragePath(this.filePath, this.layout);
  }

  private async readColdGraph(digest: string): Promise<LegacyClueGraph> {
    const graphPath = this.graphFilePath(digest);
    let text: string;
    try { text = await readFile(graphPath, 'utf8'); }
    catch (error) { throw new ColdClueGraphUnavailableError(graphPath, digest, error instanceof Error ? error.message : String(error)); }
    if (sha256Text(text) !== digest) throw new ColdClueGraphUnavailableError(graphPath, digest, 'sha256 does not match the linked digest.');
    try { return JSON.parse(text) as LegacyClueGraph; }
    catch { throw new ColdClueGraphUnavailableError(graphPath, digest, 'sidecar is not valid JSON.'); }
  }

  private readColdGraphSync(digest: string): LegacyClueGraph {
    const graphPath = this.graphFilePath(digest);
    let text: string;
    try { text = readFileSync(graphPath, 'utf8'); }
    catch (error) { throw new ColdClueGraphUnavailableError(graphPath, digest, error instanceof Error ? error.message : String(error)); }
    if (sha256Text(text) !== digest) throw new ColdClueGraphUnavailableError(graphPath, digest, 'sha256 does not match the linked digest.');
    try { return JSON.parse(text) as LegacyClueGraph; }
    catch { throw new ColdClueGraphUnavailableError(graphPath, digest, 'sidecar is not valid JSON.'); }
  }

  private async hydrateDocument(raw: string): Promise<{ state: CoreState; digest: string | undefined }> {
    const doc = JSON.parse(raw) as StateDocument;
    const { legacyClueGraphRef, ...rest } = doc;
    const digest = typeof legacyClueGraphRef === 'string' ? legacyClueGraphRef : undefined;
    const state = migrateCoreState(rest);
    if (digest !== undefined) state.legacyClueGraph = await this.readColdGraph(digest);
    return { state, digest };
  }

  private hydrateDocumentSync(raw: string): { state: CoreState; digest: string | undefined } {
    const doc = JSON.parse(raw) as StateDocument;
    const { legacyClueGraphRef, ...rest } = doc;
    const digest = typeof legacyClueGraphRef === 'string' ? legacyClueGraphRef : undefined;
    const state = migrateCoreState(rest);
    if (digest !== undefined) state.legacyClueGraph = this.readColdGraphSync(digest);
    return { state, digest };
  }

  static async open(filePath: string, options: OpenJsonFileStoreOptions = {}): Promise<JsonFileStore> {
    // Always block writes into a legacy archive, even when callers omit layout options.
    const trustedLayout = options.layout ?? resolveStorageLayout();
    const requireActive = options.layout !== undefined;
    assertWritableStoragePath(filePath, trustedLayout);
    if (requireActive) assertActiveStoragePath(filePath, trustedLayout);
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const fresh = createEmptyCoreState(options.salt);
      const store = new JsonFileStore(filePath, fresh, undefined, options.beforeRename, trustedLayout, requireActive);
      await store.writeState(fresh, undefined);
      const info = await stat(filePath);
      store.lastMtimeMs = info.mtimeMs;
      store.lastSize = info.size;
      return store;
    }
    const dummy = new JsonFileStore(filePath, createEmptyCoreState(options.salt), undefined, options.beforeRename, trustedLayout, requireActive);
    const loaded = await dummy.hydrateDocument(raw);
    const store = new JsonFileStore(filePath, loaded.state, loaded.digest, options.beforeRename, trustedLayout, requireActive);
    const info = await stat(filePath);
    store.lastMtimeMs = info.mtimeMs;
    store.lastSize = info.size;
    return store;
  }

  read(): CoreState {
    // Other bridge processes may have written since our last read. A stat check
    // is cheap; parse only when the file actually changed.
    try {
      const info = statSync(this.filePath);
      if (info.mtimeMs !== this.lastMtimeMs || info.size !== this.lastSize) {
        const loaded = this.hydrateDocumentSync(readFileSync(this.filePath, 'utf8'));
        this.state = loaded.state;
        this.graphDigest = loaded.digest;
        this.lastMtimeMs = info.mtimeMs;
        this.lastSize = info.size;
      }
    } catch { /* keep the last known state if the file is momentarily unavailable */ }
    return this.state;
  }

  transact<T>(work: (draft: CoreState) => T | Promise<T>): Promise<T> {
    const task = this.queue.then(async () => {
      // Validate before creating the lock file too: after a parent-path alias is
      // redirected, even a lock write would land inside the legacy archive.
      this.assertWritablePath();
      const release = await acquireFileLock(`${this.filePath}.lock`);
      try {
        this.assertWritablePath();
        // Reload inside the lock only when another process replaced the file.
        const info = await stat(this.filePath);
        if (info.mtimeMs !== this.lastMtimeMs || info.size !== this.lastSize) {
          const latest = await this.hydrateDocument(await readFile(this.filePath, 'utf8'));
          this.state = latest.state;
          this.graphDigest = latest.digest;
          this.lastMtimeMs = info.mtimeMs;
          this.lastSize = info.size;
        }
        const latest = this.state;
        const draft = this.cloneForDraft(latest);
        const result = await work(draft);
        let digest = this.graphDigest;
        if (draft.legacyClueGraph === undefined) {
          digest = undefined;
        } else if (draft.legacyClueGraph !== latest.legacyClueGraph || digest === undefined) {
          digest = await this.writeGraphFile(draft.legacyClueGraph);
        }
        await this.writeState(draft, digest);
        await this.cleanupSupersededGraphs(digest);
        this.state = draft;
        this.graphDigest = digest;
        const after = await stat(this.filePath);
        this.lastMtimeMs = after.mtimeMs;
        this.lastSize = after.size;
        return result;
      } finally {
        await release();
      }
    });
    this.queue = task.catch(() => undefined);
    return task;
  }

  private cloneForDraft(state: CoreState): CoreState {
    const { legacyClueGraph, ...hot } = state;
    const draft = structuredClone(hot) as unknown as CoreState;
    // The clue graph is immutable for normal hot transactions. Reusing the
    // reference lets us detect rare graph changes in O(1) and avoid serializing 3MB.
    if (legacyClueGraph !== undefined) draft.legacyClueGraph = legacyClueGraph;
    return draft;
  }

  private async writeGraphFile(graph: LegacyClueGraph): Promise<string> {
    const text = JSON.stringify(graph);
    const digest = sha256Text(text);
    const target = this.graphFilePath(digest);
    this.assertWritablePath();
    try { await stat(target); } catch { await this.writeFileDurable(target, text); }
    return digest;
  }

  private async writeFileDurable(target: string, text: string): Promise<void> {
    assertWritableStoragePath(target, this.layout);
    await mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    await writeFile(tmp, text, 'utf8');
    const handle = await open(tmp, 'r+');
    try { await handle.sync(); } finally { await handle.close(); }
    await renameWithRetry(tmp, target);
    await fsyncDirectory(path.dirname(target));
  }

  private async cleanupSupersededGraphs(currentDigest: string | undefined): Promise<void> {
    const name = path.basename(this.filePath);
    const prefix = name + '.clue-';
    const current = currentDigest === undefined ? undefined : prefix + currentDigest + '.json';
    let entries: string[];
    try { entries = await readdir(path.dirname(this.filePath)); } catch { return; }
    for (const entry of entries) {
      if (!entry.startsWith(prefix) || !entry.endsWith('.json') || entry === current) continue;
      const target = path.join(path.dirname(this.filePath), entry);
      try {
        const info = await stat(target);
        if (Date.now() - info.mtimeMs > 60_000) await unlink(target);
      } catch { /* another process may have removed it */ }
    }
  }

  private async writeState(state: CoreState, digest: string | undefined): Promise<void> {
    this.assertWritablePath();
    const { legacyClueGraph: _graph, ...hot } = state;
    const doc: StateDocument = digest === undefined ? hot : { ...hot, legacyClueGraphRef: digest };
    const text = `${JSON.stringify(doc, null, 2)}\n`;
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    await writeFile(tmp, text, 'utf8');
    const handle = await open(tmp, 'r+');
    try { await handle.sync(); } finally { await handle.close(); }
    if (this.beforeRename !== undefined) await this.beforeRename();
    await renameWithRetry(tmp, this.filePath);
    await fsyncDirectory(path.dirname(this.filePath));
  }
}
