import { randomUUID } from 'node:crypto';
import type { CommitReceipt } from '../../core/types/proposal-receipt.js';
import type { ConversationMessage, ConversationSessionState, SessionSummary } from '../../core/types/conversation.js';
import type { EgressContext } from '../../core/types/ledger-egress.js';
import { materializeMemorySource } from '../../core/memory-core.js';
import type { MemoryCore, RecordSourceInput } from '../../core/memory-core.js';
import { ConversationArchive } from '../../core/archive/conversation-archive.js';
import type { EgressPipelineResult } from '../../core/gate-egress/egress-pipeline.js';
import { buildSpeakerLabels, renderPromptMemoryBlock } from '../../core/gate-egress/egress-pipeline.js';
import { isRestrictedAudience } from '../../core/gate-egress/audience-policy.js';
import { DEFAULT_INJECT_SLOTS, type InjectionBudgetOptions, type InjectionBudgetStats } from '../../core/gate-egress/injection-budget.js';
import { buildSlidingWindow, type SlidingWindowResult } from './sliding-window.js';
import { assembleConversationContext, type ContextSection } from './context-builder.js';

export const DEFAULT_CONTEXT_TOKEN_BUDGET = 4096;
export const DEFAULT_RETRIEVAL_LIMIT = 5;
export type RetrievalRoute = 'search' | 'activate' | 'fallback' | 'fallback_blocked' | 'none';

export interface ConversationRequestInput {
  readonly sessionId: string;
  readonly text: string;
  readonly source?: RecordSourceInput | null;
  readonly egressContext: EgressContext;
  /** Prior OpenAI-format conversation messages; the current user message is separate. */
  readonly history?: readonly ConversationMessage[];
  /** Budget for the recent-message window only (system instructions are outside it). */
  readonly contextTokenBudget?: number;
  readonly retrievalLimit?: number;
  readonly injection?: Partial<InjectionBudgetOptions>;
  readonly messageId?: string;
}

export interface ConversationRequestResult {
  readonly sourceId?: string;
  readonly replayedSource: boolean;
  readonly promptBlock: string;
  readonly sessionSummaryBlock?: string;
  readonly window: SlidingWindowResult;
  readonly contextSections: readonly ContextSection[];
  readonly retrieval: {
    readonly queryUsed: boolean;
    readonly route: RetrievalRoute;
    readonly hitCount: number;
    readonly withheldItemIds: readonly string[];
    readonly selectedIds: readonly string[];
  };
  readonly egress: EgressPipelineResult;
  readonly injectionBudget?: InjectionBudgetStats;
  readonly guardActive: boolean;
}

export interface ConversationResponseInput {
  readonly sessionId: string;
  readonly text: string;
  /** Source template from the platform adapter; rawText is replaced by the gated text. */
  readonly source?: RecordSourceInput | null;
}

export interface ConversationResponseResult {
  readonly text: string;
  readonly blocked: boolean;
  readonly degraded: boolean;
  readonly sourceId?: string;
  readonly replayedSource: boolean;
  readonly passageKey?: string;
}

export interface UserMessageProposalInput {
  readonly sessionId: string;
  readonly text: string;
  readonly messageId?: string;
  readonly quote: string;
  readonly content: string;
  readonly candidateKind: string;
  readonly topicSlot: string;
  readonly reason?: string;
  readonly nominateForConfirm?: boolean;
  readonly importanceHint?: number;
}

export type UserMessageProposalResult =
  | { readonly ok: true; readonly receipt: CommitReceipt }
  | { readonly ok: false; readonly error: string };

export interface SessionSummaryInput {
  readonly sessionId: string;
  readonly content: string;
  readonly throughMessageId?: string;
  readonly writtenBy?: SessionSummary['writtenBy'];
}

function clampLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_RETRIEVAL_LIMIT;
  return Math.max(1, Math.min(20, Math.trunc(value)));
}

function clampBudget(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return DEFAULT_CONTEXT_TOKEN_BUDGET;
  return Math.max(16, Math.trunc(value));
}

/**
 * TypeScript conversation application runtime: request context, sliding
 * window, Active Memory retrieval/egress, response-side leak check, and
 * user-message-bound proposal construction all stay on this side of the
 * Python platform adapter.
 */
export class ConversationRuntime {
  constructor(
    private readonly core: MemoryCore,
    readonly archive: ConversationArchive = new ConversationArchive(),
  ) {}

  private recordSourceOnce(source: RecordSourceInput, messageId?: string): { sourceId: string; replayed: boolean } {
    const id = source.id ?? `archive-${randomUUID()}`;
    const recordedAtUtc = source.recordedAtUtc ?? this.core.nowUtc();
    const normalized = materializeMemorySource(source, id, recordedAtUtc);
    const archived = this.archive.append(normalized, messageId);
    return { sourceId: archived.record.id, replayed: !archived.appended };
  }

  async prepareRequest(input: ConversationRequestInput): Promise<ConversationRequestResult> {
    const tokenBudget = clampBudget(input.contextTokenBudget);
    let sourceId: string | undefined;
    let replayedSource = false;
    if (input.source !== null && input.source !== undefined) {
      const recorded = this.recordSourceOnce({ ...input.source, sessionId: input.sessionId }, input.messageId);
      sourceId = recorded.sourceId;
      replayedSource = recorded.replayed;
    }
    const window = buildSlidingWindow(input.history ?? [], { tokenBudget });
    const query = input.text.trim();
    const maxHits = clampLimit(input.retrievalLimit);
    const injectionSlots = Number.isFinite(input.injection?.slots)
      ? Math.max(1, Math.trunc(input.injection?.slots as number))
      : DEFAULT_INJECT_SLOTS;
    let hits = query.length > 0 ? this.core.searchForInjection(query, maxHits) : [];
    let route: RetrievalRoute = hits.length > 0 ? 'search' : 'none';
    if (route === 'none') {
      const candidatePool = Math.max(20, maxHits * 4);
      const activated = this.core.searchForActivation(candidatePool);
      if (query.length > 0) {
        hits = activated.map((hit) => ({ ...hit, match: 'fallback' as const }));
        route = hits.length > 0 ? 'fallback' : 'fallback_blocked';
      } else if (activated.length > 0) {
        hits = activated;
        route = 'activate';
      }
    }
    const candidates = hits.map((hit) => hit.item);
    const egressed = await this.core.runEgress({ items: candidates, context: input.egressContext });
    const speakerLabels = buildSpeakerLabels(egressed.allowedItems, this.core.readState().sources);
    const injection = route === 'fallback'
      ? { ...(input.injection ?? {}), slots: Math.max(1, Math.floor(injectionSlots / 2)) }
      : (input.injection ?? {});
    const budgeted = await this.core.applyInjectionBudget(egressed, injection, true, speakerLabels);
    const egress = budgeted.result;
    if (route === 'fallback' && budgeted.stats.selected === 0) route = 'fallback_blocked';
    else if (route === 'activate' && budgeted.stats.selected === 0) route = 'none';
    const promptBlock = renderPromptMemoryBlock(egress, 80, speakerLabels);
    const withheld = egress.withheldItemIds ?? [];
    const guardActive = isRestrictedAudience(input.egressContext) && withheld.length > 0;
    const now = this.core.nowUtc();
    if (budgeted.selectedIds.length > 0 && (route === 'search' || route === 'activate' || route === 'fallback')) {
      await this.core.recordAccess(budgeted.selectedIds, route, now);
    }
    await this.core.store.transact((draft) => {
      const previous = draft.conversationSessions[input.sessionId];
      const next: ConversationSessionState = {
        sessionId: input.sessionId,
        updatedAtUtc: now,
        lastUserText: input.text,
        ...(previous?.summary !== undefined ? { summary: previous.summary } : {}),
        ...(sourceId !== undefined ? { lastUserSourceId: sourceId } : {}),
        ...(input.messageId !== undefined ? { lastUserMessageId: input.messageId } : {}),
        ...(guardActive ? { pendingEgressGuard: { context: input.egressContext, withheldItemIds: withheld } } : {}),
      };
      draft.conversationSessions[input.sessionId] = next;
    });
    const summary = this.core.readState().conversationSessions[input.sessionId]?.summary;
    const sessionSummaryBlock = summary === undefined
      ? undefined
      : `[session summary, session-scoped context — not a verified memory]\n${summary.content}`;
    const contextSections = assembleConversationContext({
      systemInstructions: '',
      ...(sessionSummaryBlock !== undefined ? { sessionSummary: sessionSummaryBlock } : {}),
      window: window.messages,
      activeMemoryBlock: promptBlock,
      currentUserMessage: input.text,
    }).sections;
    return {
      ...(sourceId !== undefined ? { sourceId } : {}),
      replayedSource,
      promptBlock,
      ...(sessionSummaryBlock !== undefined ? { sessionSummaryBlock } : {}),
      window,
      contextSections,
      retrieval: {
        queryUsed: query.length > 0,
        route,
        hitCount: hits.length,
        withheldItemIds: withheld,
        selectedIds: budgeted.selectedIds,
      },
      egress,
      ...(budgeted.stats.selected > 0 ? { injectionBudget: budgeted.stats } : {}),
      guardActive,
    };
  }

  async completeResponse(input: ConversationResponseInput): Promise<ConversationResponseResult> {
    const state = this.core.readState();
    const session = state.conversationSessions[input.sessionId];
    let text = input.text;
    let blocked = false;
    let degraded = false;
    let passageKey: string | undefined;
    const pending = session?.pendingEgressGuard;
    if (pending !== undefined && pending.withheldItemIds.length > 0) {
      const items = pending.withheldItemIds
        .map((id) => state.items[id])
        .filter((item): item is NonNullable<typeof item> => item !== undefined);
      const check = await this.core.runEgress({ items, context: pending.context, candidateOutput: text });
      degraded = check.degraded === true;
      if (check.candidateAllowed === false || check.candidateBlocked === true) {
        blocked = true;
        passageKey = check.passageKey;
        text = check.safeResponse ?? '我现在不方便回答这个问题。';
      }
    }
    let sourceId: string | undefined;
    let replayedSource = false;
    if (input.source !== null && input.source !== undefined) {
      const recorded = this.recordSourceOnce({ ...input.source, rawText: text, sessionId: input.sessionId });
      sourceId = recorded.sourceId;
      replayedSource = recorded.replayed;
    }
    await this.core.store.transact((draft) => {
      const current = draft.conversationSessions[input.sessionId];
      if (current === undefined) return;
      const { pendingEgressGuard: _guard, ...rest } = current;
      draft.conversationSessions[input.sessionId] = { ...rest, updatedAtUtc: this.core.nowUtc() };
    });
    return {
      text,
      blocked,
      degraded,
      ...(sourceId !== undefined ? { sourceId } : {}),
      replayedSource,
      ...(passageKey !== undefined ? { passageKey } : {}),
    };
  }

  async proposeFromUserMessage(input: UserMessageProposalInput): Promise<UserMessageProposalResult> {
    const session = this.core.readState().conversationSessions[input.sessionId];
    const content = input.content.trim();
    if (content.length === 0) return { ok: false, error: 'memory_propose 需要非空 content。' };
    if (session?.lastUserSourceId === undefined) {
      return { ok: false, error: '没有当前消息的 Source（需要先经过 on_llm_request），无法提案。' };
    }
    if (input.messageId !== undefined && session.lastUserMessageId !== undefined && input.messageId !== session.lastUserMessageId) {
      return { ok: false, error: '当前消息与证据 Source 不一致（旧消息或并发串线），请重新发起本轮提问。' };
    }
    const archived = this.archive.get(session.lastUserSourceId);
    if (archived === undefined) return { ok: false, error: '当前 Source 不存在，请重新发起本轮提问。' };
    if (input.text.trim().length > 0 && input.text.trim() !== archived.rawText.trim()) {
      return { ok: false, error: '当前消息正文与证据 Source 不一致，请重新发起本轮提问。' };
    }
    const quote = input.quote;
    if (typeof quote !== 'string' || quote.length === 0) {
      return { ok: false, error: 'memory_propose 需要 quote：请引用当前消息中支持该提案的原文逐字片段。' };
    }
    const quotePos = archived.rawText.indexOf(quote);
    if (quotePos < 0) return { ok: false, error: 'quote 不是当前 Source 原文的逐字子串，请重新引用。' };
    let source = this.core.readState().sources[archived.id];
    if (source === undefined) {
      source = await this.core.recordSource({
        id: archived.id,
        sessionId: archived.sessionId,
        speaker: archived.speaker,
        audience: archived.audience,
        rawText: archived.rawText,
        frame: archived.frame,
        isRoleplaySegment: archived.isRoleplaySegment,
        ...(archived.speakerName !== undefined ? { speakerName: archived.speakerName } : {}),
        validTimeUtc: archived.validTimeUtc,
        timeQuality: archived.timeQuality,
        recordedAtUtc: archived.recordedAtUtc,
        provenance: archived.provenance,
        ...(archived.confirmedFromSourceId !== undefined ? { confirmedFromSourceId: archived.confirmedFromSourceId } : {}),
        ...(archived.annotationNote !== undefined ? { annotationNote: archived.annotationNote } : {}),
      });
    }
    const runId = `runtime-${randomUUID()}`;
    const snapshot = await this.core.captureSnapshot({ runId, cycle: 'manual' });
    const receipt = await this.core.commitProposal({
      runId,
      actorId: 'astrbot-model',
      actorType: 'model',
      inputSnapshotHash: snapshot.snapshotHash,
      candidateKind: input.candidateKind,
      subject: source.speaker || 'user',
      topicSlot: input.topicSlot || 'general',
      content,
      evidenceSpans: [{
        sourceId: source.id,
        startOffset: quotePos,
        endOffset: quotePos + quote.length,
        quotedText: quote,
      }],
      reason: input.reason || 'model proposed through AstrBot memory_propose',
      ...(input.nominateForConfirm === true ? { nominateForConfirm: true } : {}),
      ...(input.importanceHint !== undefined ? { importanceHint: input.importanceHint } : {}),
      ...(source.validTimeUtc !== null ? { validFromUtc: source.validTimeUtc } : {}),
      timeQuality: source.timeQuality,
    });
    return { ok: true, receipt };
  }

  async setSessionSummary(input: SessionSummaryInput): Promise<SessionSummary> {
    const content = input.content.trim();
    if (content.length === 0) throw new Error('Session summary content must be non-empty.');
    const now = this.core.nowUtc();
    const summary: SessionSummary = {
      sessionId: input.sessionId,
      content,
      updatedAtUtc: now,
      ...(input.throughMessageId !== undefined ? { throughMessageId: input.throughMessageId } : {}),
      writtenBy: input.writtenBy ?? 'owner',
    };
    await this.core.store.transact((draft) => {
      const previous = draft.conversationSessions[input.sessionId];
      draft.conversationSessions[input.sessionId] = {
        ...(previous ?? { sessionId: input.sessionId, updatedAtUtc: now }),
        updatedAtUtc: now,
        summary,
      };
    });
    return summary;
  }

  getSessionSummary(sessionId: string): SessionSummary | undefined {
    return this.core.readState().conversationSessions[sessionId]?.summary;
  }
}
