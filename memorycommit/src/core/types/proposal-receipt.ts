import type { HighImpactDomain, ItemKind, ItemStatus, ReasonCode } from './constitution.js';
import type { EvidenceSpan } from './source-item.js';

export type ActorType = 'model' | 'dreaming' | 'adapter_helper';

export type RelationType = 'supports' | 'conflicts' | 'cluster_of';

export interface ProposedRelation {
  readonly targetItemId: string;
  readonly relationType: RelationType;
}

export interface MemoryProposal {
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
  readonly nominateForConfirm?: boolean; // Routes single-instance statement to [C] queue.
  readonly requestFalsePositiveReview?: boolean; // Routes repeated leak-block to owner review.
}

export const ALLOWED_PROPOSAL_KEYS: ReadonlySet<string> = new Set<string>([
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
