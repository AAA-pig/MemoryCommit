export type DeletionRequestStatus = 'pending' | 'confirmed';

export interface DeletionRequestRecord {
  readonly requestId: string;
  readonly itemId: string;
  readonly createdAtUtc: string;
  readonly status: DeletionRequestStatus;
  readonly suppressionIds: readonly string[];
  readonly confirmedAtUtc?: string;
  readonly tombstoneId?: string;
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
}

/**
 * Task B integration point. A verifier may confirm that every storage layer
 * covered this deletion. No verifier is configured by the production bridge or
 * CLI, so confirmation keeps refusing until the real purge exists.
 */
export interface PurgeCoverageVerifier {
  verify(input: {
    readonly requestId: string;
    readonly itemId: string;
    readonly saltedContentHash: string;
  }): boolean | Promise<boolean>;
}
