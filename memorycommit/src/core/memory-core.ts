import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  FrameType,
  HighImpactDomain,
  ItemStatus,
  ReasonCode,
  SourceState,
  TimeQuality,
} from './types/constitution.js';
import type {
  CommitReceipt,
  MemoryProposal,
  RejectionLogEntry,
} from './types/proposal-receipt.js';
import { ITEM_KINDS, isItemKind } from './types/constitution.js';
import type { JsonSchema } from '../adapters/local-model-client.js';
import {
  FOLLOW_UP_COOLDOWN_MINUTES,
  FOLLOW_UP_MAX_CONTENT_CHARS,
  FOLLOW_UP_MAX_PENDING_PER_SESSION,
  FOLLOW_UP_MAX_PER_UTC_DAY,
  type FollowUpClaimResult,
  type FollowUpPlan,
} from './types/follow-up.js';
import {
  appendSupervisorEvent as appendSupervisorLedgerEvent,
  listSupervisorEvents as listSupervisorEventsFromLedger,
  summarizeSupervisorLedger as summarizeSupervisorLedgerState,
  type SupervisorEventInput,
  type SupervisorEventKind,
  type SupervisorLedgerSummary,
} from './supervisor/supervisor-ledger.js';
import {
  EVOLUTION_MAX_EXPIRY_DAYS,
  EVOLUTION_MAX_TITLE_CHARS,
  evolutionScopeDigest,
  isEvolutionMachineCode,
  isModelEvolutionActor,
  isOwnerEvolutionActor,
  validateEvolutionScope,
} from './evolution/evolution-request.js';
import { EVOLUTION_REQUEST_STATUSES } from './types/evolution-request.js';
import type {
  EvolutionActor,
  EvolutionRequest,
  EvolutionRequestListOutcome,
  EvolutionRequestOrigin,
  EvolutionRequestOutcome,
  EvolutionRequestStatus,
} from './types/evolution-request.js';
import type { MemoryItem, MemorySource, SourceProvenance, EvidenceSpan } from './types/source-item.js';
import type { PersonaEntry, SuppressionRecord, TombstoneRecord } from './types/ledger-egress.js';
import type { StorageLayoutConfig } from './types/storage-layout.js';
import type { DreamingCycle, DreamingSnapshot } from './dreaming/snapshot-builder.js';
import {
  buildDreamingSnapshot,
  toStoredSnapshot,
} from './dreaming/snapshot-builder.js';
import {
  archiveExpiredHypotheses,
  DEFAULT_DREAMING_BUDGETS,
  DreamingBudgetExceededError,
  DreamingCycleGuard,
} from './dreaming/dreaming-guard.js';
import {
  computeProposalDigest,
  commitProposal as runCommitPipeline,
  type CommitAlert,
  type CommitDependencies,
  type PersistItemParams,
} from './gate-write/commit-pipeline.js';
import { countDistinctUtcDays } from './gate-write/admission-engine.js';
import { detectHighImpactDomains } from './gate-write/high-impact.js';
import { activationMemoryItems, searchMemoryItems, type MemorySearchHit } from './search.js';
import {
  isHitAccessKind,
  planWorkingSet,
  pruneAccessLogEntries,
  type AccessLogEntry,
  type WorkingSetPlan,
} from './working-memory.js';
import { planFlush as planFlushItems, type FlushCandidate } from './flush.js';
import { buildAutoSinkSummary } from './auto-sink.js';
import { parseBackup, serializeBackup } from './backup.js';
import type { EvidenceGuardContext } from './gate-write/evidence-guard.js';
import {
  checkTombstones,
  isItemSuppressedByRules,
  type TombstoneCheckResult,
} from './ledger/tombstone.js';
import type {
  ConfirmDeletionRequestResult,
  DeletionConfirmActor,
  DeletionPurgePlan,
  DeletionRequestRecord,
} from './types/forget-request.js';
import { PURGE_EXTERNAL_EXCLUSIONS } from './types/forget-request.js';
import { createCoreStorageRegistry } from './store/storage-layers.js';
import { assertManagedArtifactScopePhysical, ManagedArtifactPurge, resolveManagedArtifactScope, type ManagedArtifactScope } from './store/managed-artifact-purge.js';
import { resolveStorageLayout, storageLayoutsEqual } from './storage/layout-resolver.js';
import { decideModelAccess, type DreamingModelRoutingConfig, type ModelAccessDecision, type ModelRoutingAuditRecord, type ModelTaskType } from '../model/model-access-policy.js';
import { PurgeResidualError } from './store/storage-registry.js';
import type { PurgeLayerReport } from './types/ledger-egress.js';
import { computeSourceStateDigest } from './ledger/cas.js';
import { computeSaltedContentHash, sha256Hex } from './ledger/fingerprint.js';
import {
  DEFAULT_POLICY,
  admissionConfigFromPolicy,
  type PolicyConfig,
} from './policy.js';
import {
  createConfirmationEntry,
  evaluateConfirmationQuota,
  expireOverdueEntries,
  isHighImpactEntry,
  quotaDayKey,
  toConfirmationView,
  assertBulkApprovalAllowed,
  type ConfirmationActor,
  type ConfirmationQueueEntry,
  type ConfirmationView,
} from './confirm-queue/confirmation-queue.js';
import {
  LeakChecker,
  type LocalModelLeakDetector,
} from './gate-egress/leak-checker.js';
import {
  runEgressPipeline,
  type EgressPipelineInput,
  type EgressPipelineResult,
} from './gate-egress/egress-pipeline.js';
import {
  budgetInjectionResult,
  type InjectionBudgetOptions,
  type InjectionBudgetStats,
} from './gate-egress/injection-budget.js';
import {
  applyPersonaChange as applyPersonaChangePure,
  seedPersonaCore as seedPersonaCorePure,
  type PersonaChangeRequest,
  type PersonaChangeResult,
} from './persona/persona-manager.js';
import {
  InMemoryStore,
  JsonFileStore,
  type CoreState,
  type StoredSnapshot,
  type TransactionalStore,
} from './store/db.js';
import {
  applyLegacyImportToState,
  type LegacyImportPlan,
} from '../migrate/importer.js';
import type { MigrationAuditReport } from '../migrate/audit-report.js';
import { validateProposalSchema } from './gate-write/schema-guard.js';
import { resolveDualTime } from './dual-time.js';
import type { MemoryRelationship, RelationshipTraversalNode, RelationshipType } from './types/relationship.js';
import type { ConversationArchive } from './archive/conversation-archive.js';
import { traverseRelationships } from './relationship-graph.js';
import { resolveRetrievalConfig, type RetrievalInjectionConfigV1 } from './retrieval-config.js';

export interface MemoryCoreOptions {
  readonly store: TransactionalStore;
  readonly policy?: PolicyConfig;
  readonly nowUtc?: () => string;
  readonly localModel?: LocalModelLeakDetector;
  readonly leakChecker?: LeakChecker;
  /** Optional raw conversation archive; purge cascades into it when configured. */
  readonly archive?: ConversationArchive;
  /** Explicit new-system-owned file artifact directories, resolved from the host configuration. */
  readonly managedArtifactScope?: ManagedArtifactScope;
  /** Same trusted storage configuration that was used to open the persistent store. */
  readonly storageLayout?: StorageLayoutConfig;
  /** Server-side candidate routes + endpoint allowlist for deterministic Dreaming model routing. */
  readonly dreamingModelRouting?: DreamingModelRoutingConfig;
  /** Frozen versioned retrieval/injection defaults; omitted values resolve from the v1 config file. */
  readonly retrievalConfig?: RetrievalInjectionConfigV1;
}

export interface RecordSourceInput {
  readonly id?: string;
  readonly sessionId: string;
  readonly speaker: string;
  readonly speakerName?: string;
  readonly audience?: readonly string[];
  readonly rawText: string;
  readonly frame?: FrameType;
  readonly isRoleplaySegment?: boolean;
  readonly validTimeUtc?: string | null;
  readonly timeQuality?: TimeQuality;
  readonly recordedAtUtc?: string;
  readonly provenance?: SourceProvenance;
  readonly confirmedFromSourceId?: string;
  readonly annotationNote?: string;
}

export function materializeMemorySource(
  input: RecordSourceInput,
  id: string,
  recordedAtUtc: string,
): MemorySource {
  const validTimeUtc = input.validTimeUtc === undefined ? null : input.validTimeUtc;
  const timeQuality: TimeQuality = input.timeQuality ?? (validTimeUtc === null ? 'unknown' : 'exact');
  return {
    id,
    sessionId: input.sessionId,
    speaker: input.speaker,
    ...(input.speakerName !== undefined && input.speakerName.trim() !== '' ? { speakerName: input.speakerName } : {}),
    audience: input.audience ?? [],
    rawText: input.rawText,
    frame: input.frame ?? 'literal',
    isRoleplaySegment: input.isRoleplaySegment ?? false,
    validTimeUtc,
    timeQuality,
    recordedAtUtc,
    provenance: input.provenance ?? 'live',
    ...(input.confirmedFromSourceId !== undefined ? { confirmedFromSourceId: input.confirmedFromSourceId } : {}),
    ...(input.annotationNote !== undefined ? { annotationNote: input.annotationNote } : {}),
  };
}

export interface ConfirmationApprovalResult {
  readonly ok: boolean;
  readonly queueId: string;
  readonly itemId?: string;
  readonly confirmedSourceId?: string;
  readonly reasonCode?: ReasonCode;
  readonly reasonSummary?: string;
}

export interface FalsePositiveReviewResult {
  readonly ok: boolean;
  readonly queueId?: string;
  readonly reasonSummary: string;
}

export interface CaptureSnapshotInput {
  readonly runId: string;
  readonly cycle: DreamingCycle;
  readonly maxItems?: number;
}

export function estimateDreamingTokens(text: string): number {
  const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length;
  return cjk + Math.ceil((text.length - cjk) / 4);
}

export interface DreamingProposalDraft {
  readonly candidateKind: string;
  readonly subject: string;
  readonly topicSlot: string;
  readonly content: string;
  readonly reason: string;
  readonly evidenceSpans: readonly { readonly sourceId: string; readonly quotedText: string }[];
  readonly importanceHint?: number;
  readonly nominateForConfirm?: boolean;
}

export interface DreamingModelPort {
  isHealthy(): Promise<boolean>;
  runFencedJsonTask<T>(input: { task: string; schema: JsonSchema; data: unknown }): Promise<
    { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string }
  >;
}

export type DreamingTickStatus =
  | 'completed'
  | 'skipped_model_unavailable'
  | 'skipped_model_unhealthy'
  | 'skipped_model_policy'
  | 'skipped_no_input'
  | 'not_due'
  | 'model_failed'
  | 'budget_exceeded'
  | 'error';

export interface DreamingTickResult {
  readonly status: DreamingTickStatus;
  readonly cycle: DreamingCycle;
  readonly runId?: string;
  readonly snapshotHash?: string;
  readonly proposalCount?: number;
  readonly acceptedCount?: number;
  readonly rejectedCount?: number;
  readonly reason?: string;
  readonly archiveCursor?: string;
  readonly archiveWindowCount?: number;
}

export function nextStateId(state: CoreState, prefix: string): string {
  const n = (state.idCounters[prefix] ?? 0) + 1;
  state.idCounters[prefix] = n;
  return `${prefix}_${String(n).padStart(6, '0')}`;
}

function snapshotStillValid(state: CoreState, stored: StoredSnapshot): boolean {
  const subset: Record<string, SourceState> = {};
  for (const id of stored.sourceIds) {
    if (state.sourceStates[id] !== 'active' || state.sources[id] === undefined) return false;
    subset[id] = 'active';
  }
  return computeSourceStateDigest(subset) === stored.sourceStateDigest;
}

function isAssistantSpeakerName(speaker: string): boolean {
  const s = speaker.trim().toLowerCase();
  return s === 'assistant' || s === 'ai' || s === 'bot' || s === '助手';
}

function defaultItemDisclosure(proposal: { content: string }, highImpactDomain: HighImpactDomain | undefined): 'D0' | 'D1' {
  if (highImpactDomain !== undefined) return 'D0';
  if (/日记|心里话|内心独白|\bdiary\b|inner thoughts?/i.test(proposal.content)) return 'D0';
  if (/考试|成绩|分数|排名|\bexam\b|\bgrades?\b|\bscores?\b/i.test(proposal.content)) return 'D0';
  return 'D1';
}

/**
 * MemoryCore is the single arbiter. All durable writes (sources, snapshots,
 * proposal commits, confirmation decisions, persona, migration) go through its
 * transactional store; external adapters only translate I/O.
 */
export class MemoryCore {
  readonly store: TransactionalStore;
  readonly policy: PolicyConfig;
  readonly leakChecker: LeakChecker;
  private readonly nowFn: () => string;
  private readonly localModel: LocalModelLeakDetector | undefined;
  private readonly archive: ConversationArchive | undefined;
  private readonly managedArtifacts: ManagedArtifactPurge | undefined;
  private readonly storageLayout: StorageLayoutConfig;
  private readonly retrievalConfig: RetrievalInjectionConfigV1;
  private readonly dreamingModelRouting: DreamingModelRoutingConfig | undefined;

  constructor(options: MemoryCoreOptions) {
    this.store = options.store;
    this.retrievalConfig = options.retrievalConfig ?? resolveRetrievalConfig();
    this.policy = options.policy ?? DEFAULT_POLICY;
    this.nowFn = options.nowUtc ?? (() => new Date().toISOString());
    this.localModel = options.localModel;
    this.archive = options.archive;
    const scope = options.managedArtifactScope;
    if (this.store instanceof JsonFileStore) {
      const storeLayout = this.store.storageLayout;
      if (options.storageLayout !== undefined && !storageLayoutsEqual(options.storageLayout, storeLayout)) {
        throw new Error('storageLayout must match the persistent JsonFileStore authoritative storageLayout.');
      }
      this.storageLayout = storeLayout;
      if (this.archive !== undefined && this.archive.filePath !== undefined
        && !storageLayoutsEqual(this.archive.storageLayout, storeLayout)) {
        throw new Error('ConversationArchive storageLayout must match the persistent JsonFileStore authoritative storageLayout.');
      }
      if (scope === undefined) {
        throw new Error('Persistent JsonFileStore requires a validated managedArtifactScope for purge coverage.');
      }
      if (path.resolve(scope.statePath) !== path.resolve(this.store.stateFilePath)) {
        throw new Error('managedArtifactScope.statePath must match the persistent JsonFileStore state path.');
      }
      assertManagedArtifactScopePhysical(scope, this.storageLayout);
    } else {
      this.storageLayout = options.storageLayout ?? resolveStorageLayout();
      if (scope !== undefined) assertManagedArtifactScopePhysical(scope, this.storageLayout);
    }
    this.managedArtifacts = scope === undefined ? undefined : new ManagedArtifactPurge(scope, this.storageLayout);
    this.dreamingModelRouting = options.dreamingModelRouting;
    this.leakChecker =
      options.leakChecker ??
      (options.localModel ? new LeakChecker({ localModel: options.localModel }) : new LeakChecker());
  }

  static inMemory(options: Omit<MemoryCoreOptions, 'store'> = {}): MemoryCore {
    return new MemoryCore({ ...options, store: new InMemoryStore() });
  }

  nowUtc(): string {
    return this.nowFn();
  }

  readState(): CoreState {
    return this.store.read();
  }

  /** Read-only content-free supervision view. Never mutates state, gates or thresholds. */
  listSupervisorEvents(query: { limit?: number; kind?: SupervisorEventKind; code?: string } = {}) {
    return listSupervisorEventsFromLedger(this.store.read().supervisorLedger, query);
  }

  summarizeSupervisorLedger(): SupervisorLedgerSummary {
    return summarizeSupervisorLedgerState(this.store.read().supervisorLedger);
  }

  private async recordSupervisorEvent(input: SupervisorEventInput): Promise<void> {
    await this.store.transact((draft) => {
      draft.supervisorLedger = appendSupervisorLedgerEvent(draft.supervisorLedger, input);
    });
  }

  isLeakCheckerHealthy(): Promise<boolean> {
    if (!this.localModel) return Promise.resolve(false);
    return this.localModel.isHealthy().catch(() => false);
  }

  /** True once a local model was wired; healthy may still be false (not deployed / not reachable). */
  isLeakCheckerConfigured(): boolean {
    return this.localModel !== undefined;
  }

  private dreamingModel(): DreamingModelPort | undefined {
    const model = this.localModel as unknown as Partial<DreamingModelPort> | undefined;
    return model !== undefined && typeof model.runFencedJsonTask === 'function'
      ? (model as DreamingModelPort)
      : undefined;
  }

  private decideDreamingModel(
    task: ModelTaskType,
    items: readonly MemoryItem[] | undefined,
    nowUtc: string,
  ): ModelAccessDecision {
    return decideModelAccess({
      task,
      candidates: this.dreamingModelRouting?.candidates ?? [],
      trustedEndpoints: this.dreamingModelRouting?.trustedEndpoints ?? [],
      settings: this.getModelAccessSettings(),
      ...(items !== undefined ? { items } : {}),
      nowUtc,
    });
  }

  private async appendModelRoutingAudit(audit: ModelRoutingAuditRecord): Promise<void> {
    await this.store.transact((draft) => { draft.modelRoutingAuditLog.push(audit); });
  }

  /**
   * Runs one bounded Dreaming cycle.
   *
   * With a configured ConversationArchive, the input is one frozen archive
   * window read after the persistent 'dreaming-archive' cursor. The cursor
   * advances only after a completed cycle (not on model failure or budget
   * violation), so retrying reads the same window exactly once.
   * Without an archive the legacy state snapshot path is unchanged except for
   * deterministic model-routing / pre-filtering.
   */
  async runDreamingCycle(options: { cycle?: DreamingCycle; maxItems?: number; runId?: string } = {}): Promise<DreamingTickResult> {
    const cycle = options.cycle ?? 'small';
    const model = this.dreamingModel();
    if (model === undefined) return { status: 'skipped_model_unavailable', cycle };
    if (!(await this.isLeakCheckerHealthy())) return { status: 'skipped_model_unhealthy', cycle };
    const now = this.nowFn();
    const runId = options.runId ?? `dream-${now.replace(/[^0-9]/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`;
    const maxItems = Math.max(1, Math.floor(options.maxItems ?? (cycle === 'small' ? 20 : 60)));
    let snapshot: DreamingSnapshot;
    let modelInput: unknown;
    let allowedEvidenceSourceIds: ReadonlySet<string> | undefined;
    let archiveNextCursor: string | undefined;
    let archiveWindowCount: number | undefined;

    if (this.archive !== undefined) {
      const cursor = this.getArchiveCursor('dreaming-archive');
      const page = this.archive.readAfter(cursor, Math.min(1000, Math.max(1, maxItems)));
      if (page.records.length === 0) {
        await this.recordSupervisorEvent({ atUtc: now, kind: 'archive_cursor_stall', code: 'no_new_records', ...(cursor !== undefined ? { cursor } : {}) });
        return { status: 'skipped_no_input', cycle, runId, reason: 'archive_no_new_records' };
      }
      const decision = this.decideDreamingModel('raw_archive_extraction', undefined, now);
      const recordIds = page.records.map((record) => record.id);
      await this.appendModelRoutingAudit({
        ...decision.audit,
        runId,
        ...(decision.allowed ? { allowedSourceIds: recordIds } : { excludedSourceIds: recordIds }),
      });
      if (!decision.allowed) {
        await this.recordSupervisorEvent({ atUtc: now, kind: 'archive_cursor_stall', code: decision.reason, ...(cursor !== undefined ? { cursor } : {}) });
        return { status: 'skipped_model_policy', cycle, runId, reason: decision.reason };
      }
      for (const record of page.records) {
        if (this.store.read().sources[record.id] === undefined) await this.recordSource(record);
      }
      try {
        snapshot = await this.captureSnapshot({ runId, cycle, maxItems });
      } catch (error) {
        await this.recordSupervisorEvent({ atUtc: now, kind: 'archive_cursor_stall', code: 'snapshot_error', ...(cursor !== undefined ? { cursor } : {}) });
        return { status: 'error', cycle, runId, reason: error instanceof Error ? error.message : String(error) };
      }
      archiveWindowCount = page.records.length;
      archiveNextCursor = page.nextCursor;
      allowedEvidenceSourceIds = new Set(recordIds);
      modelInput = { archiveWindow: page.records };
    } else {
      try {
        snapshot = await this.captureSnapshot({ runId, cycle, maxItems });
      } catch (error) {
        return { status: 'error', cycle, runId, reason: error instanceof Error ? error.message : String(error) };
      }
      if (snapshot.items.length === 0) {
        return { status: 'skipped_no_input', cycle, runId, snapshotHash: snapshot.snapshotHash };
      }
      const decision = this.decideDreamingModel('memory_item_analysis', snapshot.items, now);
      await this.appendModelRoutingAudit({ ...decision.audit, runId });
      if (!decision.allowed) {
        return { status: 'skipped_model_policy', cycle, runId, snapshotHash: snapshot.snapshotHash, reason: decision.reason };
      }
      if (decision.trustCategory === 'trusted_local') {
        modelInput = { snapshot };
      } else {
        const allowedSourceIds = new Set<string>();
        for (const item of decision.allowedItems) {
          for (const sourceId of item.supportingSourceIds) allowedSourceIds.add(sourceId);
          for (const span of item.evidenceSpans) allowedSourceIds.add(span.sourceId);
        }
        modelInput = {
          snapshot: {
            ...snapshot,
            items: decision.allowedItems,
            sources: snapshot.sources.filter((source) => allowedSourceIds.has(source.id)),
          },
        };
      }
    }

    const budget = DEFAULT_DREAMING_BUDGETS[cycle === 'large' ? 'large' : 'small'];
    const guard = new DreamingCycleGuard();
    guard.startCycle(runId, cycle, budget, Date.now());
    const schema: JsonSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['proposals'],
      properties: {
        proposals: {
          type: 'array',
          maxItems: budget.maxProposals,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['candidateKind', 'subject', 'topicSlot', 'content', 'reason', 'evidenceSpans'],
            properties: {
              candidateKind: { type: 'string', enum: ITEM_KINDS },
              subject: { type: 'string', minLength: 1, maxLength: 80 },
              topicSlot: { type: 'string', minLength: 1, maxLength: 120 },
              content: { type: 'string', minLength: 1, maxLength: 500 },
              reason: { type: 'string', minLength: 1, maxLength: 500 },
              importanceHint: { type: 'number', minimum: 0, maximum: 1 },
              nominateForConfirm: { type: 'boolean' },
              evidenceSpans: {
                type: 'array',
                minItems: 1,
                maxItems: 5,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['sourceId', 'quotedText'],
                  properties: {
                    sourceId: { type: 'string', minLength: 1 },
                    quotedText: { type: 'string', minLength: 1, maxLength: 500 },
                  },
                },
              },
            },
          },
        },
      },
    };
    const task = archiveNextCursor === undefined
      ? [
          'You are the Dreaming proposal helper. Given the frozen snapshot below, propose new memory candidates',
          'only when directly supported by exact source quotes. Each quotedText must be a verbatim substring of',
          'the named source rawText. Do not modify sources, do not claim certainty, do not create facts from fantasy.',
          `Return at most ${budget.maxProposals} proposals; return {"proposals":[]} when unsure.`,
          'Every proposal will still pass the normal deterministic write gate.',
        ].join(' ')
      : [
          'You are the Dreaming raw-archive extraction helper. Use only the new archive window below.',
          'Propose memory candidates only when directly supported by exact source quotes from that window.',
          'Each quotedText must be a verbatim substring of the named archive record rawText; evidence from outside the window is forbidden.',
          'Do not modify sources, do not claim certainty, do not create facts from fantasy.',
          `Return at most ${budget.maxProposals} proposals; return {"proposals":[]} when unsure.`,
          'Every proposal will still pass the normal deterministic write gate.',
        ].join(' ');
    let result:
      | { readonly ok: true; readonly value: { readonly proposals: readonly DreamingProposalDraft[] } }
      | { readonly ok: false; readonly reason: string };
    const modelStartedMs = Date.now();
    try {
      result = await model.runFencedJsonTask<{ proposals: DreamingProposalDraft[] }>({
        task,
        schema,
        data: modelInput,
      });
    } catch (error) {
      await this.recordModelLatency(runId, modelStartedMs, archiveNextCursor !== undefined);
      if (archiveNextCursor !== undefined) await this.recordSupervisorEvent({ atUtc: this.nowFn(), kind: 'archive_cursor_stall', code: 'model_failed', cursor: archiveNextCursor });
      guard.closeCycle(runId);
      return { status: 'model_failed', cycle, runId, snapshotHash: snapshot.snapshotHash, reason: error instanceof Error ? error.message : String(error) };
    }
    await this.recordModelLatency(runId, modelStartedMs, archiveNextCursor !== undefined);
    if (!result.ok) {
      if (archiveNextCursor !== undefined) await this.recordSupervisorEvent({ atUtc: this.nowFn(), kind: 'archive_cursor_stall', code: 'model_failed', cursor: archiveNextCursor });
      guard.closeCycle(runId);
      return { status: 'model_failed', cycle, runId, snapshotHash: snapshot.snapshotHash, reason: result.reason };
    }
    const drafts = Array.isArray(result.value.proposals) ? result.value.proposals : [];
    const tokensEstimate = estimateDreamingTokens(JSON.stringify(result.value));
    try {
      guard.record(runId, { proposals: drafts.length, tokens: tokensEstimate }, Date.now());
    } catch (error) {
      if (error instanceof DreamingBudgetExceededError) {
        if (archiveNextCursor !== undefined) await this.recordSupervisorEvent({ atUtc: this.nowFn(), kind: 'archive_cursor_stall', code: 'budget_exceeded', cursor: archiveNextCursor });
        return { status: 'budget_exceeded', cycle, runId, snapshotHash: snapshot.snapshotHash, proposalCount: drafts.length, acceptedCount: 0, rejectedCount: drafts.length, reason: error.message };
      }
      throw error;
    }
    let acceptedCount = 0;
    let rejectedCount = 0;
    for (const draft of drafts) {
      const proposal = this.dreamingProposalFromDraft(snapshot, runId, draft, allowedEvidenceSourceIds);
      if (proposal === undefined) {
        rejectedCount += 1;
        continue;
      }
      try {
        const receipt = await this.commitProposal(proposal);
        if (receipt.accepted) acceptedCount += 1;
        else rejectedCount += 1;
      } catch {
        rejectedCount += 1;
      }
    }
    guard.closeCycle(runId);
    if (archiveNextCursor !== undefined) {
      await this.setArchiveCursor('dreaming-archive', archiveNextCursor);
      await this.recordSupervisorEvent({ atUtc: this.nowFn(), kind: 'archive_cursor_advance', code: 'dreaming-archive', cursor: archiveNextCursor });
    }
    return {
      status: 'completed', cycle, runId, snapshotHash: snapshot.snapshotHash, proposalCount: drafts.length, acceptedCount, rejectedCount,
      ...(archiveNextCursor !== undefined ? { archiveCursor: archiveNextCursor } : {}),
      ...(archiveWindowCount !== undefined ? { archiveWindowCount } : {}),
    };
  }

  private async recordModelLatency(runId: string, startedAtMs: number, archiveMode: boolean): Promise<void> {
    await this.recordSupervisorEvent({
      atUtc: this.nowFn(), kind: 'latency', code: archiveMode ? 'dreaming_archive_model' : 'dreaming_snapshot_model',
      latencyMs: Date.now() - startedAtMs, refIds: [runId],
    });
  }

  private dreamingProposalFromDraft(
    snapshot: DreamingSnapshot,
    runId: string,
    draft: DreamingProposalDraft,
    allowedEvidenceSourceIds?: ReadonlySet<string>,
  ): MemoryProposal | undefined {
    if (!isItemKind(draft.candidateKind)) return undefined;
    const evidenceSpans: EvidenceSpan[] = [];
    for (const draftSpan of draft.evidenceSpans ?? []) {
      if (typeof draftSpan?.sourceId !== 'string' || typeof draftSpan?.quotedText !== 'string' || draftSpan.quotedText.length === 0) return undefined;
      if (allowedEvidenceSourceIds !== undefined && !allowedEvidenceSourceIds.has(draftSpan.sourceId)) return undefined;
      const source = snapshot.sources.find((item) => item.id === draftSpan.sourceId);
      if (source === undefined) return undefined;
      const startOffset = source.rawText.indexOf(draftSpan.quotedText);
      if (startOffset < 0) return undefined;
      evidenceSpans.push({
        sourceId: source.id,
        startOffset,
        endOffset: startOffset + draftSpan.quotedText.length,
        quotedText: draftSpan.quotedText,
      });
    }
    if (evidenceSpans.length === 0) return undefined;
    return {
      runId,
      actorId: 'dreaming-runner',
      actorType: 'dreaming',
      inputSnapshotHash: snapshot.snapshotHash,
      candidateKind: draft.candidateKind,
      subject: draft.subject,
      topicSlot: draft.topicSlot,
      content: draft.content,
      reason: draft.reason,
      evidenceSpans,
      ...(draft.importanceHint !== undefined ? { importanceHint: draft.importanceHint } : {}),
      ...(draft.nominateForConfirm !== undefined ? { nominateForConfirm: draft.nominateForConfirm } : {}),
    };
  }

  /** Persistent throttled scheduler entry: no model => no work, no network, no meta write. */
  async dreamingTick(options: { intervalMinutes?: number; force?: boolean; cycle?: DreamingCycle; maxItems?: number; runId?: string } = {}): Promise<DreamingTickResult> {
    const cycle = options.cycle ?? 'small';
    const model = this.dreamingModel();
    if (model === undefined) return { status: 'skipped_model_unavailable', cycle };
    if (!(await this.isLeakCheckerHealthy())) return { status: 'skipped_model_unhealthy', cycle };
    const now = this.nowFn();
    const last = this.store.read().meta['dreaming:lastAttemptAtUtc'];
    const intervalMs = Math.max(0, options.intervalMinutes ?? 360) * 60_000;
    if (!options.force && last !== undefined && Date.parse(now) - Date.parse(last) < intervalMs) {
      return { status: 'not_due', cycle };
    }
    let result: DreamingTickResult;
    try {
      result = await this.runDreamingCycle({
        cycle,
        ...(options.maxItems !== undefined ? { maxItems: options.maxItems } : {}),
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
      });
    } catch (error) {
      result = { status: 'error', cycle, reason: error instanceof Error ? error.message : String(error) };
    }
    if (result.status !== 'skipped_model_unavailable' && result.status !== 'skipped_model_unhealthy') {
      await this.store.transact((draft) => {
        draft.meta['dreaming:lastAttemptAtUtc'] = now;
        draft.meta['dreaming:lastOutcome'] = result.status;
        if (result.runId !== undefined) draft.meta['dreaming:lastRunId'] = result.runId;
      });
    }
    return result;
  }

  async recordSource(input: RecordSourceInput): Promise<MemorySource> {
    if (input.rawText.length === 0) throw new Error('Source rawText must be non-empty.');
    return this.store.transact((draft) => {
      if (!draft.tombstoneReplayCompleted) {
        throw new Error('Tombstone replay has not completed; the store is read-only.');
      }
      const id = input.id ?? nextStateId(draft, 'src');
      if (draft.sources[id] !== undefined) throw new Error(`Source id already exists (immutable): ${id}`);
      const recordedAtUtc = input.recordedAtUtc ?? this.nowFn();
      const source = materializeMemorySource(input, id, recordedAtUtc);
      draft.sources[id] = source;
      draft.sourceStates[id] = 'active';
      return source;
    });
  }

  /** Persistent cursor for a named incremental reader (e.g. dreaming-archive). */
  getArchiveCursor(name: string): string | undefined {
    return this.store.read().archiveCursors[name];
  }

  async setArchiveCursor(name: string, cursor: string): Promise<void> {
    if (name.trim().length === 0 || !/^\d+$/.test(cursor)) throw new Error('Archive cursor name and non-negative integer cursor are required.');
    await this.store.transact((draft) => { draft.archiveCursors[name] = cursor; });
  }

  async captureSnapshot(input: CaptureSnapshotInput): Promise<DreamingSnapshot> {
    return this.store.transact((draft) => {
      if (!draft.tombstoneReplayCompleted) throw new Error('Tombstone replay is not complete; snapshot is unavailable.');
      if (draft.snapshots[input.runId] !== undefined) {
        throw new Error(`Snapshot already exists for runId ${input.runId}`);
      }
      const snapshot = buildDreamingSnapshot(draft, {
        runId: input.runId,
        cycle: input.cycle,
        nowUtc: this.nowFn(),
        salt: draft.salt,
        suppressions: draft.suppressions,
        ...(input.maxItems !== undefined ? { maxItems: input.maxItems } : {}),
      });
      draft.snapshots[input.runId] = toStoredSnapshot(snapshot);
      return snapshot;
    });
  }

  async commitProposal(rawProposal: unknown): Promise<CommitReceipt> {
    return this.store.transact(async (draft) => {
      if (!draft.tombstoneReplayCompleted) throw new Error('Tombstone replay is not complete; writes are blocked.');
      const now = this.nowFn();
      const policy = admissionConfigFromPolicy(this.policy);
      const deps: CommitDependencies = {
        policy,
        nowUtc: () => now,
        idFactory: (prefix) => nextStateId(draft, prefix),
        lookupReceipt: async (digest) => draft.receiptsByDigest[digest],
        getCurrentSnapshotHash: async (runId) => {
          const stored = draft.snapshots[runId];
          if (!stored) return `__missing_snapshot__:${runId}`;
          if (!snapshotStillValid(draft, stored)) return `__stale_snapshot__:${runId}`;
          return stored.snapshotHash;
        },
        getEvidenceContext: async (runId): Promise<EvidenceGuardContext> => {
          const stored = draft.snapshots[runId];
          const suppressed = new Set<string>();
          for (const [id, state] of Object.entries(draft.sourceStates)) if (state !== 'active') suppressed.add(id);
          const sourcesById = new Map<string, MemorySource>(Object.entries(draft.sources));
          return {
            sourcesById,
            suppressedOrPurgedSourceIds: suppressed,
            getTargetItemKind: (itemId: string) => draft.items[itemId]?.kind,
            getItemExists: (itemId: string) => draft.items[itemId] !== undefined && draft.items[itemId].migrationRunId === undefined,
            snapshotSourceIds: new Set(stored?.sourceIds ?? []),
            snapshotItemIds: new Set(stored?.itemIds ?? []),
            getItemForLifecycle: (itemId: string) => {
              const item = draft.items[itemId];
              if (item === undefined || item.migrationRunId !== undefined) return undefined;
              return {
                status: item.status, subject: item.subject, topicSlot: item.topicSlot,
                ...(item.revision !== undefined ? { revision: item.revision } : {}),
                ...(item.supersededBy !== undefined ? { supersededBy: item.supersededBy } : {}),
              };
            },
          };
        },
        checkTombstone: async (subject, topicSlot, content, ctx): Promise<TombstoneCheckResult> => {
          const plain = checkTombstones(
            { subject, topicSlot, content },
            draft.tombstones,
            draft.suppressions,
            { salt: draft.salt, nowUtc: now },
          );
          if (!plain.blocked || !ctx) return plain;
          if (this.isFreshExplicitRestatement(draft, ctx.proposal.actorType, ctx.sources, plain)) {
            return checkTombstones(
              { subject, topicSlot, content, freshExplicitUserRestatement: true },
              draft.tombstones,
              draft.suppressions,
              { salt: draft.salt, nowUtc: now },
            );
          }
          return plain;
        },
        appendRejectionLog: async (entry) => {
          draft.rejections.push(entry);
        },
        appendAlertLog: async (alert) => {
          draft.schemaAlerts.push(alert);
        },
        persistItem: async (params) => this.persistItemInDraft(draft, params, now),
      };

      const receipt = await runCommitPipeline(rawProposal, deps);
      if (receipt.reasonCode !== undefined) {
        const rejectionKind: SupervisorEventKind | undefined = receipt.reasonCode === 'CAS_SNAPSHOT_MISMATCH'
          ? 'cas_block'
          : (receipt.reasonCode === 'TOMBSTONE_HIT' || receipt.reasonCode === 'BLOCKED_RESURRECTION')
            ? 'tombstone_block'
            : (receipt.accepted ? undefined : 'gate_rejection');
        if (rejectionKind !== undefined) {
          draft.supervisorLedger = appendSupervisorLedgerEvent(draft.supervisorLedger, {
            atUtc: now, kind: rejectionKind, code: receipt.reasonCode,
            refIds: [receipt.proposalId, ...(receipt.itemId !== undefined ? [receipt.itemId] : [])],
          });
        }
      }
      if (receipt.accepted && receipt.itemId !== undefined) {
        this.persistProposalRelationships(draft, receipt.itemId, receipt.proposalId, receipt.loggedAtUtc, rawProposal);
      }
      const digest = computeProposalDigest(rawProposal);
      if (draft.receiptsByDigest[digest] === undefined) draft.receiptsByDigest[digest] = receipt;
      return receipt;
    });
  }

  /** Persisted only inside the same commit transaction; never from an adapter or model. */
  private persistProposalRelationships(
    draft: CoreState,
    itemId: string,
    proposalId: string,
    createdAtUtc: string,
    rawProposal: unknown,
  ): void {
    const parsed = validateProposalSchema(rawProposal);
    if (!parsed.ok || parsed.proposal === undefined) return;
    const proposed = [...(parsed.proposal.proposedRelations ?? [])];
    if ((parsed.proposal.operation === 'update' || parsed.proposal.operation === 'supersede')
      && parsed.proposal.targetItemId !== undefined) {
      proposed.push({
        targetItemId: parsed.proposal.targetItemId,
        relationType: parsed.proposal.operation === 'update' ? 'updates' : 'supersedes',
      });
    }
    for (const rel of proposed) {
      const exists = Object.values(draft.relationships).some(
        (stored) => stored.fromItemId === itemId && stored.toItemId === rel.targetItemId && stored.type === rel.relationType,
      );
      if (exists) continue;
      const id = nextStateId(draft, 'rel');
      const relationship: MemoryRelationship = {
        id,
        fromItemId: itemId,
        toItemId: rel.targetItemId,
        type: rel.relationType,
        createdAtUtc,
        sourceIds: [...new Set(parsed.proposal.evidenceSpans.map((span) => span.sourceId))],
        evidenceSpans: parsed.proposal.evidenceSpans.map((span) => ({ ...span })),
        createdBy: 'proposal',
        proposalId,
      };
      draft.relationships[id] = relationship;
    }
  }

  private isFreshExplicitRestatement(
    state: CoreState,
    actorType: string,
    sources: readonly MemorySource[],
    result: TombstoneCheckResult,
  ): boolean {
    if (actorType === 'dreaming') return false;
    if (sources.length === 0) return false;
    if (sources.some((s) => s.provenance !== 'live' || isAssistantSpeakerName(s.speaker))) return false;
    const ids = new Set(result.matchedTombstoneIds ?? []);
    const created: string[] = [];
    for (const tombstone of state.tombstones) {
      if (ids.has(tombstone.tombstoneId)) created.push(tombstone.createdAtUtc);
    }
    for (const suppression of state.suppressions) {
      if (ids.has(suppression.suppressionId)) created.push(suppression.createdAtUtc);
    }
    if (created.length === 0) return false;
    const latest = created.sort().at(-1) as string;
    return sources.every((s) => s.recordedAtUtc > latest);
  }

  private persistItemInDraft(
    draft: CoreState,
    params: PersistItemParams,
    now: string,
  ): { itemId?: string; queueId?: string } {
    if (!params.proposal) throw new Error('MemoryCore persistItem requires the validated proposal.');
    const proposal = params.proposal;
    const previous = proposal.operation !== undefined && proposal.operation !== 'create'
      && proposal.targetItemId !== undefined ? draft.items[proposal.targetItemId] : undefined;
    const itemId = nextStateId(draft, 'item');
    const sources = params.sourceIds
      .map((id) => draft.sources[id])
      .filter((s): s is MemorySource => s !== undefined);

    const highImpactDomain =
      params.highImpactDomain ?? detectHighImpactDomains(proposal.content)[0];
    const { validFromUtc, validToUtc, timeQuality: itemTimeQuality } = resolveDualTime(proposal, sources);
    draft.eventSeq += 1;
    const createdSeq = draft.eventSeq;
    const item: MemoryItem = {
      id: itemId,
      namespace: 'user_memory',
      kind: proposal.candidateKind,
      status: params.status as ItemStatus,
      subject: proposal.subject,
      topicSlot: proposal.topicSlot,
      content: proposal.content,
      disclosure: defaultItemDisclosure(proposal, highImpactDomain),
      ...(highImpactDomain !== undefined ? { highImpactDomain } : {}),
      evidenceSpans: proposal.evidenceSpans.map((span) => ({ ...span })),
      supportingSourceIds: [...new Set(params.sourceIds)],
      distinctDayCount: countDistinctUtcDays(sources),
      corePinned: false,
      ...(params.expiresAtUtc !== undefined ? { expiresAtUtc: params.expiresAtUtc } : {}),
      createdAtUtc: now,
      updatedAtUtc: now,
      validFromUtc,
      validToUtc,
      timeQuality: itemTimeQuality,
      recordedAtUtc: now,
      revisedAtUtc: now,
      ...(proposal.importanceHint !== undefined ? { importanceHint: proposal.importanceHint } : {}),
      createdSeq,
      lastAccessSeq: createdSeq,
      accessCount: 0,
      workingTier: 0,
      revision: previous === undefined ? 1 : (previous.revision ?? 1) + 1,
      ...(previous !== undefined ? { supersedes: previous.id } : {}),
    };
    draft.items[itemId] = item;
    if (previous !== undefined) {
      draft.items[previous.id] = {
        ...previous,
        status: 'superseded',
        supersededBy: itemId,
        supersededAtUtc: now,
        revisedAtUtc: now,
        updatedAtUtc: now,
      };
    }

    if (params.routeToConfirmQueue) {
      const queueId = nextStateId(draft, 'queue');
      const kind =
        params.routeKind ?? (highImpactDomain !== undefined ? 'high_impact_confirmation' : 'confirmation');
      const entry = createConfirmationEntry({
        id: queueId,
        kind,
        proposal,
        proposalId: params.proposalId,
        proposalDigest: params.proposalDigest ?? computeProposalDigest(proposal),
        itemId,
        nowUtc: now,
        ttlHours: this.policy.confirmation.ttlHours,
        ...(params.reasonCode !== undefined ? { reasonCode: params.reasonCode } : {}),
        ...(params.reasonSummary !== undefined ? { reasonSummary: params.reasonSummary } : {}),
        ...(highImpactDomain !== undefined ? { highImpactDomain } : {}),
        ...(params.ownerPrompt !== undefined ? { ownerPrompt: params.ownerPrompt } : {}),
      });
      draft.confirmationQueue.push(entry);
      return { itemId, queueId };
    }

    return { itemId };
  }

  getRejectionLog(): readonly RejectionLogEntry[] {
    return this.store.read().rejections;
  }

  /**
   * Deterministic lexical retrieval over eligible Active Memory items. Legacy
   * History's clue graph is intentionally excluded from this default path.
   */
  search(query: string, limit = 10): MemorySearchHit[] {
    const state = this.store.read();
    const tuning = this.retrievalConfig.retrieval;
    return searchMemoryItems(Object.values(state.items), query, {
      nowUtc: this.nowFn(),
      limit,
      suppressions: state.suppressions,
      salt: state.salt,
      minScoreThreshold: tuning.min_score_threshold,
      halfLifeDays: tuning.half_life_days,
      halfLifeAccessBoost: tuning.half_life_access_boost,
      maxHalfLifeFactor: tuning.max_half_life_factor,
    });
  }

  /**
   * Recall-oriented search used by owner queries, Dreaming, and evaluation.
   * It may include contested records; callers must use searchForInjection for dialogue context.
   */
  searchForInjection(query: string, limit = 5): MemorySearchHit[] {
    const n = Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 5;
    return this.search(query, Math.max(20, n * 4))
      .filter((hit) => hit.item.status !== 'contested')
      .slice(0, n);
  }

  /** No-query activation / zero-hit fallback candidates using the same safety eligibility as search. */
  searchForActivation(limit = 5): MemorySearchHit[] {
    const state = this.store.read();
    const tuning = this.retrievalConfig.retrieval;
    const n = Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 5;
    return activationMemoryItems(Object.values(state.items), {
      nowUtc: this.nowFn(),
      limit: n,
      suppressions: state.suppressions,
      salt: state.salt,
      halfLifeDays: tuning.half_life_days,
      halfLifeAccessBoost: tuning.half_life_access_boost,
      maxHalfLifeFactor: tuning.max_half_life_factor,
    }).filter((hit) => hit.item.status !== 'contested');
  }

  /** Read the retained revision lineage (oldest→newest) for an item, including superseded views. */
  getRevisionHistory(itemId: string): readonly MemoryItem[] {
    const items = this.store.read().items;
    const start = items[itemId];
    if (start === undefined) return [];
    let oldest: MemoryItem = start;
    const seen = new Set<string>();
    while (oldest.supersedes !== undefined) {
      if (seen.has(oldest.id)) break;
      seen.add(oldest.id);
      const previous = items[oldest.supersedes];
      if (previous === undefined) break;
      oldest = previous;
    }
    const history: MemoryItem[] = [];
    const walked = new Set<string>();
    let current: MemoryItem | undefined = oldest;
    while (current !== undefined && !walked.has(current.id)) {
      walked.add(current.id);
      history.push(current);
      current = current.supersededBy === undefined ? undefined : items[current.supersededBy];
    }
    return history;
  }

  /** Read persistent relationships; optional filter to one item's incident edges. */
  listRelationships(itemId?: string): readonly MemoryRelationship[] {
    const all = Object.values(this.store.read().relationships);
    return itemId === undefined
      ? all
      : all.filter((rel) => rel.fromItemId === itemId || rel.toItemId === itemId);
  }

  /** Bounded relationship-assisted retrieval starting from one item. */
  traverseRelationships(
    itemId: string,
    options: { maxHops?: number; limit?: number; types?: readonly RelationshipType[] } = {},
  ): readonly RelationshipTraversalNode[] {
    return traverseRelationships(Object.values(this.store.read().relationships), itemId, options);
  }

  /**
   * Apply the legacy per-turn injection budget/cooldown after egress allowed
   * the items, then persist the surfaced timestamps. Only selected items are
   * recorded; dry-run-style explicit search previews never call this.
   */
  async applyInjectionBudget(
    result: EgressPipelineResult,
    options: Partial<InjectionBudgetOptions> = {},
    recordInjection = true,
    speakerLabels: Readonly<Record<string, string>> = {},
  ): Promise<{ result: EgressPipelineResult; selectedIds: string[]; stats: InjectionBudgetStats }> {
    const now = this.nowFn();
    const state = this.store.read();
    const defaults = this.retrievalConfig.injection;
    const outcome = budgetInjectionResult(result, state.injectionRecency ?? {}, now, {
      slots: options.slots ?? defaults.slots,
      maxChars: options.maxChars ?? defaults.max_chars,
      cooldownMinutes: options.cooldownMinutes ?? defaults.cooldown_minutes,
      maxItemChars: options.maxItemChars ?? defaults.max_item_chars,
    }, speakerLabels);
    if (recordInjection && outcome.selectedIds.length > 0) {
      await this.store.transact((draft) => {
        const rec = { ...(draft.injectionRecency ?? {}) };
        for (const id of outcome.selectedIds) rec[id] = now;
        draft.injectionRecency = rec;
      });
    }
    return outcome;
  }

  getCommitLog(limit = 20): {
    receipts: CommitReceipt[];
    rejections: RejectionLogEntry[];
  } {
    const state = this.store.read();
    const n = Math.max(1, Math.min(200, Math.trunc(limit)));
    const receipts = Object.values(state.receiptsByDigest)
      .sort((a, b) => b.loggedAtUtc.localeCompare(a.loggedAtUtc))
      .slice(0, n);
    const rejections = [...state.rejections]
      .sort((a, b) => b.timestampUtc.localeCompare(a.timestampUtc))
      .slice(0, n);
    return { receipts, rejections };
  }

  getAccessSummary(limit = 10): {
    itemId: string;
    accessCount: number;
    lastAccessSeq?: number;
    lastAccessedAtUtc?: string;
    contentPreview: string;
  }[] {
    const state = this.store.read();
    const n = Math.max(1, Math.min(100, Math.trunc(limit)));
    return Object.values(state.items)
      .filter((item) => (item.accessCount ?? 0) > 0)
      .sort((a, b) => (b.accessCount ?? 0) - (a.accessCount ?? 0) || b.createdAtUtc.localeCompare(a.createdAtUtc))
      .slice(0, n)
      .map((item) => ({
        itemId: item.id,
        accessCount: item.accessCount ?? 0,
        ...(item.lastAccessSeq !== undefined ? { lastAccessSeq: item.lastAccessSeq } : {}),
        ...(item.lastAccessedAtUtc !== undefined ? { lastAccessedAtUtc: item.lastAccessedAtUtc } : {}),
        contentPreview: item.content.slice(0, 80),
      }));
  }

  /** Read-only structural checks for /记忆 自检; never mutates. */
  selfCheck(): {
    ok: boolean;
    counts: Record<string, number>;
    orphanSourceRefs: number;
    invalidEvidenceSpans: number;
    orphanAccessLogEntries: number;
    auditUnaccounted: number;
    tombstoneReplayCompleted: boolean;
    eventSeqAtLeastMaxCreatedSeq: boolean;
  } {
    const state = this.store.read();
    const items = Object.values(state.items);
    let orphanSourceRefs = 0;
    let invalidEvidenceSpans = 0;
    for (const item of items) {
      for (const sourceId of item.supportingSourceIds) if (state.sources[sourceId] === undefined) orphanSourceRefs += 1;
      for (const span of item.evidenceSpans) {
        const source = state.sources[span.sourceId];
        if (source === undefined) {
          orphanSourceRefs += 1;
          continue;
        }
        if (span.startOffset < 0 || span.endOffset > source.rawText.length || source.rawText.slice(span.startOffset, span.endOffset) !== span.quotedText) invalidEvidenceSpans += 1;
      }
    }
    const liveItemIds = new Set(items.map((i) => i.id));
    const orphanAccessLogEntries = state.accessLog.filter((e) => !liveItemIds.has(e.itemId)).length;
    const auditUnaccounted = Object.values(state.migrationReports).reduce((sum, r) => sum + r.unaccountedCount, 0);
    const maxCreatedSeq = items.reduce((max, i) => Math.max(max, i.createdSeq ?? 0), 0);
    const eventSeqAtLeastMaxCreatedSeq = state.eventSeq >= maxCreatedSeq;
    const statusCounts: Record<string, number> = {};
    for (const item of items) statusCounts[item.status] = (statusCounts[item.status] ?? 0) + 1;
    const counts: Record<string, number> = {
      items: items.length,
      sources: Object.keys(state.sources).length,
      tombstones: state.tombstones.length,
      suppressions: state.suppressions.length,
      personas: state.personaEntries.length,
      pendingConfirmations: state.confirmationQueue.filter((e) => e.status === 'pending').length,
      migrationReports: Object.keys(state.migrationReports).length,
      legacySummaryViews: Object.keys(state.legacySummaryViews).length,
      legacyClues: state.legacyClueGraph?.clues.length ?? 0,
      schemaAlerts: state.schemaAlerts.length,
      ...Object.fromEntries(Object.entries(statusCounts).map(([k, v]) => [`status_${k}`, v])),
    };
    return {
      ok: state.tombstoneReplayCompleted && orphanSourceRefs === 0 && invalidEvidenceSpans === 0 && orphanAccessLogEntries === 0 && auditUnaccounted === 0 && eventSeqAtLeastMaxCreatedSeq,
      counts,
      orphanSourceRefs,
      invalidEvidenceSpans,
      orphanAccessLogEntries,
      auditUnaccounted,
      tombstoneReplayCompleted: state.tombstoneReplayCompleted,
      eventSeqAtLeastMaxCreatedSeq,
    };
  }

  /** Install a legacy clue/link graph after item mapping. Idempotent replace, not an append. */
  async setLegacyClueGraph(graph: import('./clue-graph.js').LegacyClueGraph): Promise<{
    clues: number;
    memoryClues: number;
    links: number;
  }> {
    return this.store.transact((draft) => {
      const clueIds = new Set<string>();
      for (const clue of graph.clues) {
        if (!clue.id || !clue.content) continue;
        clueIds.add(clue.id);
      }
      const memberships = graph.memoryClues
        .filter((m) => clueIds.has(m.clueId) && draft.items[m.itemId] !== undefined)
        .map((m) => ({ clueId: m.clueId, itemId: m.itemId, weight: Number.isFinite(m.weight) ? m.weight : 1 }));
      const links = graph.links
        .filter((l) => draft.items[l.fromItemId] !== undefined && draft.items[l.toItemId] !== undefined)
        .map((l) => ({
          fromItemId: l.fromItemId,
          toItemId: l.toItemId,
          concept: l.concept,
          strength: Number.isFinite(l.strength) ? Math.max(0, l.strength) : 0,
        }));
      draft.legacyClueGraph = {
        clues: graph.clues.filter((c) => clueIds.has(c.id)),
        memoryClues: memberships,
        links,
      };
      return { clues: draft.legacyClueGraph.clues.length, memoryClues: memberships.length, links: links.length };
    });
  }

  getSchemaAlerts(): readonly CommitAlert[] {
    return this.store.read().schemaAlerts;
  }

  listConfirmationQueue(): readonly ConfirmationQueueEntry[] {
    return this.store.read().confirmationQueue;
  }

  getConfirmationView(queueId: string): ConfirmationView | undefined {
    const entry = this.store.read().confirmationQueue.find((e) => e.id === queueId);
    return entry ? toConfirmationView(entry) : undefined;
  }

  private approvalResult(
    entry: ConfirmationQueueEntry,
    ok: boolean,
    reasonCode?: ReasonCode,
    reasonSummary?: string,
    confirmedSourceId?: string,
  ): ConfirmationApprovalResult {
    return {
      ok,
      queueId: entry.id,
      ...(entry.itemId !== undefined ? { itemId: entry.itemId } : {}),
      ...(reasonCode !== undefined ? { reasonCode } : {}),
      ...(reasonSummary !== undefined ? { reasonSummary } : {}),
      ...(confirmedSourceId !== undefined ? { confirmedSourceId } : {}),
    };
  }

  private approveEntryInDraft(
    draft: CoreState,
    entry: ConfirmationQueueEntry,
    actor: ConfirmationActor,
  ): ConfirmationApprovalResult {
    if (!actor.isOwner || !actor.authenticated) {
      return this.approvalResult(entry, false, 'OWNER_CHANNEL_REQUIRED', 'Only an authenticated owner channel may confirm [C] entries.');
    }
    if (entry.status !== 'pending') {
      return this.approvalResult(entry, false, undefined, `Entry is already ${entry.status}.`);
    }
    const now = this.nowFn();
    if (entry.expiresAtUtc <= now) {
      entry.status = 'expired';
      this.archivePendingItem(draft, entry, now);
      return this.approvalResult(entry, false, 'CONFIRMATION_EXPIRED', 'Confirmation expired; default-deny applied.');
    }
    const day = quotaDayKey(now);
    const usage = draft.quotaUsage[day] ?? { total: 0, highImpact: 0 };
    const quota = evaluateConfirmationQuota(usage, entry, this.policy.confirmation);
    if (!quota.ok) {
      return this.approvalResult(entry, false, quota.reasonCode, quota.reasonSummary);
    }

    if (entry.kind === 'false_positive_review') {
      entry.status = 'approved';
      entry.decidedAtUtc = now;
      draft.quotaUsage[day] = { total: usage.total + 1, highImpact: usage.highImpact };
      return this.approvalResult(entry, true, undefined, 'Owner reviewed the repeated leak block.');
    }
    if (entry.itemId !== undefined) {
      const target = draft.items[entry.itemId];
      if (target === undefined || target.status !== 'pending_confirm') {
        entry.status = 'rejected';
        entry.decidedAtUtc = now;
        return this.approvalResult(entry, false, undefined, 'Target item is no longer pending confirmation; it may have been forgotten or archived.');
      }
    }

    const firstSpan = entry.evidenceSpans[0];
    const original = firstSpan ? draft.sources[firstSpan.sourceId] : undefined;
    const confirmedSourceId = nextStateId(draft, 'src');
    const confirmedSource: MemorySource = {
      id: confirmedSourceId,
      sessionId: original?.sessionId ?? 'confirmation-queue',
      speaker: original?.speaker ?? entry.subject ?? 'owner',
      audience: original?.audience ?? ['owner'],
      rawText: entry.diff.after,
      frame: 'literal',
      isRoleplaySegment: false,
      validTimeUtc: now,
      timeQuality: 'exact',
      recordedAtUtc: now,
      provenance: 'user_confirmation',
      ...(firstSpan !== undefined ? { confirmedFromSourceId: firstSpan.sourceId } : {}),
      annotationNote: 'Owner confirmed this statement through the [C] confirmation queue.',
    };
    draft.sources[confirmedSourceId] = confirmedSource;
    draft.sourceStates[confirmedSourceId] = 'active';

    if (entry.itemId !== undefined) {
      const item = draft.items[entry.itemId];
      if (item !== undefined) {
        const fullSpan: EvidenceSpan = {
          sourceId: confirmedSourceId,
          startOffset: 0,
          endOffset: confirmedSource.rawText.length,
          quotedText: confirmedSource.rawText,
        };
        const supportingSourceIds = [...new Set([...item.supportingSourceIds, confirmedSourceId])];
        const supportingSources = supportingSourceIds
          .map((id) => draft.sources[id])
          .filter((s): s is MemorySource => s !== undefined);
        draft.items[item.id] = {
          ...item,
          status: 'active',
          evidenceSpans: [...item.evidenceSpans, fullSpan],
          supportingSourceIds,
          distinctDayCount: countDistinctUtcDays(supportingSources),
          updatedAtUtc: now,
        };
      }
    }

    entry.status = 'approved';
    entry.decidedAtUtc = now;
    entry.confirmedSourceId = confirmedSourceId;
    draft.quotaUsage[day] = {
      total: usage.total + 1,
      highImpact: usage.highImpact + (isHighImpactEntry(entry) ? 1 : 0),
    };
    return this.approvalResult(entry, true, undefined, undefined, confirmedSourceId);
  }

  private archivePendingItem(draft: CoreState, entry: ConfirmationQueueEntry, now: string): void {
    if (entry.itemId === undefined) return;
    const item = draft.items[entry.itemId];
    if (item !== undefined && item.status === 'pending_confirm') {
      draft.items[item.id] = { ...item, status: 'archived', updatedAtUtc: now };
    }
  }

  async approveConfirmation(queueId: string, actor: ConfirmationActor): Promise<ConfirmationApprovalResult> {
    return this.store.transact((draft) => {
      const entry = draft.confirmationQueue.find((e) => e.id === queueId);
      if (!entry) return { ok: false, queueId, reasonSummary: 'Confirmation entry not found.' };
      return this.approveEntryInDraft(draft, entry, actor);
    });
  }

  async rejectConfirmation(
    queueId: string,
    actor: ConfirmationActor,
    note?: string,
  ): Promise<ConfirmationApprovalResult> {
    return this.store.transact((draft) => {
      const entry = draft.confirmationQueue.find((e) => e.id === queueId);
      if (!entry) return { ok: false, queueId, reasonSummary: 'Confirmation entry not found.' };
      if (!actor.isOwner || !actor.authenticated) {
        return this.approvalResult(entry, false, 'OWNER_CHANNEL_REQUIRED', 'Only the authenticated owner may reject entries.');
      }
      if (entry.status !== 'pending') {
        return this.approvalResult(entry, false, undefined, `Entry is already ${entry.status}.`);
      }
      const now = this.nowFn();
      entry.status = 'rejected';
      entry.decidedAtUtc = now;
      if (note !== undefined) entry.decisionNote = note;
      this.archivePendingItem(draft, entry, now);
      return this.approvalResult(entry, true, undefined, 'Rejected by owner.');
    });
  }

  /** Bulk confirmation is rejected entirely if any selected entry is high-impact. */
  async approveConfirmations(
    queueIds: readonly string[],
    actor: ConfirmationActor,
  ): Promise<ConfirmationApprovalResult[]> {
    return this.store.transact((draft) => {
      const entries: ConfirmationQueueEntry[] = [];
      for (const id of queueIds) {
        const entry = draft.confirmationQueue.find((e) => e.id === id);
        if (!entry) throw new Error(`Confirmation entry not found: ${id}`);
        entries.push(entry);
      }
      assertBulkApprovalAllowed(entries);
      return entries.map((entry) => this.approveEntryInDraft(draft, entry, actor));
    });
  }

  async expirePendingConfirmations(nowUtc?: string): Promise<string[]> {
    return this.store.transact((draft) => {
      const now = nowUtc ?? this.nowFn();
      const expiredIds = expireOverdueEntries(draft.confirmationQueue, now);
      for (const id of expiredIds) {
        const entry = draft.confirmationQueue.find((e) => e.id === id);
        if (entry) this.archivePendingItem(draft, entry, now);
      }
      return expiredIds;
    });
  }

  /** Owner-controlled disclosure switch. Default enabled; never toggled by an LLM tool. */
  isRemoteD1DisclosureEnabled(): boolean {
    return this.store.read().meta['modelTrust:remoteD1Enabled'] !== '0';
  }

  async setRemoteD1DisclosureEnabled(enabled: boolean): Promise<boolean> {
    await this.store.transact((draft) => { draft.meta['modelTrust:remoteD1Enabled'] = enabled ? '1' : '0'; });
    return enabled;
  }

  /** Explicit opt-in for remote raw-archive extraction. Default disabled; independent from D1. */
  isRemoteArchiveExtractionEnabled(): boolean {
    return this.store.read().meta['modelTrust:remoteArchiveExtractionEnabled'] === '1';
  }

  async setRemoteArchiveExtractionEnabled(enabled: boolean): Promise<boolean> {
    await this.store.transact((draft) => { draft.meta['modelTrust:remoteArchiveExtractionEnabled'] = enabled ? '1' : '0'; });
    return enabled;
  }

  getModelAccessSettings(): { readonly remoteD1Enabled: boolean; readonly remoteArchiveExtractionEnabled: boolean } {
    return {
      remoteD1Enabled: this.isRemoteD1DisclosureEnabled(),
      remoteArchiveExtractionEnabled: this.isRemoteArchiveExtractionEnabled(),
    };
  }


  /** Owner-authored, time-bound follow-up state. Only these explicit plans are eligible. */
  isFollowUpEnabled(): boolean {
    return this.store.read().followUpState.enabled !== false;
  }

  async setFollowUpEnabled(enabled: boolean): Promise<boolean> {
    await this.store.transact((draft) => {
      draft.followUpState = { ...draft.followUpState, enabled };
    });
    return enabled;
  }

  listFollowUpPlans(sessionId?: string): readonly FollowUpPlan[] {
    return Object.values(this.store.read().followUpPlans)
      .filter((plan) => sessionId === undefined || plan.sessionId === sessionId)
      .sort((a, b) => Date.parse(a.createdAtUtc) - Date.parse(b.createdAtUtc) || a.id.localeCompare(b.id));
  }

  getFollowUpSettings(): { enabled: boolean; cooldownMinutes: number; maxPerUtcDay: number; pendingCount: number } {
    return {
      enabled: this.isFollowUpEnabled(),
      cooldownMinutes: FOLLOW_UP_COOLDOWN_MINUTES,
      maxPerUtcDay: FOLLOW_UP_MAX_PER_UTC_DAY,
      pendingCount: Object.values(this.store.read().followUpPlans).filter((plan) => plan.status === 'pending').length,
    };
  }

  async createFollowUpPlan(input: {
    readonly sessionId: string;
    readonly content: string;
    readonly dueAtUtc: string;
    readonly expiresAtUtc: string;
  }): Promise<{ readonly ok: true; readonly plan: FollowUpPlan } | { readonly ok: false; readonly reason: string }> {
    const sessionId = input.sessionId.trim();
    const content = input.content.trim();
    const now = this.nowFn();
    const nowMs = Date.parse(now);
    const dueMs = Date.parse(input.dueAtUtc);
    const expiresMs = Date.parse(input.expiresAtUtc);
    if (!sessionId) return { ok: false, reason: 'session_required' };
    if (content.length === 0 || content.length > FOLLOW_UP_MAX_CONTENT_CHARS) return { ok: false, reason: 'content_invalid' };
    if (!Number.isFinite(nowMs) || !Number.isFinite(dueMs) || !Number.isFinite(expiresMs)) return { ok: false, reason: 'time_invalid' };
    if (expiresMs <= nowMs) return { ok: false, reason: 'already_expired' };
    if (expiresMs <= dueMs) return { ok: false, reason: 'invalid_range' };
    return this.store.transact((draft) => {
      const pending = Object.values(draft.followUpPlans).filter((plan) => plan.sessionId === sessionId && plan.status === 'pending').length;
      if (pending >= FOLLOW_UP_MAX_PENDING_PER_SESSION) return { ok: false as const, reason: 'pending_cap_reached' };
      const id = nextStateId(draft, 'fu');
      const plan: FollowUpPlan = {
        id, sessionId, content,
        dueAtUtc: new Date(dueMs).toISOString(),
        expiresAtUtc: new Date(expiresMs).toISOString(),
        createdAtUtc: now,
        status: 'pending',
      };
      draft.followUpPlans[id] = plan;
      return { ok: true as const, plan };
    });
  }

  async cancelFollowUpPlan(itemId: string, sessionId?: string): Promise<{ ok: boolean; reason?: string }> {
    const now = this.nowFn();
    return this.store.transact((draft) => {
      const plan = draft.followUpPlans[itemId];
      if (plan === undefined || (sessionId !== undefined && plan.sessionId !== sessionId)) return { ok: false, reason: 'not_found' };
      if (plan.status !== 'pending') return { ok: false, reason: 'not_pending' };
      draft.followUpPlans[itemId] = { ...plan, status: 'cancelled', cancelledAtUtc: now };
      return { ok: true };
    });
  }

  /**
   * Deterministically claim at most one due follow-up for this owner session.
   * Expiry/cooldown/rate limit/disable are enforced here, not by the host.
   */
  async claimDueFollowUps(sessionId: string): Promise<FollowUpClaimResult> {
    const now = this.nowFn();
    const nowMs = Date.parse(now);
    const state = this.store.read();
    const pending = Object.values(state.followUpPlans)
      .filter((plan) => plan.sessionId === sessionId && plan.status === 'pending');
    const expired = pending.filter((plan) => Date.parse(plan.expiresAtUtc) <= nowMs);
    const due = pending
      .filter((plan) => Date.parse(plan.expiresAtUtc) > nowMs && Date.parse(plan.dueAtUtc) <= nowMs)
      .sort((a, b) => Date.parse(a.dueAtUtc) - Date.parse(b.dueAtUtc) || a.id.localeCompare(b.id));
    const future = pending.filter((plan) => Date.parse(plan.expiresAtUtc) > nowMs && Date.parse(plan.dueAtUtc) > nowMs)
      .sort((a, b) => Date.parse(a.dueAtUtc) - Date.parse(b.dueAtUtc) || a.id.localeCompare(b.id));
    const pendingAfterExpiry = pending.length - expired.length;
    const nextDue = () => (future[0] === undefined ? {} : { nextDueAtUtc: future[0].dueAtUtc });
    if (!state.followUpState.enabled) {
      return { enabled: false, claimed: [], reason: 'disabled', pendingCount: pendingAfterExpiry, ...nextDue() };
    }
    if (due.length === 0) {
      if (expired.length > 0) {
        await this.store.transact((draft) => {
          for (const plan of expired) {
            if (draft.followUpPlans[plan.id]?.status === 'pending') {
              draft.followUpPlans[plan.id] = { ...plan, status: 'expired', expiredAtUtc: now };
            }
          }
        });
      }
      return { enabled: true, claimed: [], reason: 'no_due_plans', pendingCount: pendingAfterExpiry, ...nextDue() };
    }
    const lastDeliveredMs = state.followUpState.lastDeliveredAtUtc === undefined
      ? null : Date.parse(state.followUpState.lastDeliveredAtUtc);
    if (lastDeliveredMs !== null && Number.isFinite(lastDeliveredMs) && nowMs - lastDeliveredMs < FOLLOW_UP_COOLDOWN_MINUTES * 60_000) {
      return { enabled: true, claimed: [], reason: 'cooldown_active', pendingCount: pendingAfterExpiry, ...nextDue() };
    }
    const utcDay = new Date(nowMs).toISOString().slice(0, 10);
    const deliveredToday = state.followUpState.deliveredByUtcDay[utcDay] ?? 0;
    if (deliveredToday >= FOLLOW_UP_MAX_PER_UTC_DAY) {
      return { enabled: true, claimed: [], reason: 'rate_cap_reached', pendingCount: pendingAfterExpiry, ...nextDue() };
    }
    const chosen = due[0] as FollowUpPlan;
    return this.store.transact((draft) => {
      const live = draft.followUpPlans[chosen.id];
      if (live === undefined || live.status !== 'pending') {
        return { enabled: true, claimed: [], reason: 'no_due_plans', pendingCount: pendingAfterExpiry, ...nextDue() };
      }
      for (const plan of expired) {
        const current = draft.followUpPlans[plan.id];
        if (current?.status === 'pending') draft.followUpPlans[plan.id] = { ...current, status: 'expired', expiredAtUtc: now };
      }
      const delivered: FollowUpPlan = { ...live, status: 'delivered', deliveredAtUtc: now };
      draft.followUpPlans[chosen.id] = delivered;
      draft.followUpState = {
        ...draft.followUpState,
        lastDeliveredAtUtc: now,
        deliveredByUtcDay: { ...draft.followUpState.deliveredByUtcDay, [utcDay]: deliveredToday + 1 },
      };
      return {
        enabled: true, claimed: [delivered], reason: 'claimed', pendingCount: Math.max(0, pendingAfterExpiry - 1),
        ...nextDue(),
      };
    });
  }


  private appendEvolutionAudit(draft: CoreState, requestId: string, code: string, now: string): void {
    draft.supervisorLedger = appendSupervisorLedgerEvent(draft.supervisorLedger, {
      atUtc: now, kind: 'evolution_request', code, refIds: [requestId],
    });
  }

  private async denyEvolutionAccess(requestId: string | undefined, now: string): Promise<void> {
    await this.recordSupervisorEvent({
      atUtc: now, kind: 'evolution_request', code: 'owner_required',
      ...(requestId !== undefined ? { refIds: [requestId] } : {}),
    });
  }

  async submitEvolutionRequest(
    input: {
      readonly requestedBy?: EvolutionRequestOrigin;
      readonly title: string;
      readonly rationaleCode: string;
      readonly scope: unknown;
      readonly expiresAtUtc: string;
      readonly modelObjection?: boolean;
    },
    actor: EvolutionActor,
  ): Promise<EvolutionRequestOutcome> {
    const now = this.nowFn();
    if (!isOwnerEvolutionActor(actor)) {
      await this.denyEvolutionAccess(undefined, now);
      return { ok: false, reasonCode: 'OWNER_CHANNEL_REQUIRED', reasonSummary: 'Only the authenticated owner private-chat actor may submit an EvolutionRequest.' };
    }
    const title = (input.title ?? '').trim();
    if (title.length === 0 || title.length > EVOLUTION_MAX_TITLE_CHARS) {
      return { ok: false, reasonCode: 'EVOLUTION_INPUT_INVALID', reasonSummary: 'title must be 1..200 chars.' };
    }
    if (!isEvolutionMachineCode(input.rationaleCode)) {
      return { ok: false, reasonCode: 'EVOLUTION_INPUT_INVALID', reasonSummary: 'rationaleCode must be a machine code.' };
    }
    const requestedBy = input.requestedBy ?? 'owner';
    if (requestedBy !== 'owner' && requestedBy !== 'model' && requestedBy !== 'supervisor') {
      return { ok: false, reasonCode: 'EVOLUTION_INPUT_INVALID', reasonSummary: 'requestedBy must be owner, model or supervisor.' };
    }
    const normalized = validateEvolutionScope(input.scope);
    if (!normalized.ok || normalized.scope === undefined) {
      return { ok: false, reasonCode: 'EVOLUTION_INPUT_INVALID', reasonSummary: 'Evolution scope is invalid: ' + normalized.reason };
    }
    const normalizedScope = normalized.scope;
    const nowMs = Date.parse(now);
    const expiresMs = Date.parse(input.expiresAtUtc);
    if (!Number.isFinite(nowMs) || !Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      return { ok: false, reasonCode: 'EVOLUTION_INPUT_INVALID', reasonSummary: 'expiresAtUtc must be a future ISO instant.' };
    }
    if (expiresMs - nowMs > EVOLUTION_MAX_EXPIRY_DAYS * 86_400_000) {
      return { ok: false, reasonCode: 'EVOLUTION_INPUT_INVALID', reasonSummary: 'EvolutionRequest expiry is limited to 30 days.' };
    }
    return this.store.transact((draft) => {
      const requestId = nextStateId(draft, 'evo');
      const scope = normalizedScope;
      const digest = evolutionScopeDigest(scope);
      const modelObjection = input.modelObjection === true;
      const request: EvolutionRequest = {
        requestId, createdAtUtc: now, expiresAtUtc: new Date(expiresMs).toISOString(),
        requestedBy, title, rationaleCode: input.rationaleCode, scope, scopeDigest: digest,
        status: modelObjection ? 'declined' : 'proposed',
        ...(modelObjection ? { decidedAtUtc: now, decidedBy: actor.id, decisionCode: 'MODEL_OBJECTION' } : {}),
      };
      draft.evolutionRequests[requestId] = request;
      this.appendEvolutionAudit(draft, requestId, modelObjection ? 'model_objection_submitted' : 'submitted', now);
      return { ok: true, requestId, status: request.status, request };
    });
  }

  async approveEvolutionRequest(requestId: string, actor: EvolutionActor, scopeDigest: string): Promise<EvolutionRequestOutcome> {
    const now = this.nowFn();
    if (!isOwnerEvolutionActor(actor)) {
      await this.denyEvolutionAccess(requestId, now);
      return { ok: false, requestId, reasonCode: 'OWNER_CHANNEL_REQUIRED', reasonSummary: 'Only the authenticated owner private-chat actor may approve an EvolutionRequest.' };
    }
    return this.store.transact((draft) => {
      const current = draft.evolutionRequests[requestId];
      if (current === undefined) return { ok: false, requestId, reasonCode: 'EVOLUTION_REQUEST_NOT_FOUND', reasonSummary: 'EvolutionRequest was not found.' };
      if (current.status === 'expired' || ((current.status === 'proposed' || current.status === 'approved') && Date.parse(current.expiresAtUtc) <= Date.parse(now))) {
        if (current.status !== 'expired') {
          draft.evolutionRequests[requestId] = { ...current, status: 'expired', decidedAtUtc: now, decisionCode: 'TTL_EXPIRED' };
          this.appendEvolutionAudit(draft, requestId, 'expired', now);
        }
        return { ok: false, requestId, status: 'expired', reasonCode: 'EVOLUTION_EXPIRED', reasonSummary: 'EvolutionRequest has expired.' };
      }
      if (current.status !== 'proposed') {
        this.appendEvolutionAudit(draft, requestId, 'invalid_transition', now);
        return { ok: false, requestId, status: current.status, reasonCode: 'EVOLUTION_INVALID_TRANSITION', reasonSummary: 'Only a proposed EvolutionRequest can be approved.' };
      }
      if (scopeDigest !== current.scopeDigest) {
        const rejected: EvolutionRequest = { ...current, status: 'rejected', rejectedAtUtc: now, rejectionCode: 'EVOLUTION_SCOPE_MISMATCH' };
        draft.evolutionRequests[requestId] = rejected;
        this.appendEvolutionAudit(draft, requestId, 'scope_mismatch', now);
        return { ok: false, requestId, status: 'rejected', reasonCode: 'EVOLUTION_SCOPE_MISMATCH', reasonSummary: 'The approval scope does not match the declared request scope.' };
      }
      const approved: EvolutionRequest = { ...current, status: 'approved', decidedAtUtc: now, decidedBy: actor.id, decisionCode: 'OWNER_APPROVED' };
      draft.evolutionRequests[requestId] = approved;
      this.appendEvolutionAudit(draft, requestId, 'approved', now);
      return { ok: true, requestId, status: 'approved', request: approved };
    });
  }

  async executeEvolutionRequest(requestId: string, actor: EvolutionActor, scopeDigest: string): Promise<EvolutionRequestOutcome> {
    const now = this.nowFn();
    if (!isOwnerEvolutionActor(actor)) {
      await this.denyEvolutionAccess(requestId, now);
      return { ok: false, requestId, reasonCode: 'OWNER_CHANNEL_REQUIRED', reasonSummary: 'Only the authenticated owner private-chat actor may execute an EvolutionRequest.' };
    }
    return this.store.transact((draft) => {
      const current = draft.evolutionRequests[requestId];
      if (current === undefined) return { ok: false, requestId, reasonCode: 'EVOLUTION_REQUEST_NOT_FOUND', reasonSummary: 'EvolutionRequest was not found.' };
      if (current.status === 'executed') {
        this.appendEvolutionAudit(draft, requestId, 'already_executed', now);
        return { ok: false, requestId, status: 'executed', reasonCode: 'EVOLUTION_ALREADY_EXECUTED', reasonSummary: 'An executed EvolutionRequest is single-use and cannot run again.' };
      }
      if (current.status === 'expired' || ((current.status === 'proposed' || current.status === 'approved') && Date.parse(current.expiresAtUtc) <= Date.parse(now))) {
        if (current.status !== 'expired') {
          draft.evolutionRequests[requestId] = { ...current, status: 'expired', decidedAtUtc: now, decisionCode: 'TTL_EXPIRED' };
          this.appendEvolutionAudit(draft, requestId, 'expired', now);
        }
        return { ok: false, requestId, status: 'expired', reasonCode: 'EVOLUTION_EXPIRED', reasonSummary: 'EvolutionRequest has expired.' };
      }
      if (current.status !== 'approved') {
        this.appendEvolutionAudit(draft, requestId, 'invalid_transition', now);
        return { ok: false, requestId, status: current.status, reasonCode: 'EVOLUTION_INVALID_TRANSITION', reasonSummary: 'Only an approved EvolutionRequest can be executed.' };
      }
      if (scopeDigest !== current.scopeDigest) {
        const rejected: EvolutionRequest = { ...current, status: 'rejected', rejectedAtUtc: now, rejectionCode: 'EVOLUTION_SCOPE_MISMATCH' };
        draft.evolutionRequests[requestId] = rejected;
        this.appendEvolutionAudit(draft, requestId, 'scope_mismatch', now);
        return { ok: false, requestId, status: 'rejected', reasonCode: 'EVOLUTION_SCOPE_MISMATCH', reasonSummary: 'Execution scope does not match the approved requestId scope.' };
      }
      const executed: EvolutionRequest = {
        ...current, status: 'executed', executedAtUtc: now, executedBy: actor.id,
        executionCount: (current.executionCount ?? 0) + 1,
      };
      draft.evolutionRequests[requestId] = executed;
      this.appendEvolutionAudit(draft, requestId, 'executed', now);
      return { ok: true, requestId, status: 'executed', request: executed };
    });
  }

  async declineEvolutionRequest(requestId: string, actor: EvolutionActor): Promise<EvolutionRequestOutcome> {
    const now = this.nowFn();
    const owner = isOwnerEvolutionActor(actor);
    const model = isModelEvolutionActor(actor);
    if (!owner && !model) {
      await this.denyEvolutionAccess(requestId, now);
      return { ok: false, requestId, reasonCode: 'OWNER_CHANNEL_REQUIRED', reasonSummary: 'Only the authenticated owner or an authenticated model objection may decline an EvolutionRequest.' };
    }
    return this.store.transact((draft) => {
      const current = draft.evolutionRequests[requestId];
      if (current === undefined) return { ok: false, requestId, reasonCode: 'EVOLUTION_REQUEST_NOT_FOUND', reasonSummary: 'EvolutionRequest was not found.' };
      if (['declined', 'executed', 'expired', 'rejected'].includes(current.status)) {
        this.appendEvolutionAudit(draft, requestId, 'invalid_transition', now);
        return { ok: false, requestId, status: current.status, reasonCode: 'EVOLUTION_INVALID_TRANSITION', reasonSummary: 'Only a proposed or approved EvolutionRequest can be declined.' };
      }
      if (Date.parse(current.expiresAtUtc) <= Date.parse(now)) {
        draft.evolutionRequests[requestId] = { ...current, status: 'expired', decidedAtUtc: now, decisionCode: 'TTL_EXPIRED' };
        this.appendEvolutionAudit(draft, requestId, 'expired', now);
        return { ok: false, requestId, status: 'expired', reasonCode: 'EVOLUTION_EXPIRED', reasonSummary: 'EvolutionRequest has expired.' };
      }
      const decisionCode = owner ? 'OWNER_DECLINED' : 'MODEL_OBJECTION';
      const declined: EvolutionRequest = { ...current, status: 'declined', decidedAtUtc: now, decidedBy: actor.id, decisionCode };
      draft.evolutionRequests[requestId] = declined;
      this.appendEvolutionAudit(draft, requestId, owner ? 'declined_owner' : 'declined_model_objection', now);
      return { ok: true, requestId, status: 'declined', request: declined };
    });
  }

  async expireEvolutionRequests(now = this.nowFn()): Promise<string[]> {
    const nowMs = Date.parse(now);
    const state = this.store.read();
    if (!Object.values(state.evolutionRequests).some((request) =>
      (request.status === 'proposed' || request.status === 'approved') && Date.parse(request.expiresAtUtc) <= nowMs)) return [];
    return this.store.transact((draft) => {
      const expired: string[] = [];
      for (const [id, request] of Object.entries(draft.evolutionRequests)) {
        if ((request.status === 'proposed' || request.status === 'approved') && Date.parse(request.expiresAtUtc) <= nowMs) {
          draft.evolutionRequests[id] = { ...request, status: 'expired', decidedAtUtc: now, decisionCode: 'TTL_EXPIRED' };
          this.appendEvolutionAudit(draft, id, 'expired', now);
          expired.push(id);
        }
      }
      return expired.sort();
    });
  }

  async listEvolutionRequests(
    actor: EvolutionActor,
    filter: { readonly status?: EvolutionRequestStatus; readonly limit?: number } = {},
  ): Promise<EvolutionRequestListOutcome> {
    if (!isOwnerEvolutionActor(actor)) {
      await this.denyEvolutionAccess(undefined, this.nowFn());
      return { ok: false, reasonCode: 'OWNER_CHANNEL_REQUIRED' };
    }
    if (filter.status !== undefined && !(EVOLUTION_REQUEST_STATUSES as readonly string[]).includes(filter.status)) return { ok: false, reasonCode: 'EVOLUTION_INPUT_INVALID' };
    if (filter.limit !== undefined && (!Number.isInteger(filter.limit) || filter.limit < 1 || filter.limit > 100)) return { ok: false, reasonCode: 'EVOLUTION_INPUT_INVALID' };
    await this.expireEvolutionRequests();
    const limit = filter.limit === undefined ? 100 : filter.limit;
    const requests = Object.values(this.store.read().evolutionRequests)
      .filter((request) => filter.status === undefined || request.status === filter.status)
      .sort((a, b) => a.createdAtUtc.localeCompare(b.createdAtUtc) || a.requestId.localeCompare(b.requestId))
      .slice(-limit);
    return { ok: true, requests };
  }

  async runEgress(input: EgressPipelineInput): Promise<EgressPipelineResult> {
    const state = this.store.read();
    const visibleItems = input.items.filter(
      (item) =>
        ['active', 'candidate', 'contested'].includes(item.status) &&
        item.autoSink !== true &&
        !isItemSuppressedByRules(item, state.suppressions, state.salt),
    );
    const filteredInput: EgressPipelineInput = {
      ...input,
      items: visibleItems,
      context: { ...input.context, remoteD1Enabled: this.isRemoteD1DisclosureEnabled() },
    };
    const egressStartedMs = Date.now();
    const result = await runEgressPipeline(filteredInput, {
      leakChecker: this.leakChecker,
      nowUtc: () => this.nowFn(),
      idFactory: (prefix) => `${prefix}_${randomUUID()}`,
    });
    const supervisorEvents: SupervisorEventInput[] = [];
    if (result.candidateBlocked === true || result.checkerFailed === true || result.leakLogEntry !== undefined) {
      supervisorEvents.push({
        atUtc: this.nowFn(), kind: 'egress_block',
        code: result.leakLogEntry?.action ?? (result.checkerFailed === true ? 'fail_closed' : 'blocked'),
        ...(result.leakLogEntry?.itemIds !== undefined ? { refIds: result.leakLogEntry.itemIds }
          : result.withheldItemIds !== undefined ? { refIds: result.withheldItemIds } : {}),
      });
    }
    if (result.degraded === true) {
      supervisorEvents.push({ atUtc: this.nowFn(), kind: 'degraded', code: 'egress_degraded' });
    }
    if (supervisorEvents.length > 0) {
      supervisorEvents.push({ atUtc: this.nowFn(), kind: 'latency', code: 'egress_checked', latencyMs: Date.now() - egressStartedMs });
    }
    if (result.leakLogEntry !== undefined || supervisorEvents.length > 0) {
      await this.store.transact((draft) => {
        if (result.leakLogEntry !== undefined) {
          const entry = result.leakLogEntry;
          draft.leakBlockLog.push(entry);
          draft.leakBlockCounts[entry.passageKey] = (draft.leakBlockCounts[entry.passageKey] ?? 0) + 1;
        }
        for (const event of supervisorEvents) {
          draft.supervisorLedger = appendSupervisorLedgerEvent(draft.supervisorLedger, event);
        }
      });
    }
    return result;
  }

  async requestFalsePositiveReview(passageKey: string, note = ''): Promise<FalsePositiveReviewResult> {
    return this.store.transact((draft) => {
      const count = draft.leakBlockCounts[passageKey] ?? 0;
      if (count < this.policy.leak.falsePositiveReviewThreshold) {
        return {
          ok: false,
          reasonSummary: `False-positive review needs repeated blocks on the same passage (${count}/${this.policy.leak.falsePositiveReviewThreshold}).`,
        };
      }
      const existing = draft.confirmationQueue.find(
        (e) => e.kind === 'false_positive_review' && e.passageKey === passageKey && e.status === 'pending',
      );
      if (existing) return { ok: true, queueId: existing.id, reasonSummary: 'A review is already pending.' };
      const now = this.nowFn();
      const id = nextStateId(draft, 'queue');
      const expiresAtUtc = new Date(Date.parse(now) + this.policy.confirmation.ttlHours * 3_600_000).toISOString();
      draft.confirmationQueue.push({
        id,
        kind: 'false_positive_review',
        proposalId: `leak-review:${passageKey}`,
        proposalDigest: sha256Hex(passageKey),
        createdAtUtc: now,
        expiresAtUtc,
        status: 'pending',
        evidenceSpans: [],
        diff: { before: null, after: note },
        reasonSummary: 'Repeated leak blocks on the same passage; owner false-positive review requested.',
        passageKey,
      });
      return { ok: true, queueId: id, reasonSummary: 'False-positive review queued for the owner.' };
    });
  }

  async suppressTopic(input: {
    readonly subject?: string;
    readonly topicSlot: string;
    readonly originReason?: TombstoneRecord['originReason'];
  }): Promise<SuppressionRecord> {
    return this.store.transact((draft) => {
      const now = this.nowFn();
      const record: SuppressionRecord = {
        suppressionId: nextStateId(draft, 'sup'),
        scope: input.subject !== undefined ? 'subject_topic' : 'topic_slot',
        ...(input.subject !== undefined ? { subject: input.subject } : {}),
        topicSlot: input.topicSlot,
        originReason: input.originReason ?? 'suppressed_topic',
        createdAtUtc: now,
        active: true,
      };
      draft.suppressions.push(record);
      return record;
    });
  }

  /**
   * Stage 1 of forgetting: persist a deletion request and immediately suppress
   * the item. It never expires and never deletes anything itself.
   */
  async requestForget(itemId: string): Promise<DeletionRequestRecord> {
    return this.store.transact((draft) => {
      if (typeof itemId !== 'string' || itemId.length === 0) throw new Error('requestForget requires an itemId.');
      const item = draft.items[itemId];
      if (item === undefined) throw new Error(`Memory item not found: ${itemId}`);
      const existing = Object.values(draft.deletionRequests).find(
        (request) => request.itemId === itemId && request.status === 'pending',
      );
      if (existing !== undefined) return existing;
      const now = this.nowFn();
      const requestId = nextStateId(draft, 'delreq');
      const saltedContentHash = computeSaltedContentHash(item.content, draft.salt);
      const purgeIds = [...new Set([
        itemId,
        ...item.supportingSourceIds,
        ...item.evidenceSpans.map((span) => span.sourceId),
      ])].sort();
      const contentSuppression: SuppressionRecord = {
        suppressionId: nextStateId(draft, 'sup'),
        scope: 'content_hash',
        saltedContentHash,
        originReason: 'user_forget_request',
        createdAtUtc: now,
        active: true,
        requestId,
      };
      const topicSuppression: SuppressionRecord = {
        suppressionId: nextStateId(draft, 'sup'),
        scope: 'subject_topic',
        subject: item.subject,
        topicSlot: item.topicSlot,
        originReason: 'user_forget_request',
        createdAtUtc: now,
        active: true,
        requestId,
      };
      draft.suppressions.push(contentSuppression, topicSuppression);
      draft.items[itemId] = { ...item, status: 'suppressed', updatedAtUtc: now };
      const request: DeletionRequestRecord = {
        requestId,
        itemId,
        createdAtUtc: now,
        status: 'pending',
        suppressionIds: [contentSuppression.suppressionId, topicSuppression.suppressionId],
        purgePlan: { saltedContentHash, topicSlot: item.topicSlot, purgeIds },
      };
      draft.deletionRequests[requestId] = request;
      return request;
    });
  }

  /**
   * Compatibility path for the legacy /记忆 删除 <原文> command. It only
   * creates deletion requests for exact-content matches; it never writes a
   * tombstone or purges anything itself.
   */
  async requestForgetByContent(content: string): Promise<DeletionRequestRecord[]> {
    if (typeof content !== 'string' || content.length === 0) throw new Error('requestForgetByContent requires content.');
    const state = this.store.read();
    const hash = computeSaltedContentHash(content, state.salt);
    const ids = Object.values(state.items)
      .filter((item) => computeSaltedContentHash(item.content, state.salt) === hash)
      .map((item) => item.id)
      .sort();
    const requests: DeletionRequestRecord[] = [];
    for (const id of ids) requests.push(await this.requestForget(id));
    return requests;
  }

  listDeletionRequests(): readonly DeletionRequestRecord[] {
    return Object.values(this.store.read().deletionRequests);
  }

  /**
   * Stage 2: owner-only confirmation. The destructive path runs only after
   * every known purge layer has been exercised and reports zero residuals.
   * The request stays pending (and suppression stays active) on any failure.
   */
  async confirmForgetRequest(
    requestId: string,
    actor: DeletionConfirmActor,
  ): Promise<ConfirmDeletionRequestResult> {
    if (!actor.isOwner || !actor.authenticated || actor.channelType !== 'owner_dm') {
      return {
        ok: false,
        requestId,
        reasonCode: 'OWNER_CHANNEL_REQUIRED',
        reasonSummary: 'Only the authenticated owner private-chat command may confirm a deletion request.',
      };
    }
    const state = this.store.read();
    const request = state.deletionRequests[requestId];
    if (request === undefined) {
      return { ok: false, requestId, reasonCode: 'DELETION_REQUEST_NOT_FOUND', reasonSummary: 'Deletion request not found.' };
    }
    if (request.status !== 'pending') {
      return {
        ok: false, requestId, itemId: request.itemId, status: request.status,
        reasonCode: 'DELETION_REQUEST_NOT_PENDING', reasonSummary: 'Deletion request is no longer pending.',
      };
    }
    // A pending request without a started confirmation keeps the historical
    // fail-closed missing-target response. Once an owner confirmation has
    // durably started a purge, its plan below is sufficient to resume.
    if (request.purgeProgress === undefined && state.items[request.itemId] === undefined) {
      return { ok: false, requestId, itemId: request.itemId, reasonCode: 'DELETION_TARGET_MISSING', reasonSummary: 'Deletion target is missing.' };
    }
    const salt = state.salt;
    const now = this.nowFn();
    const retainUntilUtc = this.policy.tombstone.permanentByDefault
      ? '9999-12-31T23:59:59.999Z'
      : new Date(Date.parse(now) + this.policy.tombstone.retainDays * 86_400_000).toISOString();

    const started = await this.store.transact((draft): DeletionPurgePlan | 'not_pending' | 'missing_item' => {
      const current = draft.deletionRequests[requestId];
      if (current === undefined || current.status !== 'pending') return 'not_pending';
      let plan = current.purgePlan;
      if (plan === undefined) {
        const item = draft.items[current.itemId];
        if (item === undefined) return 'missing_item';
        plan = {
          saltedContentHash: computeSaltedContentHash(item.content, draft.salt),
          topicSlot: item.topicSlot,
          purgeIds: [...new Set([
            current.itemId,
            ...item.supportingSourceIds,
            ...item.evidenceSpans.map((span) => span.sourceId),
          ])].sort(),
        };
      }
      const previous = current.purgeProgress;
      draft.deletionRequests[requestId] = {
        ...current,
        purgePlan: plan,
        purgeProgress: {
          startedAtUtc: previous?.startedAtUtc ?? now,
          attempts: (previous?.attempts ?? 0) + 1,
          lastAttemptAtUtc: now,
          completedLayers: previous?.completedLayers ?? [],
          lastAttemptReports: [],
        },
      };
      return plan;
    });
    if (started === 'not_pending' || started === 'missing_item') {
      return started === 'missing_item'
        ? { ok: false, requestId, itemId: request.itemId, reasonCode: 'DELETION_TARGET_MISSING', reasonSummary: 'Deletion target is missing.' }
        : { ok: false, requestId, reasonCode: 'DELETION_REQUEST_NOT_PENDING', reasonSummary: 'Deletion request changed concurrently.' };
    }

    let purgeReports: readonly PurgeLayerReport[];
    try {
      purgeReports = await this.purgeByIds(started.purgeIds, [started.saltedContentHash], async (report: PurgeLayerReport) => {
        await this.store.transact((draft) => {
          const current = draft.deletionRequests[requestId];
          if (current === undefined || current.status !== 'pending' || current.purgeProgress === undefined) return;
          const progress = current.purgeProgress;
          const completedLayers = report.residualMatches === 0
            ? [...new Set([...progress.completedLayers, report.layerName])]
            : progress.completedLayers.filter((name) => name !== report.layerName);
          draft.deletionRequests[requestId] = {
            ...current,
            purgeProgress: {
              ...progress,
              completedLayers,
              lastAttemptReports: [...progress.lastAttemptReports, report],
            },
          };
        });
      });
    } catch (error) {
      return {
        ok: false, requestId, itemId: request.itemId, status: request.status,
        reasonCode: 'PURGE_INCOMPLETE',
        reasonSummary: error instanceof Error ? error.message : String(error),
        excludedLocations: PURGE_EXTERNAL_EXCLUSIONS,
      };
    }
    if (purgeReports.some((report) => report.residualMatches > 0)) {
      return {
        ok: false, requestId, itemId: request.itemId, status: request.status,
        reasonCode: 'PURGE_INCOMPLETE',
        reasonSummary: 'A purge layer reported residual matches; the request remains pending.',
        excludedLocations: PURGE_EXTERNAL_EXCLUSIONS,
      };
    }
    let postPurgeResidual: number;
    let archiveResidual: number;
    let managedResidual: number;
    try {
      postPurgeResidual = await createCoreStorageRegistry(this.store).countResidualHashes([started.saltedContentHash]);
      archiveResidual = this.archive === undefined
        ? 0
        : this.archive.countResiduals(started.purgeIds, [started.saltedContentHash], salt);
      managedResidual = this.managedArtifacts === undefined
        ? 0
        : await this.managedArtifacts.countResidualTargets(started.purgeIds, [started.saltedContentHash], salt);
    } catch (error) {
      return {
        ok: false, requestId, itemId: request.itemId, status: request.status,
        reasonCode: 'PURGE_INCOMPLETE',
        reasonSummary: error instanceof Error ? error.message : String(error),
        excludedLocations: PURGE_EXTERNAL_EXCLUSIONS,
      };
    }
    if (postPurgeResidual > 0 || archiveResidual > 0 || managedResidual > 0) {
      return {
        ok: false, requestId, itemId: request.itemId, status: request.status,
        reasonCode: 'PURGE_INCOMPLETE',
        reasonSummary: 'Post-purge coverage verification found residual content; the request remains pending.',
        excludedLocations: PURGE_EXTERNAL_EXCLUSIONS,
      };
    }

    let postPurgeBackup: import('./types/forget-request.js').PostPurgeBackupReceipt | undefined;
    if (this.managedArtifacts !== undefined) {
      try {
        postPurgeBackup = await this.managedArtifacts.createPostPurgeBackup(
          this.store.read(), now, requestId, started.purgeIds, [started.saltedContentHash],
        );
      } catch (error) {
        return {
          ok: false, requestId, itemId: request.itemId, status: request.status,
          reasonCode: 'PURGE_INCOMPLETE',
          reasonSummary: error instanceof Error ? error.message : String(error),
          excludedLocations: PURGE_EXTERNAL_EXCLUSIONS,
        };
      }
    }
    let tombstone: TombstoneRecord | undefined;
    try {
      tombstone = await this.store.transact((draft) => {
        const current = draft.deletionRequests[requestId];
        if (current === undefined || current.status !== 'pending') return undefined;
        const built: TombstoneRecord = {
          tombstoneId: nextStateId(draft, 'tomb'),
          scope: 'topic_slot',
          saltedContentHash: started.saltedContentHash,
          topicSlot: started.topicSlot,
          createdAtUtc: now,
          retainUntilUtc,
        };
        draft.tombstones.push(built);
        draft.deletionRequests[requestId] = {
          ...current,
          status: 'confirmed',
          confirmedAtUtc: now,
          tombstoneId: built.tombstoneId,
          purgeReports,
          excludedLocations: PURGE_EXTERNAL_EXCLUSIONS,
          ...(postPurgeBackup !== undefined ? { postPurgeBackup } : {}),
        };
        for (const key of Object.keys(draft.meta)) {
          if (key.endsWith(':' + request.itemId)) delete draft.meta[key];
        }
        return built;
      });
    } catch (error) {
      // The store may have committed before its promise rejected (e.g. after
      // rename). Durable state, not the exception, decides the outcome.
      const latest = this.store.read();
      const confirmed = latest.deletionRequests[requestId];
      if (confirmed?.status === 'confirmed' && confirmed.tombstoneId !== undefined) {
        const committed = latest.tombstones.find((entry) => entry.tombstoneId === confirmed.tombstoneId);
        if (committed !== undefined) {
          return {
            ok: true, requestId, itemId: request.itemId, status: 'confirmed',
            tombstoneId: committed.tombstoneId, purgeReports: confirmed.purgeReports ?? purgeReports,
            excludedLocations: confirmed.excludedLocations ?? PURGE_EXTERNAL_EXCLUSIONS,
            ...(confirmed.postPurgeBackup !== undefined ? { postPurgeBackup: confirmed.postPurgeBackup }
              : postPurgeBackup !== undefined ? { postPurgeBackup } : {}),
          };
        }
      }
      return {
        ok: false, requestId, itemId: request.itemId, status: request.status,
        reasonCode: 'PURGE_INCOMPLETE',
        reasonSummary: error instanceof Error ? error.message : String(error),
        excludedLocations: PURGE_EXTERNAL_EXCLUSIONS,
      };
    }
    if (tombstone === undefined) {
      return { ok: false, requestId, reasonCode: 'DELETION_REQUEST_NOT_PENDING', reasonSummary: 'Deletion request changed concurrently.' };
    }
    return {
      ok: true, requestId, itemId: request.itemId, status: 'confirmed',
      tombstoneId: tombstone.tombstoneId, purgeReports,
      excludedLocations: PURGE_EXTERNAL_EXCLUSIONS,
      ...(postPurgeBackup !== undefined ? { postPurgeBackup } : {}),
    };
  }

  /** Legacy memory_deny: mark contested only; do not delete or tombstone. */
  async denyItem(itemId: string, why = ''): Promise<{ itemId: string; status: 'contested' }> {
    return this.store.transact((draft) => {
      const item = draft.items[itemId];
      if (item === undefined) throw new Error(`Memory item not found: ${itemId}`);
      draft.items[itemId] = { ...item, status: 'contested', updatedAtUtc: this.nowFn() };
      if (why) draft.meta[`deny_reason:${itemId}`] = why.slice(0, 200);
      return { itemId, status: 'contested' };
    });
  }

  /** Explicit audited owner batch-confirm: candidate -> active only. */
  async promoteCandidatesToActive(
    itemIds: readonly string[],
    actor = 'owner',
    options: { readonly pin?: boolean } = {},
  ): Promise<{
    promotedIds: string[];
    skipped: { itemId: string; reason: string }[];
    auditId?: string;
    pinned: number;
  }> {
    const pin = options.pin === true;
    return this.store.transact((draft) => {
      const now = this.nowFn();
      const unique = [...new Set(itemIds)];
      const promoted: string[] = [];
      const skipped: { itemId: string; reason: string }[] = [];
      for (const itemId of unique) {
        const item = draft.items[itemId];
        if (item === undefined) {
          skipped.push({ itemId, reason: 'not_found' });
          continue;
        }
        if (item.status !== 'candidate') {
          skipped.push({ itemId, reason: `not_candidate:${item.status}` });
          continue;
        }
        const { migrationRunId: _graduatedMigrationRunId, ...graduated } = item;
        draft.items[itemId] = {
          ...graduated,
          status: 'active',
          updatedAtUtc: now,
          ...(pin ? { corePinned: true } : {}),
        };
        promoted.push(itemId);
      }
      const pinned = pin ? promoted.length : 0;
      if (promoted.length === 0) return { promotedIds: promoted, skipped, pinned };
      const audits = draft.promotionAudits ?? (draft.promotionAudits = []);
      const auditId = nextStateId(draft, 'promotion');
      audits.push({ auditId, timestampUtc: now, actor, count: promoted.length, pinned, itemIds: [...promoted] });
      return { promotedIds: promoted, skipped, auditId, pinned };
    });
  }

  async expireHypotheses(nowUtc?: string): Promise<string[]> {
    return this.store.transact((draft) => archiveExpiredHypotheses(draft.items, nowUtc ?? this.nowFn()));
  }

  /** Explicit host-managed roleplay segment state, persisted in meta. */
  isRoleplayActive(sessionId: string): boolean {
    return this.store.read().meta[`roleplay:${sessionId}`] === '1';
  }

  async setRoleplayActive(sessionId: string, active: boolean): Promise<{ active: boolean }> {
    return this.store.transact((draft) => {
      const key = `roleplay:${sessionId}`;
      if (active) draft.meta[key] = '1';
      else delete draft.meta[key];
      return { active };
    });
  }

  async applyPersonaChange(request: PersonaChangeRequest): Promise<PersonaChangeResult> {
    return this.store.transact((draft) => {
      const result = applyPersonaChangePure(draft.personaEntries, request, this.nowFn(), (prefix) => nextStateId(draft, prefix));
      if (result.ok) {
        draft.personaEntries.length = 0;
        draft.personaEntries.push(...result.entries);
      }
      return result;
    });
  }

  async seedPersonaCore(
    seed: readonly { readonly id: string; readonly key: string; readonly content: string; readonly priority: number }[],
  ): Promise<readonly PersonaEntry[]> {
    return this.store.transact((draft) => {
      const next = seedPersonaCorePure(draft.personaEntries, seed, this.nowFn());
      draft.personaEntries.length = 0;
      draft.personaEntries.push(...next);
      return draft.personaEntries;
    });
  }

  async applyLegacyImport(plan: LegacyImportPlan): Promise<{ applied: boolean; report: MigrationAuditReport }> {
    return this.store.transact((draft) => applyLegacyImportToState(draft, plan));
  }

  listSuppressions(): readonly SuppressionRecord[] {
    return this.store.read().suppressions;
  }

  async liftSuppression(suppressionId: string): Promise<boolean> {
    return this.store.transact((draft) => {
      const index = draft.suppressions.findIndex((s) => s.suppressionId === suppressionId);
      const current = index >= 0 ? draft.suppressions[index] : undefined;
      if (current === undefined || !current.active) return false;
      draft.suppressions[index] = { ...current, active: false };
      return true;
    });
  }

  /** Owner-facing suppression audit view: no original content is included. */
  listSuppressionAuditView(): readonly {
    suppressionId: string;
    scope: SuppressionRecord['scope'];
    subject?: string;
    topicSlot?: string;
    originReason: SuppressionRecord['originReason'];
    createdAtUtc: string;
    active: boolean;
  }[] {
    return this.store.read().suppressions.map((s) => ({
      suppressionId: s.suppressionId,
      scope: s.scope,
      ...(s.subject !== undefined ? { subject: s.subject } : {}),
      ...(s.topicSlot !== undefined ? { topicSlot: s.topicSlot } : {}),
      originReason: s.originReason,
      createdAtUtc: s.createdAtUtc,
      active: s.active,
    }));
  }



  // ------------------------------------------------------------------
  // Working memory / access / flush / auto-sink / backup (TS port of the
  // old Python maintenance features; no second engine involved).
  // ------------------------------------------------------------------

  async recordAccess(
    itemIds: readonly string[],
    kind: AccessLogEntry['kind'] = 'search',
    nowUtc?: string,
  ): Promise<string[]> {
    const now = nowUtc ?? this.nowFn();
    return this.store.transact((draft) => {
      const touched: string[] = [];
      for (const id of new Set(itemIds)) {
        const item = draft.items[id];
        if (item === undefined) continue;
        if (!['active', 'candidate', 'contested'].includes(item.status)) continue;
        touched.push(id);
        if (isHitAccessKind(kind)) {
          draft.items[id] = {
            ...item,
            accessCount: (item.accessCount ?? 0) + 1,
            lastAccessSeq: draft.eventSeq,
            lastAccessedAtUtc: now,
          };
        }
        draft.accessLog.push({ itemId: id, atUtc: now, kind });
      }
      return touched;
    });
  }

  async pruneAccessLog(keepDays = 180, keepPerMemory = 200): Promise<{ before: number; after: number; removed: number }> {
    return this.store.transact((draft) => {
      const before = draft.accessLog.length;
      draft.accessLog = pruneAccessLogEntries(draft.accessLog, this.nowFn(), keepDays, keepPerMemory);
      return { before, after: draft.accessLog.length, removed: before - draft.accessLog.length };
    });
  }

  getWorkingSet(capacity?: number): WorkingSetPlan {
    const state = this.store.read();
    return planWorkingSet({
      items: Object.values(state.items),
      accessLog: state.accessLog,
      eventSeq: state.eventSeq,
      capacity: capacity ?? state.workingCapacity,
      nowUtc: this.nowFn(),
    });
  }

  async setWorkingCapacity(capacity: number): Promise<number> {
    const next = Math.max(0, Math.min(50, Math.trunc(Number(capacity) || 0)));
    return this.store.transact((draft) => {
      draft.workingCapacity = next;
      return next;
    });
  }

  async rebalanceWorkingSet(
    apply = false,
    capacity?: number,
  ): Promise<WorkingSetPlan & { applied: boolean; demoted: string[]; promoted: string[] }> {
    return this.store.transact((draft) => {
      const cap = capacity ?? draft.workingCapacity;
      const plan = planWorkingSet({
        items: Object.values(draft.items),
        accessLog: draft.accessLog,
        eventSeq: draft.eventSeq,
        capacity: cap,
        nowUtc: this.nowFn(),
      });
      if (!apply) return { ...plan, applied: false, demoted: [], promoted: [] };
      const now = this.nowFn();
      const promoted: string[] = [];
      for (const id of plan.promote) {
        const item = draft.items[id];
        if (item === undefined) continue;
        draft.items[id] = { ...item, workingTier: 1, updatedAtUtc: now };
        promoted.push(id);
      }
      const demoted: string[] = [];
      for (const id of plan.demote) {
        const item = draft.items[id];
        if (item === undefined) continue;
        draft.items[id] = { ...item, workingTier: 0, updatedAtUtc: now };
        demoted.push(id);
      }
      draft.workingCapacity = cap;
      return { ...plan, applied: true, demoted, promoted };
    });
  }

  planFlush(): FlushCandidate[] {
    const state = this.store.read();
    return planFlushItems(Object.values(state.items), state.eventSeq);
  }

  async applyFlush(options: { limit?: number; apply?: boolean } = {}): Promise<{
    applied: boolean;
    count: number;
    plan: FlushCandidate[];
    demoted: string[];
    archived: string[];
  }> {
    return this.store.transact((draft) => {
      const plan = planFlushItems(Object.values(draft.items), draft.eventSeq).slice(
        0,
        Math.max(1, Math.floor(options.limit ?? 50)),
      );
      if (options.apply !== true || plan.length === 0) {
        return { applied: false, count: plan.length, plan, demoted: [], archived: [] };
      }
      const now = this.nowFn();
      const demoted: string[] = [];
      const archived: string[] = [];
      for (const candidate of plan) {
        const item = draft.items[candidate.itemId];
        if (item === undefined) continue;
        if (candidate.action === 'demote') {
          draft.items[item.id] = { ...item, workingTier: 0, updatedAtUtc: now };
          demoted.push(item.id);
        } else {
          draft.items[item.id] = { ...item, status: 'archived', updatedAtUtc: now };
          archived.push(item.id);
        }
      }
      return { applied: true, count: plan.length, plan, demoted, archived };
    });
  }

  /**
   * Deterministic auto-sink: summary index for unprocessed session sources.
   * Never injected, never a Dreaming input, never a flush candidate.
   */
  async autoSink(sessionId: string): Promise<{
    created: boolean;
    reason?: string;
    itemId?: string;
    receipt?: CommitReceipt;
  }> {
    const state = this.store.read();
    const sources = Object.values(state.sources).filter((s) => s.sessionId === sessionId);
    const cursorKey = `auto_sink_cursor:${sessionId}`;
    const cursor = Number.parseInt(state.meta[cursorKey] ?? '0', 10) || 0;
    const pending = sources.slice(cursor);
    if (pending.length === 0) return { created: false, reason: 'no_new_sources' };
    const summary = buildAutoSinkSummary(pending, sessionId);
    if (!summary) return { created: false, reason: 'empty_summary' };
    const nonEmpty = pending.filter((s) => s.rawText.length > 0);
    if (nonEmpty.length === 0) return { created: false, reason: 'empty_sources' };

    const runId = `auto-sink-${randomUUID()}`;
    const snapshot = await this.captureSnapshot({ runId, cycle: 'manual' });
    const receipt = await this.commitProposal({
      runId,
      actorId: 'auto-sink',
      actorType: 'adapter_helper',
      inputSnapshotHash: snapshot.snapshotHash,
      candidateKind: 'experience',
      subject: 'auto_sink',
      topicSlot: 'auto_sink',
      content: summary,
      evidenceSpans: nonEmpty.map((s) => ({
        sourceId: s.id,
        startOffset: 0,
        endOffset: s.rawText.length,
        quotedText: s.rawText,
      })),
      reason: 'deterministic auto sink summary of recent sources (index, not conclusion)',
      importanceHint: 0.45,
    });
    if (!receipt.accepted) {
      return { created: false, reason: receipt.reasonCode ?? 'rejected', ...(receipt.itemId !== undefined ? { itemId: receipt.itemId } : {}), receipt };
    }
    if (receipt.itemId !== undefined) {
      await this.store.transact((draft) => {
        const item = draft.items[receipt.itemId as string];
        if (item !== undefined) draft.items[item.id] = { ...item, autoSink: true };
        draft.meta[cursorKey] = String(sources.length);
      });
    } else {
      await this.store.transact((draft) => {
        draft.meta[cursorKey] = String(sources.length);
      });
    }
    return { created: true, ...(receipt.itemId !== undefined ? { itemId: receipt.itemId } : {}), receipt };
  }

  exportBackup(): string {
    return serializeBackup(this.store.read(), this.nowFn());
  }

  async importBackup(
    text: string,
  ): Promise<{ imported: boolean; exportedAtUtc: string; blockedByTombstone: number }> {
    const parsed = parseBackup(text);
    const outcome = await this.store.transact((draft) => {
      const restored = structuredClone(parsed.state);
      // Restoring an old backup must never undo later deletions. Tombstones and
      // suppressions are monotonic: union current with restored, then filter.
      const tombstoneById = new Map(restored.tombstones.map((t) => [t.tombstoneId, t]));
      for (const t of draft.tombstones) tombstoneById.set(t.tombstoneId, t);
      const suppressionById = new Map(restored.suppressions.map((s) => [s.suppressionId, s]));
      for (const s of draft.suppressions) suppressionById.set(s.suppressionId, s);
      restored.tombstones = [...tombstoneById.values()];
      restored.suppressions = [...suppressionById.values()];
      const deletionById = new Map(Object.entries(restored.deletionRequests));
      for (const [id, request] of Object.entries(draft.deletionRequests)) deletionById.set(id, request);
      restored.deletionRequests = Object.fromEntries(deletionById);
      for (const request of Object.values(restored.deletionRequests)) {
        if (request.status !== 'pending') continue;
        const item = restored.items[request.itemId];
        if (item !== undefined) restored.items[request.itemId] = { ...item, status: 'suppressed' };
      }
      const now = this.nowFn();
      let blockedByTombstone = 0;
      const blockedPurgeIds = new Set<string>();
      const blockedSaltedHashes = new Set<string>();
      for (const [id, item] of Object.entries(restored.items)) {
        const blocked = checkTombstones(
          { subject: item.subject, topicSlot: item.topicSlot, content: item.content },
          restored.tombstones,
          restored.suppressions,
          { salt: restored.salt, nowUtc: now },
        );
        if (blocked.blocked) {
          delete restored.items[id];
          blockedByTombstone += 1;
          blockedPurgeIds.add(id);
          blockedSaltedHashes.add(computeSaltedContentHash(item.content, restored.salt));
          for (const sourceId of item.supportingSourceIds) blockedPurgeIds.add(sourceId);
          for (const span of item.evidenceSpans) blockedPurgeIds.add(span.sourceId);
        }
      }
      restored.confirmationQueue = restored.confirmationQueue.filter(
        (entry) => entry.itemId === undefined || restored.items[entry.itemId] !== undefined,
      );
      const target = draft as unknown as Record<string, unknown>;
      const source = restored as unknown as Record<string, unknown>;
      for (const key of Object.keys(target)) delete target[key];
      for (const [key, value] of Object.entries(source)) target[key] = value;
      return {
        imported: true, exportedAtUtc: parsed.exportedAtUtc, blockedByTombstone,
        blockedPurgeIds: [...blockedPurgeIds], blockedSaltedHashes: [...blockedSaltedHashes],
      };
    });
    if (outcome.blockedPurgeIds.length > 0) {
      // Apply the normal purge cascade to the restored source/derived state too.
      // Filtering blocked items alone would leave their raw sources readable
      // through list_sources/get_source and snapshots after a backup restore.
      await this.purgeByIds(outcome.blockedPurgeIds, outcome.blockedSaltedHashes);
    }
    return {
      imported: outcome.imported,
      exportedAtUtc: outcome.exportedAtUtc,
      blockedByTombstone: outcome.blockedByTombstone,
    };
  }

  async purgeByIds(
    ids: readonly string[],
    saltedHashes: readonly string[],
    onLayerReport?: (report: PurgeLayerReport) => void | Promise<void>,
  ): Promise<readonly PurgeLayerReport[]> {
    const before = this.store.read();
    const expandedIds = new Set(ids);
    for (const itemId of ids) {
      const item = before.items[itemId];
      if (item === undefined) continue;
      for (const sourceId of item.supportingSourceIds) expandedIds.add(sourceId);
      for (const span of item.evidenceSpans) expandedIds.add(span.sourceId);
    }
    const registry = createCoreStorageRegistry(this.store);
    const reports: PurgeLayerReport[] = [
      ...await registry.purgeByIds([...expandedIds], saltedHashes, onLayerReport),
    ];
    if (this.archive !== undefined) {
      const purgedCount = this.archive.purgeByIds([...expandedIds], saltedHashes, before.salt);
      const residualMatches = this.archive.countResiduals([...expandedIds], saltedHashes, before.salt);
      const archiveReport: PurgeLayerReport = { layerName: 'conversation-archive', purgedCount, residualMatches };
      reports.push(archiveReport);
      if (onLayerReport !== undefined) await onLayerReport(archiveReport);
      if (residualMatches > 0) throw new PurgeResidualError(reports);
    }
    if (this.managedArtifacts !== undefined) {
      const artifactReports = await this.managedArtifacts.purgeByIds([...expandedIds], saltedHashes, before.salt);
      for (const report of artifactReports) {
        reports.push(report);
        if (onLayerReport !== undefined) await onLayerReport(report);
      }
      if (artifactReports.some((report) => report.residualMatches > 0)) throw new PurgeResidualError(reports);
    }
    const residualAfter = await registry.countResidualHashes(saltedHashes);
    if (residualAfter > 0) throw new PurgeResidualError(reports);
    return reports;
  }
}

export interface OpenMemoryCoreOptions extends Omit<MemoryCoreOptions, 'store'> {
  readonly layout?: StorageLayoutConfig;
  readonly salt?: string;
}

export async function openMemoryCore(
  filePath: string,
  options: OpenMemoryCoreOptions = {},
): Promise<MemoryCore> {
  const { layout, salt, storageLayout, ...rest } = options;
  if (layout !== undefined && storageLayout !== undefined && !storageLayoutsEqual(layout, storageLayout)) {
    throw new Error('openMemoryCore received conflicting layout and storageLayout options.');
  }
  const effectiveLayout = layout ?? storageLayout;
  const store = await JsonFileStore.open(filePath, {
    ...(effectiveLayout !== undefined ? { layout: effectiveLayout } : {}),
    ...(salt !== undefined ? { salt } : {}),
  });
  const managedArtifactScope = options.managedArtifactScope
    ?? resolveManagedArtifactScope(filePath, process.env, store.storageLayout);
  return new MemoryCore({ ...rest, managedArtifactScope, store });
}
