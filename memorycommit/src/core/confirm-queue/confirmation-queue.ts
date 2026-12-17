import type { HighImpactDomain, ReasonCode } from '../types/constitution.js';
import type { MemoryProposal } from '../types/proposal-receipt.js';
import type { EvidenceSpan } from '../types/source-item.js';

export type ConfirmationQueueKind =
  | 'confirmation'
  | 'high_impact_confirmation'
  | 'resurrection_review'
  | 'false_positive_review';

export type ConfirmationStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface ConfirmationQueueEntry {
  readonly id: string;
  readonly kind: ConfirmationQueueKind;
  readonly proposalId: string;
  readonly proposalDigest: string;
  readonly itemId?: string;
  readonly subject?: string;
  readonly topicSlot?: string;
  readonly createdAtUtc: string;
  readonly expiresAtUtc: string;
  readonly highImpactDomain?: HighImpactDomain;
  status: ConfirmationStatus;
  readonly evidenceSpans: readonly EvidenceSpan[];
  readonly diff: { readonly before: string | null; readonly after: string };
  readonly reasonCode?: ReasonCode;
  readonly reasonSummary?: string;
  readonly passageKey?: string;
  decisionNote?: string;
  decidedAtUtc?: string;
  confirmedSourceId?: string;
  /** Present only for resurrection reviews; never contains the purged content. */
  readonly ownerPrompt?: string;
}

export interface ConfirmationPolicy {
  readonly ttlHours: number;
  readonly dailyQuota: number;
  readonly dailyHighImpactQuota: number;
}

export const DEFAULT_CONFIRMATION_POLICY: ConfirmationPolicy = {
  ttlHours: 72,
  dailyQuota: 8,
  dailyHighImpactQuota: 3,
};

export interface ConfirmationQuotaUsage {
  readonly total: number;
  readonly highImpact: number;
}

export function quotaDayKey(nowUtc: string): string {
  return nowUtc.slice(0, 10);
}

export function isHighImpactEntry(entry: ConfirmationQueueEntry): boolean {
  return entry.kind === 'high_impact_confirmation' || entry.highImpactDomain !== undefined;
}

export interface ConfirmationActor {
  readonly id: string;
  readonly isOwner: boolean;
  readonly authenticated: boolean;
}

export class BulkHighImpactApprovalError extends Error {
  public readonly queueId: string;

  constructor(queueId: string) {
    super('Bulk approval is not allowed for high-impact confirmation entries.');
    this.name = 'BulkHighImpactApprovalError';
    this.queueId = queueId;
  }
}

export function assertBulkApprovalAllowed(entries: readonly ConfirmationQueueEntry[]): void {
  const highImpact = entries.find(isHighImpactEntry);
  if (highImpact) throw new BulkHighImpactApprovalError(highImpact.id);
}

export interface CreateConfirmationInput {
  readonly id: string;
  readonly kind: ConfirmationQueueKind;
  readonly proposal: MemoryProposal;
  readonly proposalId: string;
  readonly proposalDigest: string;
  readonly itemId?: string;
  readonly nowUtc: string;
  readonly ttlHours: number;
  readonly reasonCode?: ReasonCode;
  readonly reasonSummary?: string;
  readonly highImpactDomain?: HighImpactDomain;
  readonly passageKey?: string;
  readonly ownerPrompt?: string;
  readonly beforeContent?: string | null;
}

export function createConfirmationEntry(input: CreateConfirmationInput): ConfirmationQueueEntry {
  const expires = new Date(Date.parse(input.nowUtc) + input.ttlHours * 3600_000).toISOString();
  return {
    id: input.id,
    kind: input.kind,
    proposalId: input.proposalId,
    proposalDigest: input.proposalDigest,
    ...(input.itemId !== undefined ? { itemId: input.itemId } : {}),
    subject: input.proposal.subject,
    topicSlot: input.proposal.topicSlot,
    createdAtUtc: input.nowUtc,
    expiresAtUtc: expires,
    ...(input.highImpactDomain !== undefined ? { highImpactDomain: input.highImpactDomain } : {}),
    status: 'pending',
    evidenceSpans: input.proposal.evidenceSpans.map((span) => ({ ...span })),
    diff: { before: input.beforeContent ?? null, after: input.proposal.content },
    ...(input.reasonCode !== undefined ? { reasonCode: input.reasonCode } : {}),
    ...(input.reasonSummary !== undefined ? { reasonSummary: input.reasonSummary } : {}),
    ...(input.passageKey !== undefined ? { passageKey: input.passageKey } : {}),
    ...(input.ownerPrompt !== undefined ? { ownerPrompt: input.ownerPrompt } : {}),
  };
}

export function isEntryExpired(entry: ConfirmationQueueEntry, nowUtc: string): boolean {
  return entry.status === 'pending' && entry.expiresAtUtc <= nowUtc;
}

export function expireOverdueEntries(entries: ConfirmationQueueEntry[], nowUtc: string): string[] {
  const expired: string[] = [];
  for (const entry of entries) {
    if (isEntryExpired(entry, nowUtc)) {
      entry.status = 'expired';
      expired.push(entry.id);
    }
  }
  return expired;
}

export interface QuotaDecision {
  readonly ok: boolean;
  readonly reasonCode?: ReasonCode;
  readonly reasonSummary?: string;
}

export function evaluateConfirmationQuota(
  usage: ConfirmationQuotaUsage | undefined,
  entry: ConfirmationQueueEntry,
  policy: ConfirmationPolicy,
): QuotaDecision {
  const total = usage?.total ?? 0;
  const highImpact = usage?.highImpact ?? 0;
  if (total >= policy.dailyQuota) {
    return {
      ok: false,
      reasonCode: 'BUDGET_EXCEEDED',
      reasonSummary: 'Daily confirmation quota is exhausted; the entry stays queued without auto-approval.',
    };
  }
  if (isHighImpactEntry(entry) && highImpact >= policy.dailyHighImpactQuota) {
    return {
      ok: false,
      reasonCode: 'BUDGET_EXCEEDED',
      reasonSummary: 'Daily high-impact confirmation quota is exhausted; the entry stays queued without auto-approval.',
    };
  }
  return { ok: true };
}

/**
 * A confirmation view always shows the exact diff and verbatim evidence spans
 * (no summaries are substituted for the original text).
 */
export interface ConfirmationView {
  readonly queueId: string;
  readonly kind: ConfirmationQueueKind;
  readonly status: ConfirmationStatus;
  readonly subject?: string;
  readonly topicSlot?: string;
  readonly diff: { readonly before: string | null; readonly after: string };
  readonly evidenceSpans: readonly (EvidenceSpan & { readonly verbatim: true })[];
  readonly highImpactDomain?: HighImpactDomain;
  readonly reasonCode?: ReasonCode;
  readonly reasonSummary?: string;
  readonly expiresAtUtc: string;
  readonly ownerPrompt?: string;
}

export function toConfirmationView(entry: ConfirmationQueueEntry): ConfirmationView {
  return {
    queueId: entry.id,
    kind: entry.kind,
    status: entry.status,
    ...(entry.subject !== undefined ? { subject: entry.subject } : {}),
    ...(entry.topicSlot !== undefined ? { topicSlot: entry.topicSlot } : {}),
    diff: entry.diff,
    evidenceSpans: entry.evidenceSpans.map((span) => ({ ...span, verbatim: true as const })),
    ...(entry.highImpactDomain !== undefined ? { highImpactDomain: entry.highImpactDomain } : {}),
    ...(entry.reasonCode !== undefined ? { reasonCode: entry.reasonCode } : {}),
    ...(entry.reasonSummary !== undefined ? { reasonSummary: entry.reasonSummary } : {}),
    expiresAtUtc: entry.expiresAtUtc,
    ...(entry.ownerPrompt !== undefined ? { ownerPrompt: entry.ownerPrompt } : {}),
  };
}
