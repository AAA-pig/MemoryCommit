import type { ReasonCode } from '../types/constitution.js';
import type { SuppressionRecord, TombstoneRecord } from '../types/ledger-egress.js';
import type { MemoryItem } from '../types/source-item.js';
import { computeSaltedContentHash, normalizeSlot } from './fingerprint.js';

export interface TombstoneCheckInput {
  readonly subject: string;
  readonly topicSlot: string;
  readonly content: string;
  readonly contentHash?: string;
  readonly freshExplicitUserRestatement?: boolean;
  readonly sourceIds?: readonly string[];
  readonly itemIds?: readonly string[];
}

export interface TombstoneCheckResult {
  readonly blocked: boolean;
  readonly reasonCode?: ReasonCode;
  readonly reasonSummary?: string;
  readonly matchedTombstoneIds?: readonly string[];
  readonly routeToOwnerConfirmation?: boolean;
  readonly ownerPrompt?: string;
  readonly auditEvent?: string;
}

export interface TombstoneCheckOptions {
  readonly salt: string;
  readonly nowUtc?: string;
}

export function isTombstoneActive(record: TombstoneRecord, nowUtc: string): boolean {
  return record.retainUntilUtc > nowUtc;
}

function sameSlot(a: string | undefined, b: string): boolean {
  return a !== undefined && normalizeSlot(a) === normalizeSlot(b);
}

function suppressionMatches(
  rule: SuppressionRecord,
  input: TombstoneCheckInput,
  contentHash: string,
): boolean {
  if (!rule.active) return false;
  if (rule.scope === 'content_hash') return rule.saltedContentHash === contentHash;
  if (rule.scope === 'subject') return sameSlot(rule.subject, input.subject);
  if (rule.scope === 'topic_slot') {
    return sameSlot(rule.topicSlot, input.topicSlot) && (rule.subject === undefined || sameSlot(rule.subject, input.subject));
  }
  if (rule.scope === 'subject_topic') {
    return sameSlot(rule.subject, input.subject) && sameSlot(rule.topicSlot, input.topicSlot);
  }
  if (rule.scope === 'item') return (input.itemIds ?? []).includes(rule.itemId ?? '');
  if (rule.scope === 'source') return (input.sourceIds ?? []).includes(rule.sourceId ?? '');
  return false;
}

/**
 * The single tombstone/suppression gate shared by live commits, imports and
 * backup replay. A fresh explicit restatement is never auto-committed: it is
 * routed to an abstracted owner confirmation prompt instead.
 */
export function checkTombstones(
  input: TombstoneCheckInput,
  tombstones: readonly TombstoneRecord[],
  suppressions: readonly SuppressionRecord[],
  options: TombstoneCheckOptions,
): TombstoneCheckResult {
  const contentHash = input.contentHash ?? computeSaltedContentHash(input.content, options.salt);
  const matched: string[] = [];
  let exactHit = false;

  for (const tomb of tombstones) {
    if (options.nowUtc && !isTombstoneActive(tomb, options.nowUtc)) continue;
    if (tomb.saltedContentHash && tomb.saltedContentHash === contentHash) {
      matched.push(tomb.tombstoneId);
      exactHit = true;
      continue;
    }
    if (
      (tomb.scope === 'topic_slot' || (tomb.subject !== undefined && tomb.topicSlot !== undefined)) &&
      tomb.topicSlot !== undefined &&
      sameSlot(tomb.topicSlot, input.topicSlot) &&
      (tomb.subject === undefined || sameSlot(tomb.subject, input.subject))
    ) {
      matched.push(tomb.tombstoneId);
    }
  }
  for (const rule of suppressions) {
    if (suppressionMatches(rule, input, contentHash)) {
      matched.push(rule.suppressionId);
      if (rule.scope === 'content_hash') exactHit = true;
    }
  }

  if (matched.length === 0) {
    return { blocked: false };
  }

  if (input.freshExplicitUserRestatement) {
    return {
      blocked: true,
      reasonCode: 'BLOCKED_RESURRECTION',
      reasonSummary:
        'A prior deletion, denial or topic suppression matched; a fresh explicit restatement requires abstracted owner confirmation.',
      matchedTombstoneIds: matched,
      routeToOwnerConfirmation: true,
      ownerPrompt:
        'You previously asked me not to remember something in this area. Do you want me to remember it again now? (I will not repeat the content here.)',
    };
  }

  const reasonCode: ReasonCode = exactHit ? 'TOMBSTONE_HIT' : 'BLOCKED_RESURRECTION';
  const reasonSummary = exactHit
    ? 'Proposal content matches an active tombstone fingerprint for a deleted or denied memory.'
    : 'Proposal falls in a suppressed subject/topic slot and is blocked to prevent paraphrased resurrection.';
  return {
    blocked: true,
    reasonCode,
    reasonSummary,
    matchedTombstoneIds: matched,
    ...(reasonCode === 'BLOCKED_RESURRECTION' ? { auditEvent: 'blocked_resurrection' } : {}),
  };
}

export function makeTombstoneFromContent(params: {
  readonly tombstoneId: string;
  readonly content: string;
  readonly salt: string;
  readonly originReason: NonNullable<TombstoneRecord['originReason']>;
  readonly createdAtUtc: string;
  readonly retainUntilUtc: string;
  readonly subject?: string;
  readonly topicSlot?: string;
  readonly scope?: TombstoneRecord['scope'];
}): TombstoneRecord {
  return {
    tombstoneId: params.tombstoneId,
    scope: params.scope ?? 'item',
    saltedContentHash: computeSaltedContentHash(params.content, params.salt),
    ...(params.subject !== undefined ? { subject: params.subject } : {}),
    ...(params.topicSlot !== undefined ? { topicSlot: params.topicSlot } : {}),
    originReason: params.originReason,
    createdAtUtc: params.createdAtUtc,
    retainUntilUtc: params.retainUntilUtc,
  };
}

/**
 * Minimal tombstone left after a confirmed owner deletion. It intentionally
 * contains only the salted content fingerprint and topic slot (plus audit
 * bookkeeping); it never stores raw content, subject, or a free-text reason.
 */
export function makeMinimalDeletionTombstone(params: {
  readonly tombstoneId: string;
  readonly content: string;
  readonly topicSlot: string;
  readonly salt: string;
  readonly createdAtUtc: string;
  readonly retainUntilUtc: string;
}): TombstoneRecord {
  return {
    tombstoneId: params.tombstoneId,
    scope: 'topic_slot',
    saltedContentHash: computeSaltedContentHash(params.content, params.salt),
    topicSlot: params.topicSlot,
    createdAtUtc: params.createdAtUtc,
    retainUntilUtc: params.retainUntilUtc,
  };
}

export class ReplayGateError extends Error {
  constructor() {
    super('Tombstone replay has not completed; writes and memory injection are disabled.');
    this.name = 'ReplayGateError';
  }
}

/** In-memory gate for the "replay tombstones before admitting anything" rule. */
export class TombstoneReplayGate {
  private complete = false;

  get replayComplete(): boolean {
    return this.complete;
  }

  beginReplay(): void {
    this.complete = false;
  }

  markReplayComplete(): void {
    this.complete = true;
  }

  assertReplayComplete(): void {
    if (!this.complete) throw new ReplayGateError();
  }
}

export function isItemSuppressedByRules(
  item: MemoryItem,
  suppressions: readonly SuppressionRecord[],
  salt: string,
): boolean {
  const contentHash = computeSaltedContentHash(item.content, salt);
  return suppressions.some((rule) =>
    suppressionMatches(
      rule,
      {
        subject: item.subject,
        topicSlot: item.topicSlot,
        content: item.content,
        sourceIds: item.supportingSourceIds,
        itemIds: [item.id],
      },
      contentHash,
    ),
  );
}
