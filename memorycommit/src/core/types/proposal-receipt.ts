import type { HighImpactDomain, ItemKind, ItemStatus, ReasonCode, TimeQuality } from './constitution.js';
import type { EvidenceSpan } from './source-item.js';

export type ActorType = 'model' | 'dreaming' | 'adapter_helper';

import type { RelationshipType } from './relationship.js';

export type RelationType = RelationshipType;
export type ProposalOperation = 'create' | 'update' | 'supersede';

export interface ProposedRelation {
  readonly targetItemId: string;
  readonly relationType: RelationType;
}

export interface MemoryProposal {
  /** Explicit operation. All life-cycle operations pass the same validation and commit gate. */
  readonly operation?: ProposalOperation;
  /** Existing item replaced by an update or supersede. */
  readonly targetItemId?: string;
  /** Optional explicit CAS guard; when set it must equal the target's current revision. */
  readonly expectedRevision?: number;
  readonly runId: string;
  readonly actorId: string;
  readonly actorType: ActorType;
  readonly inputSnapshotHash: string;
  readonly candidateKind: ItemKind;
  readonly subject: string;
  readonly topicSlot: string;
  readonly content: string;
  readonly evidenceSpans: readonly EvidenceSpan[];
  readonly proposedRelations?: readonly ProposedRelation[];
  /**
   * The domain is a Core-facing routing hint. The admission engine also runs
   * its own deterministic high-impact classifier over content/keywords.
   */
  readonly highImpactDomain?: HighImpactDomain;
  readonly reason: string;
  readonly importanceHint?: number; // Ranking hint only; never enters hard rules.
  readonly validFromUtc?: string | null;
  readonly validToUtc?: string | null;
  readonly timeQuality?: TimeQuality;
  readonly nominateForConfirm?: boolean; // Routes single-instance statement to [C] queue.
  readonly requestFalsePositiveReview?: boolean; // Routes repeated leak-block to owner review.
}

export const ALLOWED_PROPOSAL_KEYS: ReadonlySet<string> = new Set<string>([
  'operation',
  'targetItemId',
  'expectedRevision',
  'runId',
  'actorId',
  'actorType',
  'inputSnapshotHash',
  'candidateKind',
  'subject',
  'topicSlot',
  'content',
  'evidenceSpans',
  'proposedRelations',
  'highImpactDomain',
  'reason',
  'importanceHint',
  'validFromUtc',
  'validToUtc',
  'timeQuality',
  'nominateForConfirm',
  'requestFalsePositiveReview',
]);

export const ALLOWED_EVIDENCE_SPAN_KEYS: ReadonlySet<string> = new Set<string>([
  'sourceId',
  'startOffset',
  'endOffset',
  'quotedText',
]);

export const ALLOWED_RELATION_KEYS: ReadonlySet<string> = new Set<string>([
  'targetItemId',
  'relationType',
]);

export interface CommitReceipt {
  readonly proposalId: string;
  readonly accepted: boolean;
  readonly resultingStatus: ItemStatus | 'rejected';
  readonly itemId?: string;
  readonly queueId?: string;
  readonly reasonCode?: ReasonCode;
  readonly reasonSummary?: string;
  readonly loggedAtUtc: string;
}

export interface RejectionLogEntry {
  readonly logId: string;
  readonly timestampUtc: string;
  readonly runId: string;
  readonly actorType: string;
  readonly reasonCode: ReasonCode;
  readonly reasonSummary: string;
  readonly subject?: string;
  readonly topicSlot?: string;
  readonly proposalDigest: string;
  /** Optional machine-readable event tag, e.g. blocked_resurrection. */
  readonly auditEvent?: string;
}
