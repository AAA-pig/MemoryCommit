import type { ConfirmationActor } from '../core/confirm-queue/confirmation-queue.js';
import type { EgressContext, ModelTrustCategory } from '../core/types/ledger-egress.js';
import { classifyModelEndpoint } from '../model/model-access-policy.js';
import type { ConversationMessage } from '../core/types/conversation.js';
import { ConversationRuntime } from '../application/conversation/conversation-runtime.js';
import { ConversationArchive } from '../core/archive/conversation-archive.js';
import { selectSelfEvalCases } from '../core/retrieval/evaluation.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { MemoryCore, RecordSourceInput } from '../core/memory-core.js';
import { buildSpeakerLabels, renderPromptMemoryBlock, type EgressPipelineResult } from '../core/gate-egress/egress-pipeline.js';
import { listPersona } from '../core/persona/persona-manager.js';
import { LegacyHistoryReader } from '../core/legacy-history/legacy-history-reader.js';
import { LegacyMemoryCoreHistoryReader } from '../core/legacy-history/memory-core-history-reader.js';
import { LegacyMessageHistoryReader } from '../core/legacy-history/legacy-message-history-reader.js';
import { isSupervisorEventKind } from '../core/supervisor/supervisor-ledger.js';
import { EVOLUTION_REQUEST_STATUSES, type EvolutionActor } from '../core/types/evolution-request.js';
import { LocalDeploymentInterface } from '../core/deployment/local-deployment-interface.js';

export interface BridgeRequest {
  readonly id?: string | number | null;
  readonly op: string;
  readonly args?: Record<string, unknown>;
}

export interface BridgeErrorBody {
  readonly code: string;
  readonly message: string;
}

export const BRIDGE_PROTOCOL_VERSION = 1 as const;

export interface BridgeResponse {
  readonly protocolVersion: typeof BRIDGE_PROTOCOL_VERSION;
  readonly id: string | number | null;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: BridgeErrorBody;
}

class BridgeInputError extends Error {
  public readonly code = 'BAD_REQUEST';
  constructor(message: string) {
    super(message);
    this.name = 'BridgeInputError';
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new BridgeInputError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function asString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) throw new BridgeInputError(`${key} must be a non-empty string.`);
  return value;
}

function asStringArray(record: Record<string, unknown>, key: string): string[] {
  const value = record[key];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new BridgeInputError(`${key} must be an array of strings.`);
  }
  return value as string[];
}

export interface BridgeTrustConfig {
  /** Server-side allowlist (from env/CLI config), never from a bridge request. */
  readonly trustedModelEndpoints?: readonly string[];
}

function evolutionActorFromArgs(args: Record<string, unknown>): EvolutionActor {
  const raw = asRecord(args.actor, 'actor');
  const id = asString(raw, 'id');
  const channelType = raw.channelType === undefined ? '' : raw.channelType;
  if (typeof channelType !== 'string') throw new BridgeInputError('actor.channelType must be a string.');
  const actorType = raw.actorType;
  if (actorType !== undefined && actorType !== 'owner' && actorType !== 'model' && actorType !== 'supervisor') {
    throw new BridgeInputError('actor.actorType is invalid.');
  }
  if (raw.isOwner !== undefined && typeof raw.isOwner !== 'boolean') throw new BridgeInputError('actor.isOwner must be boolean.');
  if (raw.authenticated !== undefined && typeof raw.authenticated !== 'boolean') throw new BridgeInputError('actor.authenticated must be boolean.');
  return {
    id, isOwner: raw.isOwner === true, authenticated: raw.authenticated === true, channelType,
    ...(actorType !== undefined ? { actorType } : {}),
  };
}

function rejectUnknownBridgeArgs(args: Record<string, unknown>, allowed: readonly string[], op: string): void {
  const bad = Object.keys(args).find((key) => !allowed.includes(key));
  if (bad !== undefined) throw new BridgeInputError(`Unknown field for ${op}: ${bad}.`);
}

function contextFromArgs(args: Record<string, unknown>, trustedModelEndpoints: readonly string[] = []): EgressContext {
  const ctx = asRecord(args.context, 'context');
  const channel = ctx.channelType;
  if (channel !== 'owner_dm' && channel !== 'group' && channel !== 'channel' && channel !== 'unknown') {
    throw new BridgeInputError('context.channelType is invalid.');
  }
  const rawTrust = ctx.modelTrust;
  if (rawTrust !== undefined && rawTrust !== 'trusted_local' && rawTrust !== 'remote' && rawTrust !== 'unknown') {
    throw new BridgeInputError('context.modelTrust is invalid.');
  }
  // A caller-supplied trusted_local label is never authority. It may only be
  // produced here by classifying server-configured endpoints plus the request
  // destination metadata. Non-privileged labels remain hints; everything else
  // starts fail-closed as unknown.
  let modelTrust: ModelTrustCategory = rawTrust === 'remote' || rawTrust === 'unknown' ? rawTrust : 'unknown';
  const configuredEndpoint = ctx.configuredEndpoint;
  const actualRequestUrl = ctx.actualRequestUrl;
  if (configuredEndpoint !== undefined && typeof configuredEndpoint !== 'string') {
    throw new BridgeInputError('context.configuredEndpoint must be a string.');
  }
  if (actualRequestUrl !== undefined && typeof actualRequestUrl !== 'string') {
    throw new BridgeInputError('context.actualRequestUrl must be a string.');
  }
  if (ctx.redirected !== undefined && typeof ctx.redirected !== 'boolean') {
    throw new BridgeInputError('context.redirected must be a boolean.');
  }
  if (typeof configuredEndpoint === 'string' && typeof actualRequestUrl === 'string') {
    modelTrust = classifyModelEndpoint({
      configuredEndpoint,
      actualRequestUrl,
      trustedEndpoints: trustedModelEndpoints,
      ...(typeof ctx.redirected === 'boolean' ? { redirected: ctx.redirected } : {}),
    }).category;
  } else if (ctx.redirected === true || rawTrust === 'trusted_local') {
    modelTrust = 'unknown';
  }
  return {
    sessionId: String(ctx.sessionId ?? ''),
    channelType: channel,
    presentParticipants: asStringArray(ctx, 'presentParticipants'),
    allowedAudience: asStringArray(ctx, 'allowedAudience'),
    leakCheckerHealthy: ctx.leakCheckerHealthy === true,
    modelTrust,
  };
}

function conversationHistory(value: unknown): ConversationMessage[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new BridgeInputError('history must be an array.');
  const roles: readonly string[] = ['system', 'user', 'assistant', 'tool'];
  return value.map((raw, index) => {
    const message = asRecord(raw, `history[${index}]`);
    const role = message.role;
    const content = message.content;
    if (typeof role !== 'string' || !roles.includes(role)) {
      throw new BridgeInputError(`history[${index}].role is invalid.`);
    }
    if (typeof content !== 'string') throw new BridgeInputError(`history[${index}].content must be a string.`);
    return { role: role as ConversationMessage['role'], content };
  });
}

function optionalNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new BridgeInputError(`${key} must be a number.`);
  return value;
}

/**
 * JSON-friendly command dispatcher used by the stdio bridge CLI. It delegates
 * to MemoryCore or the TypeScript ConversationRuntime; all gates stay in TS.
 */
export class BridgeDispatcher {
  private readonly conversation: ConversationRuntime;
  private readonly trustedModelEndpoints: readonly string[];
  private readonly deployment: LocalDeploymentInterface;

  constructor(
    private readonly core: MemoryCore,
    private readonly statePath: string,
    archive?: ConversationArchive,
    trustConfig: BridgeTrustConfig = {},
  ) {
    this.conversation = new ConversationRuntime(core, archive ?? new ConversationArchive());
    this.trustedModelEndpoints = trustConfig.trustedModelEndpoints ?? [];
    this.deployment = new LocalDeploymentInterface(core);
  }

  isShutdownRequested(): boolean {
    return this.deployment.isShutdownRequested();
  }

  private async dispatch(op: string, args: Record<string, unknown>): Promise<unknown> {
    switch (op) {
      case 'ping':
        return { pong: true, nowUtc: this.core.nowUtc() };

      case 'liveness_probe': {
        if (Object.keys(args).length > 0) throw new BridgeInputError('liveness_probe takes no arguments.');
        return this.deployment.livenessProbe();
      }

      case 'readiness_probe': {
        if (Object.keys(args).length > 0) throw new BridgeInputError('readiness_probe takes no arguments.');
        return this.deployment.readinessProbe();
      }

      case 'supervision_snapshot': {
        rejectUnknownBridgeArgs(args, ['actor'], 'supervision_snapshot');
        return this.deployment.supervisionSnapshot(evolutionActorFromArgs(args));
      }

      case 'request_graceful_shutdown': {
        rejectUnknownBridgeArgs(args, ['actor'], 'request_graceful_shutdown');
        return this.deployment.requestGracefulShutdown(evolutionActorFromArgs(args));
      }

      case 'health': {
        const state = this.core.readState();
        return {
          ok: true,
          statePath: this.statePath,
          leakCheckerHealthy: await this.core.isLeakCheckerHealthy(),
          leakCheckerConfigured: this.core.isLeakCheckerConfigured(),
          itemCount: Object.keys(state.items).length,
          sourceCount: Object.keys(state.sources).length,
          archiveRecordCount: this.conversation.archive.count(),
          pendingConfirmationCount: state.confirmationQueue.filter((q) => q.status === 'pending').length,
          rejectionCount: state.rejections.length,
          tombstoneReplayCompleted: state.tombstoneReplayCompleted,
        };
      }

      case 'conversation_request': {
        const source = args.source === undefined || args.source === null
          ? undefined
          : asRecord(args.source, 'source') as unknown as RecordSourceInput;
        const injection = args.injection === undefined ? undefined : asRecord(args.injection, 'injection');
        const contextBudget = optionalNumber(args, 'contextTokenBudget');
        const retrievalLimit = optionalNumber(args, 'retrievalLimit');
        return this.conversation.prepareRequest({
          sessionId: asString(args, 'sessionId'),
          text: typeof args.text === 'string' ? args.text : '',
          egressContext: contextFromArgs({ context: args.context }, this.trustedModelEndpoints),
          ...(source !== undefined ? { source } : {}),
          ...(args.history !== undefined ? { history: conversationHistory(args.history) } : {}),
          ...(contextBudget !== undefined ? { contextTokenBudget: contextBudget } : {}),
          ...(retrievalLimit !== undefined ? { retrievalLimit } : {}),
          ...(injection !== undefined ? { injection: injection as { slots?: number; maxChars?: number; cooldownMinutes?: number; maxItemChars?: number } } : {}),
          ...(typeof args.messageId === 'string' ? { messageId: args.messageId } : {}),
        });
      }

      case 'conversation_response': {
        const source = args.source === undefined || args.source === null
          ? undefined
          : asRecord(args.source, 'source') as unknown as RecordSourceInput;
        return this.conversation.completeResponse({
          sessionId: asString(args, 'sessionId'),
          text: asString(args, 'text'),
          ...(source !== undefined ? { source } : {}),
        });
      }

      case 'conversation_propose': {
        const importanceHint = optionalNumber(args, 'importanceHint');
        return this.conversation.proposeFromUserMessage({
          sessionId: asString(args, 'sessionId'),
          text: asString(args, 'text'),
          quote: typeof args.quote === 'string' ? args.quote : '',
          content: asString(args, 'content'),
          candidateKind: asString(args, 'candidateKind'),
          topicSlot: asString(args, 'topicSlot'),
          ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
          ...(args.nominateForConfirm === true ? { nominateForConfirm: true } : {}),
          ...(importanceHint !== undefined ? { importanceHint } : {}),
          ...(typeof args.messageId === 'string' ? { messageId: args.messageId } : {}),
        });
      }

      case 'session_summary_set':
        return this.conversation.setSessionSummary({
          sessionId: asString(args, 'sessionId'),
          content: asString(args, 'content'),
          ...(typeof args.throughMessageId === 'string' ? { throughMessageId: args.throughMessageId } : {}),
          ...(args.writtenBy === 'owner' || args.writtenBy === 'runtime' || args.writtenBy === 'model'
            ? { writtenBy: args.writtenBy } : {}),
        });

      case 'session_summary_get':
        return { summary: this.conversation.getSessionSummary(asString(args, 'sessionId')) ?? null };

      case 'list_relationships':
        return { relationships: this.core.listRelationships(typeof args.itemId === 'string' ? args.itemId : undefined) };

      case 'traverse_relationships': {
        const maxHops = optionalNumber(args, 'maxHops');
        const limit = optionalNumber(args, 'limit');
        return { nodes: this.core.traverseRelationships(asString(args, 'itemId'), {
          ...(maxHops !== undefined ? { maxHops } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }) };
      }

      case 'model_access_settings':
        return this.core.getModelAccessSettings();

      case 'set_remote_d1_disclosure':
        return { remoteD1Enabled: await this.core.setRemoteD1DisclosureEnabled(args.enabled === true) };

      case 'set_remote_archive_extraction':
        return { remoteArchiveExtractionEnabled: await this.core.setRemoteArchiveExtractionEnabled(args.enabled === true) };

      case 'submit_evolution_request': {
        rejectUnknownBridgeArgs(args, ['actor', 'requestedBy', 'title', 'rationaleCode', 'scope', 'expiresAtUtc', 'modelObjection'], 'submit_evolution_request');
        if (args.requestedBy !== undefined && args.requestedBy !== 'owner' && args.requestedBy !== 'model' && args.requestedBy !== 'supervisor') {
          throw new BridgeInputError('requestedBy is invalid.');
        }
        if (args.modelObjection !== undefined && typeof args.modelObjection !== 'boolean') throw new BridgeInputError('modelObjection must be boolean.');
        return this.core.submitEvolutionRequest({
          ...(args.requestedBy !== undefined ? { requestedBy: args.requestedBy as 'owner' | 'model' | 'supervisor' } : {}),
          title: asString(args, 'title'), rationaleCode: asString(args, 'rationaleCode'),
          scope: args.scope, expiresAtUtc: asString(args, 'expiresAtUtc'),
          ...(args.modelObjection !== undefined ? { modelObjection: args.modelObjection } : {}),
        }, evolutionActorFromArgs(args));
      }

      case 'approve_evolution_request': {
        rejectUnknownBridgeArgs(args, ['actor', 'requestId', 'scopeDigest'], 'approve_evolution_request');
        return this.core.approveEvolutionRequest(asString(args, 'requestId'), evolutionActorFromArgs(args), asString(args, 'scopeDigest'));
      }

      case 'execute_evolution_request': {
        rejectUnknownBridgeArgs(args, ['actor', 'requestId', 'scopeDigest'], 'execute_evolution_request');
        return this.core.executeEvolutionRequest(asString(args, 'requestId'), evolutionActorFromArgs(args), asString(args, 'scopeDigest'));
      }

      case 'decline_evolution_request': {
        rejectUnknownBridgeArgs(args, ['actor', 'requestId'], 'decline_evolution_request');
        return this.core.declineEvolutionRequest(asString(args, 'requestId'), evolutionActorFromArgs(args));
      }

      case 'list_evolution_requests': {
        rejectUnknownBridgeArgs(args, ['actor', 'status', 'limit'], 'list_evolution_requests');
        if (args.status !== undefined && !(EVOLUTION_REQUEST_STATUSES as readonly string[]).includes(args.status as string)) {
          throw new BridgeInputError('status is not a known EvolutionRequest status.');
        }
        if (args.limit !== undefined && (!Number.isInteger(args.limit) || (args.limit as number) < 1 || (args.limit as number) > 100)) {
          throw new BridgeInputError('limit must be an integer between 1 and 100.');
        }
        return this.core.listEvolutionRequests(evolutionActorFromArgs(args), {
          ...(args.status !== undefined ? { status: args.status as typeof EVOLUTION_REQUEST_STATUSES[number] } : {}),
          ...(args.limit !== undefined ? { limit: args.limit as number } : {}),
        });
      }

      case 'list_supervisor_events': {
        const queryKeys = Object.keys(args);
        const unknownKey = queryKeys.find((key) => key !== 'limit' && key !== 'kind' && key !== 'code');
        if (unknownKey !== undefined) throw new BridgeInputError(`Unknown supervisor query field: ${unknownKey}.`);
        if (args.limit !== undefined && (!Number.isInteger(args.limit) || (args.limit as number) < 1 || (args.limit as number) > 100)) {
          throw new BridgeInputError('limit must be an integer between 1 and 100.');
        }
        if (args.kind !== undefined && !isSupervisorEventKind(args.kind)) throw new BridgeInputError('kind is not a known supervisor event kind.');
        if (args.code !== undefined && (typeof args.code !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(args.code))) {
          throw new BridgeInputError('code must be a machine code (letters, digits, underscore, dot, colon, hyphen).');
        }
        return this.core.listSupervisorEvents({
          ...(args.limit !== undefined ? { limit: args.limit as number } : {}),
          ...(args.kind !== undefined ? { kind: args.kind } : {}),
          ...(args.code !== undefined ? { code: args.code as string } : {}),
        });
      }

      case 'summarize_supervisor_ledger': {
        if (Object.keys(args).length > 0) throw new BridgeInputError('summarize_supervisor_ledger takes no arguments.');
        return this.core.summarizeSupervisorLedger();
      }

      case 'follow_up_settings': {
        const sessionId = typeof args.sessionId === 'string' ? args.sessionId : undefined;
        return { ...this.core.getFollowUpSettings(), plans: this.core.listFollowUpPlans(sessionId) };
      }

      case 'set_follow_up_enabled':
        return { followUpsEnabled: await this.core.setFollowUpEnabled(args.enabled === true) };

      case 'create_follow_up':
        return this.core.createFollowUpPlan({
          sessionId: asString(args, 'sessionId'), content: asString(args, 'content'),
          dueAtUtc: asString(args, 'dueAtUtc'), expiresAtUtc: asString(args, 'expiresAtUtc'),
        });

      case 'cancel_follow_up': {
        const sessionId = typeof args.sessionId === 'string' ? args.sessionId : undefined;
        return this.core.cancelFollowUpPlan(asString(args, 'id'), sessionId);
      }

      case 'claim_due_follow_ups':
        return this.core.claimDueFollowUps(asString(args, 'sessionId'));

      case 'record_source':
        return this.core.recordSource(asRecord(args.source, 'source') as unknown as RecordSourceInput);

      case 'capture_snapshot': {
        const runId = typeof args.runId === 'string' && args.runId.length > 0
          ? args.runId
          : `bridge-run-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
        const cycle = args.cycle === 'small' || args.cycle === 'large' || args.cycle === 'manual'
          ? args.cycle
          : 'manual';
        const snapshot = await this.core.captureSnapshot({ runId, cycle });
        return {
          runId: snapshot.runId,
          cycle: snapshot.cycle,
          generatedAtUtc: snapshot.generatedAtUtc,
          snapshotHash: snapshot.snapshotHash,
          sourceIds: snapshot.sources.map((s) => s.id),
          itemIds: snapshot.items.map((i) => i.id),
        };
      }

      case 'commit_proposal':
        return { receipt: await this.core.commitProposal(args.proposal) };

      case 'search': {
        const query = typeof args.query === 'string' ? args.query : '';
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 10;
        const hits = this.core.search(query, limit);
        if (args.touch !== false && hits.length > 0) {
          await this.core.recordAccess(hits.map((h) => h.item.id), 'search', this.core.nowUtc());
        }
        return { hits };
      }

      case 'working_set':
        return this.core.getWorkingSet(typeof args.capacity === 'number' ? args.capacity : undefined);

      case 'working_rebalance':
        return this.core.rebalanceWorkingSet(
          args.apply === true,
          typeof args.capacity === 'number' ? args.capacity : undefined,
        );

      case 'working_capacity':
        return { capacity: await this.core.setWorkingCapacity(Number(args.capacity ?? 0)) };

      case 'flush_plan':
        return { plan: this.core.planFlush() };

      case 'flush':
        return this.core.applyFlush({
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          ...(args.apply === true ? { apply: true } : {}),
        });

      case 'auto_sink':
        return this.core.autoSink(asString(args, 'sessionId'));

      case 'backup_export':
        return { text: this.core.exportBackup() };

      case 'backup_import':
        return this.core.importBackup(asString(args, 'text'));

      case 'get_source': {
        const sourceId = asString(args, 'sourceId');
        return { source: this.core.readState().sources[sourceId] ?? null };
      }

      case 'list_archive': {
        const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 8;
        const records = this.conversation.archive.list()
          .filter((record) => (query ? record.rawText.toLowerCase().includes(query) : true))
          .sort((a, b) => b.recordedAtUtc.localeCompare(a.recordedAtUtc))
          .slice(0, limit);
        return { records, total: this.conversation.archive.count() };
      }

      case 'message_history_search': {
        const query = typeof args.query === 'string' ? args.query : '';
        const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 8;
        const limit = Math.max(1, Math.min(20, rawLimit));
        const allCurrent = this.conversation.archive.list();
        const q = query.trim().toLowerCase();
        const currentHits = (q === '' ? [...allCurrent] : allCurrent.filter((record) => record.rawText.toLowerCase().includes(q)))
          .sort((a, b) => b.recordedAtUtc.localeCompare(a.recordedAtUtc));
        const legacy = new LegacyMessageHistoryReader().search(query, limit);
        const merged = [...currentHits, ...legacy.records]
          .sort((a, b) => String(b.recordedAtUtc ?? '').localeCompare(String(a.recordedAtUtc ?? '')))
          .slice(0, limit);
        return {
          records: merged,
          total: allCurrent.length + legacy.total,
          scanned: allCurrent.length + legacy.scanned,
          expanded: legacy.expanded,
          truncated: legacy.truncated,
          legacy: {
            available: legacy.available,
            total: legacy.total,
            scanned: legacy.scanned,
            expanded: legacy.expanded,
            truncated: legacy.truncated,
            ...(legacy.error !== undefined ? { error: legacy.error } : {}),
          },
          verification: legacy.verification,
        };
      }

      case 'verify_message_chain':
        return new LegacyMessageHistoryReader().verifyChain();

      case 'prune_access_log':
        return this.core.pruneAccessLog(
          typeof args.keepDays === 'number' ? args.keepDays : 180,
          typeof args.keepPerMemory === 'number' ? args.keepPerMemory : 200,
        );

      case 'archive_read_after': {
        const cursor = typeof args.cursor === 'string' ? args.cursor : undefined;
        const limit = typeof args.limit === 'number' ? args.limit : 100;
        return this.conversation.archive.readAfter(cursor, limit);
      }

      case 'list_sources': {
        const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 8;
        const sources = Object.values(this.core.readState().sources)
          .filter((s) => (query ? s.rawText.toLowerCase().includes(query) : true))
          .sort((a, b) => b.recordedAtUtc.localeCompare(a.recordedAtUtc))
          .slice(0, limit);
        return { sources };
      }

      case 'persona_list':
        return { entries: listPersona(this.core.readState().personaEntries) };

      case 'persona_apply': {
        const request = asRecord(args.request, 'request') as unknown as Parameters<MemoryCore['applyPersonaChange']>[0];
        return this.core.applyPersonaChange(request);
      }

      case 'persona_seed': {
        if (!Array.isArray(args.seed)) throw new BridgeInputError('seed must be an array.');
        return { entries: await this.core.seedPersonaCore(args.seed as Parameters<MemoryCore['seedPersonaCore']>[0]) };
      }

      case 'list_items':
        return { items: Object.values(this.core.readState().items) };

      case 'promote_candidates': {
        const itemIds = asStringArray(args, 'itemIds');
        if (itemIds.length === 0 || itemIds.length > 100) {
          throw new BridgeInputError('itemIds must contain between 1 and 100 ids.');
        }
        const actor = typeof args.actor === 'string' && args.actor.trim()
          ? args.actor.trim().slice(0, 64)
          : 'owner';
        return this.core.promoteCandidatesToActive(itemIds, actor);
      }

      case 'list_confirmations':
        return { entries: this.core.listConfirmationQueue() };

      case 'get_confirmation_view': {
        const queueId = asString(args, 'queueId');
        return { view: this.core.getConfirmationView(queueId) ?? null };
      }

      case 'approve_confirmation': {
        const queueId = asString(args, 'queueId');
        const actor = asRecord(args.actor, 'actor') as unknown as ConfirmationActor;
        return this.core.approveConfirmation(queueId, actor);
      }

      case 'reject_confirmation': {
        const queueId = asString(args, 'queueId');
        const actor = asRecord(args.actor, 'actor') as unknown as ConfirmationActor;
        return this.core.rejectConfirmation(queueId, actor, typeof args.note === 'string' ? args.note : undefined);
      }

      case 'expire_confirmations':
        return { expiredQueueIds: await this.core.expirePendingConfirmations(
          typeof args.nowUtc === 'string' ? args.nowUtc : undefined,
        ) };

      case 'expire_hypotheses':
        return { expiredItemIds: await this.core.expireHypotheses(
          typeof args.nowUtc === 'string' ? args.nowUtc : undefined,
        ) };

      case 'dreaming_tick':
        return this.core.dreamingTick({
          ...(typeof args.intervalMinutes === 'number' ? { intervalMinutes: args.intervalMinutes } : {}),
          ...(args.force === true ? { force: true } : {}),
          ...(args.cycle === 'large' ? { cycle: 'large' as const } : {}),
          ...(typeof args.maxItems === 'number' ? { maxItems: args.maxItems } : {}),
          ...(typeof args.runId === 'string' ? { runId: args.runId } : {}),
        });

      case 'get_roleplay':
        return { active: this.core.isRoleplayActive(asString(args, 'sessionId')) };

      case 'set_roleplay':
        return this.core.setRoleplayActive(asString(args, 'sessionId'), args.active === true);

      case 'approve_confirmations': {
        const queueIds = asStringArray(args, 'queueIds');
        const actor = asRecord(args.actor, 'actor') as unknown as ConfirmationActor;
        return { results: await this.core.approveConfirmations(queueIds, actor) };
      }

      case 'request_false_positive_review':
        return this.core.requestFalsePositiveReview(
          asString(args, 'passageKey'),
          typeof args.note === 'string' ? args.note : '',
        );

      case 'list_leak_blocks': {
        const state = this.core.readState();
        const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
          ? Math.min(20, Math.max(1, Math.floor(args.limit)))
          : 10;
        return {
          blocks: state.leakBlockLog.slice(-limit).reverse().map((entry) => ({
            logId: entry.logId,
            timestampUtc: entry.timestampUtc,
            passageKey: entry.passageKey,
            action: entry.action,
            rule: entry.rule,
            reason: entry.reason,
            itemIds: entry.itemIds,
            count: state.leakBlockCounts[entry.passageKey] ?? 0,
          })),
        };
      }

      case 'legacy_search': {
        const reader = new LegacyHistoryReader();
        const query = asString(args, 'query');
        const limit = typeof args.limit === 'number' ? args.limit : 5;
        const ledger = reader.search(query, limit);
        const memoryCore = new LegacyMemoryCoreHistoryReader().search(query, limit);
        return {
          ...ledger,
          available: ledger.available || memoryCore.available,
          total: ledger.total + memoryCore.total,
          records: [...ledger.records, ...memoryCore.records],
          memoryCore: {
            available: memoryCore.available,
            readOnly: memoryCore.readOnly,
            total: memoryCore.total,
            ...(memoryCore.error !== undefined ? { error: memoryCore.error } : {}),
          },
        };
      }

      case 'suppress_topic':
        return this.core.suppressTopic({
          topicSlot: asString(args, 'topicSlot'),
          ...(typeof args.subject === 'string' ? { subject: args.subject } : {}),
        });

      case 'request_forget':
        return this.core.requestForget(asString(args, 'itemId'));

      case 'request_forget_by_content':
        return { requests: await this.core.requestForgetByContent(asString(args, 'content')) };

      case 'confirm_forget_request': {
        const actor = asRecord(args.actor, 'actor') as unknown as import('../core/types/forget-request.js').DeletionConfirmActor;
        return this.core.confirmForgetRequest(asString(args, 'requestId'), actor);
      }

      case 'list_deletion_requests':
        return { requests: this.core.listDeletionRequests() };

      case 'deny_item':
        return this.core.denyItem(asString(args, 'itemId'), typeof args.why === 'string' ? args.why : '');

      case 'lift_suppression':
        return { lifted: await this.core.liftSuppression(asString(args, 'suppressionId')) };

      case 'list_suppressions':
        return { suppressions: this.core.listSuppressionAuditView() };

      case 'get_rejections': {
        const all = this.core.getRejectionLog();
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 50;
        return { entries: all.slice(-limit) };
      }

      case 'commit_log':
        return this.core.getCommitLog(typeof args.limit === 'number' ? args.limit : undefined);

      case 'access_summary':
        return { entries: this.core.getAccessSummary(typeof args.limit === 'number' ? args.limit : undefined) };

      case 'self_check':
        return this.core.selfCheck();

      case 'egress': {
        const context = contextFromArgs(args, this.trustedModelEndpoints);
        const state = this.core.readState();
        let items = Object.values(state.items);
        if (Array.isArray(args.itemIds)) {
          // Keep the caller's ranking order: budget/slots must pick the top search hits,
          // not whatever order the state object happens to have.
          const byId = new Map(Object.values(state.items).map((item) => [item.id, item]));
          const seen = new Set<string>();
          const ordered = [];
          for (const value of args.itemIds) {
            if (typeof value !== 'string' || seen.has(value)) continue;
            const item = byId.get(value);
            if (item === undefined) continue;
            seen.add(value);
            ordered.push(item);
          }
          items = ordered;
        }
        const candidateOutput = typeof args.candidateOutput === 'string' ? args.candidateOutput : undefined;
        const result: EgressPipelineResult = await this.core.runEgress({
          items,
          context,
          ...(candidateOutput !== undefined ? { candidateOutput } : {}),
        });
        const speakerLabels = buildSpeakerLabels(result.allowedItems, state.sources);
        let finalResult = result;
        let injectionBudget: unknown;
        if (typeof args.maxChars === 'number' || typeof args.slots === 'number' || typeof args.cooldownMinutes === 'number') {
          const budgeted = await this.core.applyInjectionBudget(result, {
            ...(typeof args.slots === 'number' ? { slots: args.slots } : {}),
            ...(typeof args.maxChars === 'number' ? { maxChars: args.maxChars } : {}),
            ...(typeof args.cooldownMinutes === 'number' ? { cooldownMinutes: args.cooldownMinutes } : {}),
          }, args.recordInjection !== false, speakerLabels);
          finalResult = budgeted.result;
          injectionBudget = budgeted.stats;
        }
        return {
          ...finalResult,
          promptBlock: renderPromptMemoryBlock(finalResult, 80, speakerLabels),
          ...(injectionBudget !== undefined ? { injectionBudget } : {}),
        };
      }

      case 'retrieval_eval_cases': {
        const sample = typeof args.sample === 'number' && Number.isFinite(args.sample)
          ? Math.max(0, Math.trunc(args.sample)) : 30;
        const nowUtc = typeof args.nowUtc === 'string' && args.nowUtc.length > 0 ? args.nowUtc : this.core.nowUtc();
        return { cases: selectSelfEvalCases(Object.values(this.core.readState().items), { sample, nowUtc }) };
      }

      case 'state_fingerprint': {
        const sha256 = createHash('sha256').update(readFileSync(this.statePath)).digest('hex');
        return { sha256 };
      }

      default:
        throw new BridgeInputError(`Unknown bridge op: ${op}`);
    }
  }

  async handle(request: unknown): Promise<BridgeResponse> {
    const rawId = typeof request === 'object' && request !== null
      ? (request as { id?: unknown }).id
      : undefined;
    const id = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null;
    try {
      const record = asRecord(request, 'request');
      const op = asString(record, 'op');
      const args = record.args === undefined ? {} : asRecord(record.args, 'args');
      return { protocolVersion: BRIDGE_PROTOCOL_VERSION, id, ok: true, result: await this.dispatch(op, args) };
    } catch (error) {
      return {
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        id,
        ok: false,
        error: {
          code: typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : 'BRIDGE_ERROR',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }
}
