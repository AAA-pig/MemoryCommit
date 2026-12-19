export type Namespace = 'user_memory' | 'persona_core' | 'persona_self' | 'system_meta';

export type FrameType =
  | 'literal'
  | 'joke'
  | 'roleplay'
  | 'fiction'
  | 'quote'
  | 'unknown';

export type TimeQuality = 'exact' | 'approximate' | 'unknown';

export type DisclosureLevel = 'D0' | 'D1' | 'D2' | 'D3';

export type ItemKind =
  | 'fact'
  | 'profile'
  | 'experience'
  | 'state'
  | 'hypothesis'
  | 'lesson'
  | 'opinion'
  | 'observation'
  | 'investigation';

export type ItemStatus =
  | 'active'
  | 'candidate'
  | 'contested'
  | 'quarantined'
  | 'pending_confirm'
  | 'suppressed'
  | 'superseded'
  | 'archived'
  | 'purged';

export type HighImpactDomain =
  | 'credentials'
  | 'health_diagnosis'
  | 'intimacy_sex'
  | 'minor_info'
  | 'finance_legal'
  | 'identity_core'
  | 'location_private';

export type SourceState = 'active' | 'suppressed' | 'purged' | 'retracted';

export type ReasonCode =
  | 'UNKNOWN_FIELD'
  | 'SCHEMA_INVALID'
  | 'SOURCE_MUTATION_FORBIDDEN'
  | 'FRAME_ESCALATION_FORBIDDEN'
  | 'SPEAKER_SUBJECT_MISMATCH'
  | 'ASSISTANT_EVIDENCE_FORBIDDEN'
  | 'EVIDENCE_SPAN_MISMATCH'
  | 'CAS_SNAPSHOT_MISMATCH'
  | 'TOMBSTONE_HIT'
  | 'BLOCKED_RESURRECTION'
  | 'PERSONA_CORE_READONLY'
  | 'PERSONA_SELF_MODEL_LOCKED'
  | 'HYPOTHESIS_CANNOT_SUPPORT'
  | 'HIGH_IMPACT_REQUIRES_CONFIRM'
  | 'PROMOTION_THRESHOLD_NOT_MET'
  | 'BUDGET_EXCEEDED'
  | 'FAIL_CLOSED_DEPENDENCY'
  // Legacy migration classes (L-B..L-H) carry their own stable reason codes.
  | 'LEGACY_UNANCHORED'
  | 'LEGACY_TIME_UNKNOWN'
  | 'LEGACY_UNKNOWN_ATTRIBUTION'
  | 'LEGACY_CONFLICT'
  | 'LEGACY_FRAME_QUARANTINED'
  | 'LEGACY_UNKNOWN_ORIGIN'
  | 'LEGACY_MACHINE_SUMMARY'
  // Privileged operations are only accepted through an authenticated owner channel.
  | 'OWNER_CHANNEL_REQUIRED'
  // A pending [C] entry passed its expiry window and is denied by default.
  | 'CONFIRMATION_EXPIRED'
  // Persistent-relationship integrity constraints.
  | 'RELATION_TARGET_NOT_FOUND'
  | 'RELATION_SELF_REFERENCE'
  // Legacy History is historical archive material, never evidence for new cognition.
  | 'LEGACY_HISTORY_NOT_EVIDENCE'
  // A proposal supplied an invalid dual-time interval.
  | 'INVALID_TIME_RANGE'
  // Two-stage forgetting and model-trust gates.
  | 'DELETION_REQUEST_NOT_FOUND'
  | 'DELETION_REQUEST_NOT_PENDING'
  | 'PURGE_INCOMPLETE'
  | 'USER_CONFIRMATION_UNBOUND'
  | 'UPDATE_TARGET_NOT_FOUND'
  | 'UPDATE_TARGET_NOT_ACTIVE'
  | 'UPDATE_TARGET_MISMATCH';

export const HIGH_IMPACT_DOMAINS: ReadonlySet<HighImpactDomain> = new Set<HighImpactDomain>([
  'credentials',
  'health_diagnosis',
  'intimacy_sex',
  'minor_info',
  'finance_legal',
  'identity_core',
  'location_private',
]);

export const ITEM_KINDS: readonly ItemKind[] = [
  'fact',
  'profile',
  'experience',
  'state',
  'hypothesis',
  'lesson',
  'opinion',
  'observation',
  'investigation',
];

export const ITEM_STATUSES: readonly ItemStatus[] = [
  'active',
  'candidate',
  'contested',
  'quarantined',
  'pending_confirm',
  'suppressed',
  'superseded',
  'archived',
  'purged',
];

export const FRAME_TYPES: readonly FrameType[] = [
  'literal',
  'joke',
  'roleplay',
  'fiction',
  'quote',
  'unknown',
];

export const DISCLOSURE_LEVELS: readonly DisclosureLevel[] = ['D0', 'D1', 'D2', 'D3'];

export const SOURCE_STATES: readonly SourceState[] = ['active', 'suppressed', 'purged', 'retracted'];

export const DISCLOSURE_RANK: Readonly<Record<DisclosureLevel, number>> = {
  D0: 0,
  D1: 1,
  D2: 2,
  D3: 3,
};

export function isHighImpactDomain(value: unknown): value is HighImpactDomain {
  return typeof value === 'string' && HIGH_IMPACT_DOMAINS.has(value as HighImpactDomain);
}

export function isItemKind(value: unknown): value is ItemKind {
  return typeof value === 'string' && (ITEM_KINDS as readonly string[]).includes(value);
}

export function isItemStatus(value: unknown): value is ItemStatus {
  return typeof value === 'string' && (ITEM_STATUSES as readonly string[]).includes(value);
}

export function isDisclosureLevel(value: unknown): value is DisclosureLevel {
  return typeof value === 'string' && (DISCLOSURE_LEVELS as readonly string[]).includes(value);
}

export function isFrameType(value: unknown): value is FrameType {
  return typeof value === 'string' && (FRAME_TYPES as readonly string[]).includes(value);
}
