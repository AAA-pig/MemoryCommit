export type FollowUpStatus = 'pending' | 'delivered' | 'expired' | 'cancelled';

/**
 * Owner-authored, time-bound follow-up. This is a state facet, not an
 * LLM-created memory: only explicit owner commands may create or cancel it.
 */
export interface FollowUpPlan {
  readonly id: string;
  readonly sessionId: string;
  readonly content: string;
  readonly dueAtUtc: string;
  readonly expiresAtUtc: string;
  readonly createdAtUtc: string;
  readonly status: FollowUpStatus;
  readonly deliveredAtUtc?: string;
  readonly expiredAtUtc?: string;
  readonly cancelledAtUtc?: string;
}

export interface FollowUpState {
  /** Owner-controlled switch. Explicit plans are opt-in; this can disable them globally. */
  readonly enabled: boolean;
  readonly lastDeliveredAtUtc?: string;
  /** UTC-day key (YYYY-MM-DD) -> number of delivered follow-ups. */
  readonly deliveredByUtcDay: Record<string, number>;
}

export interface FollowUpClaimResult {
  readonly enabled: boolean;
  readonly claimed: readonly FollowUpPlan[];
  readonly reason: 'claimed' | 'disabled' | 'no_due_plans' | 'cooldown_active' | 'rate_cap_reached';
  readonly pendingCount: number;
  readonly nextDueAtUtc?: string;
}

export const FOLLOW_UP_COOLDOWN_MINUTES = 60;
export const FOLLOW_UP_MAX_PER_UTC_DAY = 3;
export const FOLLOW_UP_MAX_PENDING_PER_SESSION = 20;
export const FOLLOW_UP_MAX_CONTENT_CHARS = 300;

export function defaultFollowUpState(): FollowUpState {
  return { enabled: true, deliveredByUtcDay: {} };
}
