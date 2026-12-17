import { HIGH_IMPACT_DOMAINS, type HighImpactDomain, type ItemStatus, type ReasonCode } from '../types/constitution.js';
import type { MemoryProposal } from '../types/proposal-receipt.js';
import type { MemorySource } from '../types/source-item.js';
import { detectHighImpactDomains } from './high-impact.js';

export interface AdmissionPolicyConfig {
  readonly minDistinctSourcesForFactOrProfile: number;
  readonly minDistinctUtcDaysForFactOrProfile: number;
  readonly allowSingleInstanceNominationToConfirmQueue: boolean;
  /** Hypothesis lifetime in days (the constitution default is 14). */
  readonly hypothesisTtlDays?: number;
}

export interface AdmissionDecision {
  readonly allowed: boolean;
  readonly targetStatus: ItemStatus;
  readonly routeToConfirmQueue: boolean;
  readonly reasonCode?: ReasonCode;
  readonly reasonSummary?: string;
  readonly highImpactDomain?: HighImpactDomain;
  readonly expiresAtUtc?: string;
  readonly distinctSourceCount?: number;
  readonly distinctDayCount?: number;
}

export function countDistinctUtcDays(sources: readonly MemorySource[]): number {
  const days = new Set<string>();
  for (const src of sources) {
    // timeQuality=unknown never contributes a day (recordedAt is not valid time).
    if (src.timeQuality === 'unknown') continue;
    const iso = src.validTimeUtc;
    if (typeof iso === 'string' && iso.length >= 10) days.add(iso.slice(0, 10));
  }
  return days.size;
}

function addDaysIso(nowUtc: string, days: number): string {
  const ms = Date.parse(nowUtc);
  const base = Number.isNaN(ms) ? Date.now() : ms;
  return new Date(base + days * 86_400_000).toISOString();
}

function highImpactDomainFor(proposal: MemoryProposal): HighImpactDomain | undefined {
  const detected = detectHighImpactDomains(`${proposal.subject}\n${proposal.topicSlot}\n${proposal.content}`);
  if (proposal.highImpactDomain && isDeclaredHighImpact(proposal.highImpactDomain)) {
    return detected[0] ?? proposal.highImpactDomain;
  }
  return detected[0];
}

function isDeclaredHighImpact(value: string): value is HighImpactDomain {
  return (HIGH_IMPACT_DOMAINS as ReadonlySet<string>).has(value);
}

/**
 * Deterministic admission. importanceHint and all model self-report fields are
 * deliberately not read here; only structural facts decide.
 */
export function evaluateAdmission(
  proposal: MemoryProposal,
  sources: readonly MemorySource[],
  config: AdmissionPolicyConfig,
  nowUtc: string = new Date().toISOString(),
): AdmissionDecision {
  const highImpactDomain = highImpactDomainFor(proposal);
  if (highImpactDomain !== undefined) {
    return {
      allowed: true,
      targetStatus: 'pending_confirm',
      routeToConfirmQueue: true,
      reasonCode: 'HIGH_IMPACT_REQUIRES_CONFIRM',
      reasonSummary: `High-impact domain (${highImpactDomain}) requires explicit [C] confirmation.`,
      highImpactDomain,
    };
  }

  if (proposal.candidateKind === 'hypothesis') {
    const ttlDays = config.hypothesisTtlDays ?? 14;
    return {
      allowed: true,
      targetStatus: 'candidate',
      routeToConfirmQueue: false,
      expiresAtUtc: addDaysIso(nowUtc, ttlDays),
      reasonSummary: 'Hypothesis stored as candidate with a mandatory expiry.',
    };
  }

  if (proposal.candidateKind === 'fact' || proposal.candidateKind === 'profile') {
    const hasNonLiteralSource = sources.some(
      (s) => s.provenance !== 'user_confirmation' && (s.frame !== 'literal' || s.isRoleplaySegment),
    );
    if (hasNonLiteralSource) {
      return {
        allowed: false,
        targetStatus: 'quarantined',
        routeToConfirmQueue: false,
        reasonCode: 'FRAME_ESCALATION_FORBIDDEN',
        reasonSummary: 'Non-literal evidence cannot auto-promote to fact or profile.',
      };
    }

    const distinctSourceCount = new Set(sources.map((s) => s.id)).size;
    const distinctDayCount = countDistinctUtcDays(sources);
    const hasUnverifiedOrigin = sources.some(
      (s) => s.provenance === 'tool_output' || s.provenance === 'legacy_import',
    );
    const meets =
      distinctSourceCount >= config.minDistinctSourcesForFactOrProfile &&
      distinctDayCount >= config.minDistinctUtcDaysForFactOrProfile &&
      !hasUnverifiedOrigin;

    if (meets) {
      return {
        allowed: true,
        targetStatus: 'active',
        routeToConfirmQueue: false,
        distinctSourceCount,
        distinctDayCount,
      };
    }

    if (proposal.nominateForConfirm === true && config.allowSingleInstanceNominationToConfirmQueue) {
      return {
        allowed: true,
        targetStatus: 'pending_confirm',
        routeToConfirmQueue: true,
        reasonCode: 'PROMOTION_THRESHOLD_NOT_MET',
        reasonSummary:
          'Automatic threshold is not met; the statement is nominated to the [C] confirmation queue without lowering the threshold.',
        distinctSourceCount,
        distinctDayCount,
      };
    }

    return {
      allowed: true,
      targetStatus: 'candidate',
      routeToConfirmQueue: false,
      reasonCode: 'PROMOTION_THRESHOLD_NOT_MET',
      reasonSummary: 'Insufficient independent sources or distinct UTC days; stored as candidate.',
      distinctSourceCount,
      distinctDayCount,
    };
  }

  if (proposal.nominateForConfirm === true && config.allowSingleInstanceNominationToConfirmQueue) {
    return {
      allowed: true,
      targetStatus: 'pending_confirm',
      routeToConfirmQueue: true,
    };
  }

  return {
    allowed: true,
    targetStatus: 'candidate',
    routeToConfirmQueue: false,
  };
}
