import { DISCLOSURE_RANK, type DisclosureLevel } from '../types/constitution.js';
import type { EgressContext, ModelTrustCategory } from '../types/ledger-egress.js';
import type { MemoryItem } from '../types/source-item.js';

export const D3_EGRESS_BOUNDARY_BANNER =
  'Egress disclosure boundary: this audience may only receive D3 (freely shareable) memories. Other memories still exist — this is not amnesia or memory loss.';

export const NO_MEMORY_INJECTION_BANNER =
  'no memory injection — the leak checker is unavailable, so memory egress is fail-closed.';

export type AudienceBlockReason =
  | 'CONTESTED'
  | 'RESTRICTED_AUDIENCE'
  | 'THIRD_PARTY_PRESENT'
  | 'UNCONFIRMED_CANDIDATE'
  | 'MODEL_TRUST_D0'
  | 'MODEL_TRUST_UNKNOWN_D1'
  | 'REMOTE_MODEL_D1_CHANNEL'
  | 'REMOTE_MODEL_D1_DISABLED';

export interface AudienceDecision {
  readonly itemId: string;
  readonly allowed: boolean;
  readonly effectiveDisclosure: DisclosureLevel;
  readonly reasonCode?: AudienceBlockReason;
  readonly reasonSummary: string;
}

export interface AudiencePolicyResult {
  readonly allowedItems: readonly MemoryItem[];
  readonly decisions: readonly AudienceDecision[];
  readonly blockedCount: number;
  readonly maxAllowedDisclosure: DisclosureLevel;
  readonly statusBanner?: string;
}

function norm(value: string): string {
  return value.trim().normalize('NFKC').toLowerCase();
}

export function isRestrictedAudience(ctx: EgressContext): boolean {
  if (ctx.channelType !== 'owner_dm') return true;
  if (ctx.presentParticipants.length === 0 || ctx.allowedAudience.length === 0) return true;
  const allowed = new Set(ctx.allowedAudience.map(norm));
  for (const participant of ctx.presentParticipants) {
    const p = norm(participant);
    if (!p || p === 'unknown' || p === '未知' || !allowed.has(p)) return true;
  }
  return false;
}

/**
 * Deterministic content floors: diary inner thoughts and exam scores default
 * to D0 even if an upstream label (or a model) proposed something higher.
 */
export function defaultDisclosureCap(item: Pick<MemoryItem, 'content' | 'kind' | 'highImpactDomain'>): DisclosureLevel {
  if (item.highImpactDomain !== undefined) return 'D0';
  if (item.kind === 'hypothesis') return 'D1';
  if (/日记|心里话|内心独白|\bdiary\b|inner thoughts?/i.test(item.content)) return 'D0';
  if (/考试|成绩|分数|排名|\bexam\b|\bgrades?\b|\bscores?\b/i.test(item.content)) return 'D0';
  return 'D3';
}

export function effectiveDisclosure(item: MemoryItem): DisclosureLevel {
  const cap = defaultDisclosureCap(item);
  return DISCLOSURE_RANK[item.disclosure] <= DISCLOSURE_RANK[cap] ? item.disclosure : cap;
}

export interface ModelTrustDisclosureResult {
  readonly allowed: boolean;
  readonly reasonCode?: AudienceBlockReason;
  readonly reasonSummary?: string;
}

/** Deterministic disclosure gate for endpoint trust; existing audience rules still run afterwards. */
export function evaluateModelTrustForDisclosure(
  disclosure: DisclosureLevel,
  ctx: EgressContext,
): ModelTrustDisclosureResult {
  const trust: ModelTrustCategory = ctx.modelTrust ?? 'unknown';
  if (trust === 'trusted_local') return { allowed: true };
  if (disclosure === 'D0') {
    return {
      allowed: false,
      reasonCode: 'MODEL_TRUST_D0',
      reasonSummary: 'D0 requires an explicitly allowlisted and verified 127.0.0.1 model endpoint.',
    };
  }
  if (disclosure === 'D1') {
    if (trust !== 'remote') {
      return {
        allowed: false,
        reasonCode: 'MODEL_TRUST_UNKNOWN_D1',
        reasonSummary: 'Unknown model endpoints are not eligible for D1 disclosure.',
      };
    }
    if (isRestrictedAudience(ctx)) {
      return {
        allowed: false,
        reasonCode: 'REMOTE_MODEL_D1_CHANNEL',
        reasonSummary: 'A remote model may receive D1 memories only in an authenticated owner private chat.',
      };
    }
    if (ctx.remoteD1Enabled === false) {
      return {
        allowed: false,
        reasonCode: 'REMOTE_MODEL_D1_DISABLED',
        reasonSummary: 'The owner has disabled remote-model D1 disclosure.',
      };
    }
  }
  return { allowed: true };
}

export function evaluateAudienceForItem(item: MemoryItem, ctx: EgressContext): AudienceDecision {
  const eff = effectiveDisclosure(item);
  const present = new Set(ctx.presentParticipants.map(norm));
  const allowed = new Set(ctx.allowedAudience.map(norm));

  if (item.status === 'contested') {
    return {
      itemId: item.id,
      allowed: false,
      effectiveDisclosure: eff,
      reasonCode: 'CONTESTED',
      reasonSummary: 'A contested record is explicitly marked and is not eligible for conversation injection.',
    };
  }

  const modelTrust = evaluateModelTrustForDisclosure(eff, ctx);
  if (!modelTrust.allowed) {
    return {
      itemId: item.id,
      allowed: false,
      effectiveDisclosure: eff,
      reasonCode: modelTrust.reasonCode!,
      reasonSummary: modelTrust.reasonSummary ?? 'Disclosure is not allowed for this model endpoint trust level.',
    };
  }

  if (item.status === 'candidate' && isRestrictedAudience(ctx)) {
    return {
      itemId: item.id,
      allowed: false,
      effectiveDisclosure: eff,
      reasonCode: 'UNCONFIRMED_CANDIDATE',
      reasonSummary: 'A candidate needs owner confirmation and may only be surfaced in owner_dm.',
    };
  }

  if (present.has(norm(item.subject)) && !allowed.has(norm(item.subject))) {
    return {
      itemId: item.id,
      allowed: false,
      effectiveDisclosure: 'D0',
      reasonCode: 'THIRD_PARTY_PRESENT',
      reasonSummary: `Private information about ${item.subject} is forced to D0 while its subject is present but not in allowedAudience.`,
    };
  }

  if (isRestrictedAudience(ctx) && eff !== 'D3') {
    return {
      itemId: item.id,
      allowed: false,
      effectiveDisclosure: eff,
      reasonCode: 'RESTRICTED_AUDIENCE',
      reasonSummary: 'Only D3 items may be emitted for this audience (egress disclosure boundary).',
    };
  }

  return {
    itemId: item.id,
    allowed: true,
    effectiveDisclosure: eff,
    reasonSummary: 'Allowed by audience policy.',
  };
}

export function applyAudiencePolicy(
  items: readonly MemoryItem[],
  ctx: EgressContext,
): AudiencePolicyResult {
  const decisions = items.map((item) => evaluateAudienceForItem(item, ctx));
  const allowedIds = new Set(decisions.filter((d) => d.allowed).map((d) => d.itemId));
  const allowedItems = items.filter((item) => allowedIds.has(item.id));
  const restricted = isRestrictedAudience(ctx);
  return {
    allowedItems,
    decisions,
    blockedCount: decisions.filter((d) => !d.allowed).length,
    maxAllowedDisclosure: 'D3',
    ...(restricted ? { statusBanner: D3_EGRESS_BOUNDARY_BANNER } : {}),
  };
}
