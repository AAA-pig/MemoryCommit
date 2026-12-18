import type { TimeQuality } from './constitution.js';
import type { EvidenceSpan } from './source-item.js';

/** The durable relation vocabulary. It is wider than the old proposal-only triple. */
export const RELATIONSHIP_TYPES = [
  'supports',
  'conflicts',
  'related',
  'derivedFrom',
  'updates',
  'supersedes',
  'concerns',
  'belongsTo',
  'before',
  'after',
  'causes',
  'cluster_of',
] as const;

export type RelationshipType = (typeof RELATIONSHIP_TYPES)[number];

/** A persistent edge between two Active Memory items. It is never a search-only hint. */
export interface MemoryRelationship {
  readonly id: string;
  readonly fromItemId: string;
  readonly toItemId: string;
  readonly type: RelationshipType;
  readonly createdAtUtc: string;
  readonly validFromUtc?: string;
  readonly validToUtc?: string;
  readonly timeQuality?: TimeQuality;
  readonly sourceIds: readonly string[];
  readonly evidenceSpans: readonly EvidenceSpan[];
  readonly createdBy: 'proposal' | 'owner' | 'system';
  readonly proposalId?: string;
  readonly note?: string;
}

export interface RelationshipTraversalNode {
  readonly itemId: string;
  readonly depth: number;
  readonly viaRelationshipId: string;
  readonly relationType: RelationshipType;
  readonly direction: 'outgoing' | 'incoming';
}
