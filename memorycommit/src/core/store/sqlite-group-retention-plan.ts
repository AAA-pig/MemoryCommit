import type { ConversationSessionState } from '../types/conversation.js';
import type { EvidenceSpan } from '../types/source-item.js';

export const GROUP_RAW_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const GROUP_SESSION_MARKER = 'GroupMessage';
export const GROUP_SESSION_PREFIX_MARKERS = [
  'group:',
  'group_',
  'chatroom:',
  'guild_channel:',
] as const;

export type GroupRetentionChannel = 'group' | 'non_group';

/**
 * Classifies session channels while preserving AstrBotAdapter.isGroup parity
 * (`GroupMessage`) and covering explicit non-standard group session prefixes.
 */
export function classifyGroupRetentionChannel(
  sessionId: string,
  channelHint?: GroupRetentionChannel,
): GroupRetentionChannel {
  if (channelHint === 'group' || channelHint === 'non_group') {
    return channelHint;
  }
  const normalized = sessionId.trim();
  if (normalized.includes(GROUP_SESSION_MARKER)) {
    return 'group';
  }
  const lower = normalized.toLowerCase();
  if (GROUP_SESSION_PREFIX_MARKERS.some((prefix) => lower.startsWith(prefix))) {
    return 'group';
  }
  return 'non_group';
}

export type GroupRetentionErrorCode =
  | 'INVALID_NOW_UTC'
  | 'INVALID_SEQUENCE'
  | 'DUPLICATE_SEQUENCE'
  | 'DUPLICATE_RECORD_ID'
  | 'INVALID_RECORD'
  | 'INVALID_RECORDED_AT'
  | 'INVALID_OPT_OUT'
  | 'EXCERPT_SOURCE_MISMATCH'
  | 'EXCERPT_NON_INTEGER_OFFSET'
  | 'EXCERPT_NEGATIVE_START'
  | 'EXCERPT_EMPTY_RANGE'
  | 'EXCERPT_OUT_OF_RANGE'
  | 'EXCERPT_EMPTY_QUOTE'
  | 'EXCERPT_NOT_EXACT_SLICE';

export class GroupRetentionPlanError extends Error {
  constructor(readonly code: GroupRetentionErrorCode) {
    super(`Group retention plan rejected: ${code}`);
    this.name = 'GroupRetentionPlanError';
  }
}

export interface GroupRetentionArchiveRecord {
  readonly seq: number;
  readonly id: string;
  readonly sessionId: string;
  readonly speaker: string;
  readonly role: 'user' | 'assistant';
  readonly messageId?: string;
  readonly recordedAtUtc: string;
  readonly rawText: string;
}

export interface GroupOptOutKey {
  readonly sessionId: string;
  readonly participantId: string;
}

export interface ValidatedArchiveExcerpt {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly quotedText: string;
}

export interface GroupRetentionAudit {
  readonly consideredArchiveRecords: number;
  readonly nonGroupArchiveRecords: number;
  readonly groupArchiveRecords: number;
  readonly activeGroupArchiveRecords: number;
  readonly expiredGroupArchiveRecords: number;
  readonly optedOutArchiveRecords: number;
  readonly excerptOnlyArchiveRecords: number;
  readonly expiredUnreferencedArchiveRecords: number;
  readonly retainedExcerpts: number;
}

export type GroupRetentionDeleteReason = 'expired_unreferenced' | 'opted_out';

export interface GroupRetentionExcerptOnly {
  readonly seq: number;
  readonly expiresAtUtc: string;
  readonly excerpts: readonly ValidatedArchiveExcerpt[];
}

export interface GroupRetentionDelete {
  readonly seq: number;
  readonly expiresAtUtc: string;
  readonly reason: GroupRetentionDeleteReason;
}

export interface GroupRetentionPlan {
  readonly audit: GroupRetentionAudit;
  readonly keepFullSeqs: readonly number[];
  readonly excerptOnly: readonly GroupRetentionExcerptOnly[];
  readonly delete: readonly GroupRetentionDelete[];
}

export interface PlanGroupRetentionInput {
  readonly records: readonly GroupRetentionArchiveRecord[];
  readonly evidenceSpans: readonly EvidenceSpan[];
  readonly groupOptouts: readonly GroupOptOutKey[];
  readonly nowUtc: string;
}

function optOutKey(optOut: GroupOptOutKey): string {
  return JSON.stringify([optOut.sessionId, optOut.participantId]);
}

/** Union is monotonic: duplicate keys collapse, no input key is ever discarded. */
export function unionGroupOptOuts(...lists: readonly (readonly GroupOptOutKey[])[]): GroupOptOutKey[] {
  const merged = new Map<string, GroupOptOutKey>();
  for (const list of lists) {
    for (const optOut of list) {
      if (typeof optOut.sessionId !== 'string' || optOut.sessionId.length === 0
        || typeof optOut.participantId !== 'string' || optOut.participantId.length === 0) {
        throw new GroupRetentionPlanError('INVALID_OPT_OUT');
      }
      const key = optOutKey(optOut);
      if (!merged.has(key)) merged.set(key, { sessionId: optOut.sessionId, participantId: optOut.participantId });
    }
  }
  return [...merged.values()].sort((a, b) => optOutKey(a).localeCompare(optOutKey(b)));
}

export function isGroupIngestionOptedOut(
  sessionId: string,
  participantId: string,
  optOuts: readonly GroupOptOutKey[],
): boolean {
  const key = optOutKey({ sessionId, participantId });
  return unionGroupOptOuts(optOuts).some((entry) => optOutKey(entry) === key);
}

export function groupRawExpiresAtUtc(recordedAtUtc: string): string {
  const parsed = Date.parse(recordedAtUtc);
  if (!Number.isFinite(parsed)) throw new GroupRetentionPlanError('INVALID_RECORDED_AT');
  return new Date(parsed + GROUP_RAW_RETENTION_MS).toISOString();
}

/**
 * Bound to evidence-guard.ts / schema-guard.ts: offsets are JavaScript UTF-16
 * code-unit indices, [startOffset, endOffset) is non-empty, and quotedText is
 * exactly rawText.slice(start, end). No trimming, normalizing or context is allowed.
 */
export function validateArchiveExcerptSpan(
  record: Pick<GroupRetentionArchiveRecord, 'id' | 'rawText'>,
  span: EvidenceSpan,
): ValidatedArchiveExcerpt {
  if (span.sourceId !== record.id) throw new GroupRetentionPlanError('EXCERPT_SOURCE_MISMATCH');
  if (!Number.isInteger(span.startOffset) || !Number.isInteger(span.endOffset)) throw new GroupRetentionPlanError('EXCERPT_NON_INTEGER_OFFSET');
  if (span.startOffset < 0) throw new GroupRetentionPlanError('EXCERPT_NEGATIVE_START');
  if (span.endOffset <= span.startOffset) throw new GroupRetentionPlanError('EXCERPT_EMPTY_RANGE');
  if (span.endOffset > record.rawText.length) throw new GroupRetentionPlanError('EXCERPT_OUT_OF_RANGE');
  if (typeof span.quotedText !== 'string' || span.quotedText.length === 0) throw new GroupRetentionPlanError('EXCERPT_EMPTY_QUOTE');
  if (record.rawText.slice(span.startOffset, span.endOffset) !== span.quotedText) throw new GroupRetentionPlanError('EXCERPT_NOT_EXACT_SLICE');
  return { startOffset: span.startOffset, endOffset: span.endOffset, quotedText: span.quotedText };
}

export function planGroupRetention(input: PlanGroupRetentionInput): GroupRetentionPlan {
  const nowMs = Date.parse(input.nowUtc);
  if (!Number.isFinite(nowMs)) throw new GroupRetentionPlanError('INVALID_NOW_UTC');
  const optOutKeys = new Set(unionGroupOptOuts(input.groupOptouts).map(optOutKey));
  const evidenceBySource = new Map<string, EvidenceSpan[]>();
  for (const span of input.evidenceSpans) {
    const existing = evidenceBySource.get(span.sourceId);
    if (existing === undefined) evidenceBySource.set(span.sourceId, [span]);
    else existing.push(span);
  }

  const keepFullSeqs: number[] = [];
  const excerptOnly: GroupRetentionExcerptOnly[] = [];
  const deleteRows: GroupRetentionDelete[] = [];
  const seenSeq = new Set<number>();
  const seenIds = new Set<string>();
  let nonGroupArchiveRecords = 0;
  let groupArchiveRecords = 0;
  let activeGroupArchiveRecords = 0;
  let expiredGroupArchiveRecords = 0;
  let optedOutArchiveRecords = 0;
  let excerptOnlyArchiveRecords = 0;
  let expiredUnreferencedArchiveRecords = 0;
  let retainedExcerpts = 0;

  for (const record of [...input.records].sort((a, b) => a.seq - b.seq)) {
    if (!Number.isSafeInteger(record.seq) || record.seq < 1) throw new GroupRetentionPlanError('INVALID_SEQUENCE');
    if (seenSeq.has(record.seq)) throw new GroupRetentionPlanError('DUPLICATE_SEQUENCE');
    seenSeq.add(record.seq);
    if (typeof record.id !== 'string' || record.id.length === 0 || seenIds.has(record.id)) throw new GroupRetentionPlanError('DUPLICATE_RECORD_ID');
    seenIds.add(record.id);
    if (typeof record.sessionId !== 'string' || record.sessionId.length === 0 || typeof record.speaker !== 'string' || record.speaker.length === 0
      || (record.role !== 'user' && record.role !== 'assistant') || typeof record.rawText !== 'string' || record.rawText.length === 0
      || !Number.isFinite(Date.parse(record.recordedAtUtc))) {
      throw new GroupRetentionPlanError('INVALID_RECORD');
    }
    if (classifyGroupRetentionChannel(record.sessionId) !== 'group') {
      nonGroupArchiveRecords += 1;
      keepFullSeqs.push(record.seq);
      continue;
    }
    groupArchiveRecords += 1;
    const expiresAtUtc = groupRawExpiresAtUtc(record.recordedAtUtc);
    if (optOutKeys.has(optOutKey({ sessionId: record.sessionId, participantId: record.speaker }))) {
      optedOutArchiveRecords += 1;
      deleteRows.push({ seq: record.seq, expiresAtUtc, reason: 'opted_out' });
      continue;
    }
    if (nowMs < Date.parse(expiresAtUtc)) {
      activeGroupArchiveRecords += 1;
      keepFullSeqs.push(record.seq);
      continue;
    }
    expiredGroupArchiveRecords += 1;
    const spans = evidenceBySource.get(record.id) ?? [];
    if (spans.length === 0) {
      expiredUnreferencedArchiveRecords += 1;
      deleteRows.push({ seq: record.seq, expiresAtUtc, reason: 'expired_unreferenced' });
      continue;
    }
    const unique = new Map<string, ValidatedArchiveExcerpt>();
    for (const span of spans) {
      const excerpt = validateArchiveExcerptSpan(record, span);
      unique.set(`${excerpt.startOffset}:${excerpt.endOffset}`, excerpt);
    }
    const excerpts = [...unique.values()].sort((a, b) => a.startOffset - b.startOffset);
    excerptOnlyArchiveRecords += 1;
    retainedExcerpts += excerpts.length;
    excerptOnly.push({ seq: record.seq, expiresAtUtc, excerpts });
  }

  return {
    audit: {
      consideredArchiveRecords: input.records.length,
      nonGroupArchiveRecords,
      groupArchiveRecords,
      activeGroupArchiveRecords,
      expiredGroupArchiveRecords,
      optedOutArchiveRecords,
      excerptOnlyArchiveRecords,
      expiredUnreferencedArchiveRecords,
      retainedExcerpts,
    },
    keepFullSeqs,
    excerptOnly,
    delete: deleteRows,
  };
}

export interface GroupConversationSessionAudit {
  readonly groupSessionsSeen: number;
  readonly groupSummariesDropped: number;
}

export interface GroupConversationSessionPlan {
  readonly sessions: Record<string, ConversationSessionState>;
  readonly audit: GroupConversationSessionAudit;
}

/** Group summaries are never migrated: only their integer count is recorded. */
export function planGroupConversationSessions(
  sessions: Readonly<Record<string, ConversationSessionState>>,
): GroupConversationSessionPlan {
  const planned: Record<string, ConversationSessionState> = {};
  let groupSessionsSeen = 0;
  let groupSummariesDropped = 0;
  for (const [sessionId, session] of Object.entries(sessions)) {
    if (classifyGroupRetentionChannel(sessionId) !== 'group') {
      planned[sessionId] = session;
      continue;
    }
    groupSessionsSeen += 1;
    if (session.summary !== undefined) groupSummariesDropped += 1;
    const { summary: _dropSummary, ...withoutSummary } = session;
    planned[sessionId] = withoutSummary;
  }
  return { sessions: planned, audit: { groupSessionsSeen, groupSummariesDropped } };
}
