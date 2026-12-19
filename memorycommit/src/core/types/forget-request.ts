export type DeletionRequestStatus = 'pending' | 'confirmed';

/**
 * Content-free material captured before the first destructive step so a
 * partially completed owner-authorized purge can be retried after restart.
 * It contains only a salted fingerprint, the tombstone topic slot, and ids.
 */
export interface DeletionPurgePlan {
  readonly saltedContentHash: string;
  readonly topicSlot: string;
  readonly purgeIds: readonly string[];
}

/** Durable journal for a confirmed purge that has not yet completed. */
export interface DeletionPurgeProgress {
  readonly startedAtUtc: string;
  readonly attempts: number;
  readonly lastAttemptAtUtc: string;
  /** Layers that returned zero residual matches on any attempt. */
  readonly completedLayers: readonly string[];
  readonly lastAttemptReports: readonly import('./ledger-egress.js').PurgeLayerReport[];
}

export interface DeletionRequestRecord {
  readonly requestId: string;
  readonly itemId: string;
  readonly createdAtUtc: string;
  readonly status: DeletionRequestStatus;
  readonly suppressionIds: readonly string[];
  readonly confirmedAtUtc?: string;
  readonly tombstoneId?: string;
  readonly purgeReports?: readonly import('./ledger-egress.js').PurgeLayerReport[];
  readonly purgePlan?: DeletionPurgePlan;
  readonly purgeProgress?: DeletionPurgeProgress;
}

/** A deletion confirmation must come from the authenticated owner private-chat command path. */
export interface DeletionConfirmActor {
  readonly id: string;
  readonly isOwner: boolean;
  readonly authenticated: boolean;
  readonly channelType: string;
}

export interface ConfirmDeletionRequestResult {
  readonly ok: boolean;
  readonly requestId: string;
  readonly itemId?: string;
  readonly status?: DeletionRequestStatus;
  readonly reasonCode?: string;
  readonly reasonSummary?: string;
  readonly tombstoneId?: string;
  readonly purgeReports?: readonly import('./ledger-egress.js').PurgeLayerReport[];
}
