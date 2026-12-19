export const EVOLUTION_REQUEST_STATUSES = ['proposed', 'declined', 'approved', 'executed', 'expired', 'rejected'] as const;
export type EvolutionRequestStatus = (typeof EVOLUTION_REQUEST_STATUSES)[number];

export const EVOLUTION_SCOPE_KINDS = ['supervisor_review', 'local_model_check', 'retrieval_eval', 'documentation'] as const;
export type EvolutionScopeKind = (typeof EVOLUTION_SCOPE_KINDS)[number];

/** Declared, bounded scope. Targets are IDs/codes only, never free instructions. */
export interface EvolutionScope {
  readonly kind: EvolutionScopeKind;
  readonly targets: readonly string[];
}

export type EvolutionRequestOrigin = 'owner' | 'model' | 'supervisor';

export interface EvolutionRequest {
  readonly requestId: string;
  readonly createdAtUtc: string;
  readonly expiresAtUtc: string;
  readonly requestedBy: EvolutionRequestOrigin;
  readonly title: string;
  readonly rationaleCode: string;
  readonly scope: EvolutionScope;
  readonly scopeDigest: string;
  readonly status: EvolutionRequestStatus;
  readonly decidedAtUtc?: string;
  readonly decidedBy?: string;
  readonly decisionCode?: string;
  readonly rejectedAtUtc?: string;
  readonly rejectionCode?: string;
  readonly executedAtUtc?: string;
  readonly executedBy?: string;
  readonly executionCount?: number;
}

export interface EvolutionActor {
  readonly id: string;
  readonly isOwner: boolean;
  readonly authenticated: boolean;
  readonly channelType: string;
  readonly actorType?: 'owner' | 'model' | 'supervisor';
}

export interface EvolutionRequestOutcome {
  readonly ok: boolean;
  readonly requestId?: string;
  readonly status?: EvolutionRequestStatus;
  readonly reasonCode?: string;
  readonly reasonSummary?: string;
  readonly request?: EvolutionRequest;
}

export interface EvolutionRequestListOutcome {
  readonly ok: boolean;
  readonly reasonCode?: string;
  readonly requests?: readonly EvolutionRequest[];
}
