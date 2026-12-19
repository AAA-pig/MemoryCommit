import type { DisclosureLevel } from './constitution.js';
import type { MemoryItem } from './source-item.js';

export type PersonaPartition = 'core' | 'self';

export interface PersonaEntry {
  readonly id: string;
  readonly partition: PersonaPartition;
  readonly key: string;
  readonly content: string;
  readonly priority: number;
  readonly updatedBy: 'system_config' | 'jingjing_owner';
  readonly updatedAtUtc: string;
}

export interface TombstoneRecord {
  readonly tombstoneId: string;
  readonly scope: 'item' | 'source' | 'topic_slot';
  readonly saltedContentHash?: string;
  readonly subject?: string;
  readonly topicSlot?: string;
  readonly originReason?:
    | 'user_purge'
    | 'user_denial'
    | 'suppressed_topic'
    | 'legacy_denial'
    | 'user_forget_request';
  readonly createdAtUtc: string;
  readonly retainUntilUtc: string;
}

/**
 * A suppression is a live, reversible block (topic-level or subject-level)
 * whereas a tombstone is the durable fingerprint left by a deletion/denial.
 */
export interface SuppressionRecord {
  readonly suppressionId: string;
  readonly scope: 'subject' | 'topic_slot' | 'subject_topic' | 'content_hash' | 'item' | 'source';
  readonly subject?: string;
  readonly topicSlot?: string;
  readonly saltedContentHash?: string;
  readonly itemId?: string;
  readonly sourceId?: string;
  readonly originReason: NonNullable<TombstoneRecord['originReason']>;
  readonly createdAtUtc: string;
  readonly active: boolean;
  readonly requestId?: string;
}

export interface PurgeLayerReport {
  readonly layerName: string;
  readonly purgedCount: number;
  readonly residualMatches: number;
}

export type StorageLayerKind =
  | 'primary_store'
  | 'index_vector'
  | 'cache'
  | 'draft'
  | 'audit_log';

export interface StorageLayer {
  readonly name: string;
  readonly layerKind: StorageLayerKind;
  purgeByIds(ids: readonly string[], saltedHashes: readonly string[]): Promise<PurgeLayerReport>;
  countResidualHashes(saltedHashes: readonly string[]): Promise<number>;
}

export type ModelTrustCategory = 'trusted_local' | 'remote' | 'unknown';

export interface EgressContext {
  readonly sessionId: string;
  readonly channelType: 'owner_dm' | 'group' | 'channel' | 'unknown';
  readonly presentParticipants: readonly string[]; // Set O
  readonly allowedAudience: readonly string[]; // Set A
  readonly leakCheckerHealthy: boolean;
  /** Endpoint trust classification. Missing => unknown (fail closed for D0). */
  readonly modelTrust?: ModelTrustCategory;
  /** Effective owner switch; populated by Core from persistent state on egress. */
  readonly remoteD1Enabled?: boolean;
}

export interface LeakFinding {
  readonly itemId?: string;
  readonly rule: string;
  readonly detail: string;
}

export interface EgressResult {
  readonly allowedItems: readonly MemoryItem[];
  readonly maxAllowedDisclosure: DisclosureLevel;
  readonly memoryInjectionActive: boolean;
  readonly statusBanner?: string;
  readonly blockedCount: number;
  readonly rewrittenCount: number;
  // Optional detail added by the egress pipeline (kept optional for compatibility).
  readonly candidateAllowed?: boolean;
  readonly safeResponse?: string;
  readonly leakFindings?: readonly LeakFinding[];
  readonly leakLogEntry?: LeakBlockLogEntry;
  readonly passageKey?: string;
  readonly withheldItemIds?: readonly string[];
  readonly degraded?: boolean;
}

export interface LeakBlockLogEntry {
  readonly logId: string;
  readonly timestampUtc: string;
  readonly sessionId?: string;
  readonly passageKey: string;
  readonly action: 'blocked' | 'rewritten' | 'fail_closed';
  readonly rule: string;
  readonly reason: string;
  readonly itemIds: readonly string[];
  readonly candidateDigest: string;
}
