import type {
  DisclosureLevel,
  FrameType,
  HighImpactDomain,
  ItemKind,
  ItemStatus,
  TimeQuality,
} from './constitution.js';

export type SourceProvenance =
  | 'live'
  | 'legacy_import'
  | 'tool_output'
  | 'user_confirmation';

export interface MemorySource {
  readonly id: string;
readonly sessionId: string;
readonly speaker: string;
  /** Display name reported by the platform; optional and never a safety/evidence rule. */
  readonly speakerName?: string;
readonly audience: readonly string[];
  readonly rawText: string;
  readonly frame: FrameType;
  readonly isRoleplaySegment: boolean;
  readonly validTimeUtc: string | null;
  readonly timeQuality: TimeQuality;
  readonly recordedAtUtc: string;
  readonly provenance: SourceProvenance;
  readonly confirmedFromSourceId?: string;
  readonly annotationNote?: string;
}

export interface EvidenceSpan {
  readonly sourceId: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly quotedText: string;
}

export interface MemoryItem {
  readonly id: string;
  readonly namespace: 'user_memory';
  readonly kind: ItemKind;
  readonly status: ItemStatus;
  readonly subject: string;
  readonly topicSlot: string;
  readonly content: string;
  readonly disclosure: DisclosureLevel;
  readonly highImpactDomain?: HighImpactDomain;
  readonly evidenceSpans: readonly EvidenceSpan[];
  readonly supportingSourceIds: readonly string[];
  readonly distinctDayCount: number;
  readonly corePinned: boolean;
  readonly expiresAtUtc?: string;
  readonly createdAtUtc: string;
  readonly updatedAtUtc: string;
  /** Valid-time interval. null/absent means unknown or open-ended, never exact. */
  readonly validFromUtc?: string | null;
  readonly validToUtc?: string | null;
  /** Record time is distinct from the event time (createdAt/updatedAt stay for compatibility). */
  readonly recordedAtUtc?: string;
  readonly revisedAtUtc?: string;
  // Ranking/working-memory metadata (optional; never hard safety rules).
  readonly importanceHint?: number;
  readonly createdSeq?: number;
  readonly lastAccessSeq?: number;
  readonly accessCount?: number;
  readonly lastAccessedAtUtc?: string;
  readonly workingTier?: 0 | 1;
  /** Auto-sink summary index: excluded from default search, egress, Dreaming and flush. */
  readonly autoSink?: boolean;
  /** Legacy tag vocabulary kept for retrieval only (not a safety rule). */
  readonly legacyTags?: readonly string[];
  // Migration metadata. Present only for records supplied by a legacy import.
  readonly timeQuality?: TimeQuality;
  readonly legacyUnanchored?: boolean;
  readonly unknownOrigin?: boolean;
  readonly migrationRunId?: string;
  /** Version number within a supersede/update lineage (first version defaults to 1). */
  readonly revision?: number;
  /** The prior item this version replaces; the prior item remains as revised history. */
  readonly supersedes?: string;
  /** Set on a retained prior view after a later version supersedes it. */
  readonly supersededBy?: string;
  readonly supersededAtUtc?: string;
}
