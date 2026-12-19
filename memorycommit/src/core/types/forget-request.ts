export type DeletionRequestStatus = 'pending' | 'confirmed';

export interface PostPurgeBackupReceipt {
  readonly path: string;
  readonly sha256: string;
  readonly checksumVerified: boolean;
}

export interface PurgeExternalExclusion {
  readonly code: 'sealed_legacy_archive' | 'astrbot_conversation_history' | 'manual_external_files' | 'other_external_copies';
  readonly description: string;
}

/** Disclosures that must accompany a successful or failed Purge receipt. */
export const PURGE_EXTERNAL_EXCLUSIONS: readonly PurgeExternalExclusion[] = [
  { code: 'sealed_legacy_archive', description: 'The sealed legacy archive/database, including its -wal/-shm/journal files and historical copies, is read-only, outside ordinary Purge, and was not modified.' },
  { code: 'astrbot_conversation_history', description: 'AstrBot-managed conversation history outside MemoryCommit ownership is not modified or verified by this Purge.' },
  { code: 'manual_external_files', description: 'Manually copied or exported files outside MemoryCommit-managed backup/export/evaluation/log storage are not touched.' },
  { code: 'other_external_copies', description: 'Other external copies that MemoryCommit cannot control or verify are outside the Purge boundary.' },
];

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
  readonly excludedLocations?: readonly PurgeExternalExclusion[];
  readonly postPurgeBackup?: PostPurgeBackupReceipt;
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
  readonly excludedLocations?: readonly PurgeExternalExclusion[];
  readonly postPurgeBackup?: PostPurgeBackupReceipt;
}
