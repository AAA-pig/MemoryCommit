import type { HighImpactDomain, ReasonCode } from '../types/constitution.js';
import type { MemoryProposal, CommitReceipt, RejectionLogEntry } from '../types/proposal-receipt.js';
import type { MemorySource } from '../types/source-item.js';
import type { ConfirmationQueueKind } from '../confirm-queue/confirmation-queue.js';
import { canonicalJson, sha256Text } from '../ledger/cas.js';
import type { TombstoneCheckResult } from '../ledger/tombstone.js';
import { evaluateAdmission, type AdmissionDecision, type AdmissionPolicyConfig } from './admission-engine.js';
import { validateEvidenceAndRelations, type EvidenceGuardContext } from './evidence-guard.js';
import { validateProposalSchema } from './schema-guard.js';

export interface TombstoneCheckContext {
  readonly proposal: MemoryProposal;
  readonly sources: readonly MemorySource[];
  readonly nowUtc: string;
}

export interface PersistItemParams {
  readonly proposalId: string;
  readonly status: string;
  readonly sourceIds: readonly string[];
  readonly routeToConfirmQueue: boolean;
  readonly proposal?: MemoryProposal;
  readonly proposalDigest?: string;
  readonly decision?: AdmissionDecision;
  readonly routeKind?: ConfirmationQueueKind;
  readonly reasonCode?: ReasonCode;
  readonly reasonSummary?: string;
  readonly expiresAtUtc?: string;
  readonly highImpactDomain?: HighImpactDomain;
  readonly ownerPrompt?: string;
}

export interface CommitAlert {
  readonly kind: string;
  readonly timestampUtc: string;
  readonly reasonCode: ReasonCode;
  readonly reasonSummary: string;
  readonly proposalDigest: string;
  readonly unknownField?: string;
}

export interface CommitDependencies {
  readonly getCurrentSnapshotHash: (runId: string) => Promise<string>;
  readonly getEvidenceContext: (runId: string) => Promise<EvidenceGuardContext>;
  readonly checkTombstone: (
    subject: string,
    topicSlot: string,
    content: string,
    context?: TombstoneCheckContext,
  ) => Promise<TombstoneCheckResult>;
  readonly persistItem: (
    params: PersistItemParams,
  ) => Promise<{ itemId?: string; queueId?: string }>;
  readonly appendRejectionLog: (entry: RejectionLogEntry) => Promise<void>;
  readonly policy: AdmissionPolicyConfig;
  readonly nowUtc: () => string;
  readonly idFactory: (prefix: string) => string;
  readonly appendAlertLog?: (alert: CommitAlert) => Promise<void>;
  readonly lookupReceipt?: (proposalDigest: string) => Promise<CommitReceipt | undefined>;
}

export function computeProposalDigest(rawProposal: unknown): string {
  return sha256Text(canonicalJson(rawProposal));
}

function snapshotProposalMeta(raw: unknown): { subject?: string; topicSlot?: string; runId?: string; actorType?: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  return {
    ...(typeof r.subject === 'string' ? { subject: r.subject } : {}),
    ...(typeof r.topicSlot === 'string' ? { topicSlot: r.topicSlot } : {}),
    ...(typeof r.runId === 'string' ? { runId: r.runId } : {}),
    ...(typeof r.actorType === 'string' ? { actorType: r.actorType } : {}),
  };
}

/**
 * The single atomic write entry point. Every proposal (model, Dreaming,
 * helper) must come through here; any rejection leaves no partial write and
 * always produces a structured receipt plus an inspectable rejection-log row.
 */
export async function commitProposal(
  rawProposal: unknown,
  deps: CommitDependencies,
): Promise<CommitReceipt> {
  const loggedAtUtc = deps.nowUtc();
  const proposalId = deps.idFactory('prop');
  const digest = computeProposalDigest(rawProposal);
  const meta = snapshotProposalMeta(rawProposal);

  if (deps.lookupReceipt) {
    const existing = await deps.lookupReceipt(digest);
    if (existing) return existing;
  }

  const reject = async (
    reasonCode: ReasonCode,
    reasonSummary: string,
    subject?: string,
    topicSlot?: string,
    runId = meta.runId ?? 'unknown',
    actorType = meta.actorType ?? 'unknown',
    auditEvent?: string,
  ): Promise<CommitReceipt> => {
    const entry: RejectionLogEntry = {
      logId: deps.idFactory('rej'),
      timestampUtc: loggedAtUtc,
      runId,
      actorType,
      reasonCode,
      reasonSummary,
      ...(subject !== undefined ? { subject } : {}),
      ...(topicSlot !== undefined ? { topicSlot } : {}),
      proposalDigest: digest,
      ...(auditEvent !== undefined ? { auditEvent } : {}),
    };
    await deps.appendRejectionLog(entry);
    return {
      proposalId,
      accepted: false,
      resultingStatus: 'rejected',
      reasonCode,
      reasonSummary,
      loggedAtUtc,
    };
  };

  const schemaRes = validateProposalSchema(rawProposal);
  if (!schemaRes.ok || !schemaRes.proposal) {
    const reasonCode = schemaRes.reasonCode ?? 'SCHEMA_INVALID';
    const reasonSummary = schemaRes.reasonSummary ?? 'Invalid proposal schema.';
    if (deps.appendAlertLog) {
      await deps.appendAlertLog({
        kind: 'schema_rejection',
        timestampUtc: loggedAtUtc,
        reasonCode,
        reasonSummary,
        proposalDigest: digest,
        ...(schemaRes.unknownField !== undefined ? { unknownField: schemaRes.unknownField } : {}),
      });
    }
    return reject(reasonCode, reasonSummary, meta.subject, meta.topicSlot, meta.runId, meta.actorType);
  }

  const proposal = schemaRes.proposal;

  const currentHash = await deps.getCurrentSnapshotHash(proposal.runId);
  if (currentHash !== proposal.inputSnapshotHash) {
    return reject(
      'CAS_SNAPSHOT_MISMATCH',
      'Snapshot hash changed before commit; aborting proposal to prevent a stale-state write.',
      proposal.subject,
      proposal.topicSlot,
      proposal.runId,
      proposal.actorType,
    );
  }

  const evCtx = await deps.getEvidenceContext(proposal.runId);
  const operation = proposal.operation ?? 'create';
  if (operation !== 'create') {
    const targetItemId = proposal.targetItemId as string;
    if (evCtx.snapshotItemIds !== undefined && !evCtx.snapshotItemIds.has(targetItemId)) {
      return reject('CAS_SNAPSHOT_MISMATCH', 'Update/supersede target was not part of the proposal input snapshot.', proposal.subject, proposal.topicSlot, proposal.runId, proposal.actorType);
    }
    const target = evCtx.getItemForLifecycle?.(targetItemId);
    if (target === undefined) {
      return reject('UPDATE_TARGET_NOT_FOUND', 'Update/supersede target does not exist.', proposal.subject, proposal.topicSlot, proposal.runId, proposal.actorType);
    }
    if (!['active', 'candidate', 'contested'].includes(target.status) || target.supersededBy !== undefined) {
      return reject('UPDATE_TARGET_NOT_ACTIVE', 'Update/supersede target is not an active, candidate or contested memory.', proposal.subject, proposal.topicSlot, proposal.runId, proposal.actorType);
    }
    if (proposal.expectedRevision !== undefined && (target.revision ?? 1) !== proposal.expectedRevision) {
      return reject('CAS_SNAPSHOT_MISMATCH', 'Update/supersede target revision changed; retry from a fresh snapshot.', proposal.subject, proposal.topicSlot, proposal.runId, proposal.actorType);
    }
    if (target.subject !== proposal.subject) {
      return reject('UPDATE_TARGET_MISMATCH', 'Update/supersede target belongs to a different subject.', proposal.subject, proposal.topicSlot, proposal.runId, proposal.actorType);
    }
    if (operation === 'update' && target.topicSlot !== proposal.topicSlot) {
      return reject('UPDATE_TARGET_MISMATCH', 'An update must keep the target topicSlot; use supersede to move the cognition.', proposal.subject, proposal.topicSlot, proposal.runId, proposal.actorType);
    }
  }
  const evidenceSources = [...new Set(proposal.evidenceSpans.map((s) => s.sourceId))]
    .map((id) => evCtx.sourcesById.get(id))
    .filter((s): s is MemorySource => s !== undefined);

  const tombstoneRes = await deps.checkTombstone(proposal.subject, proposal.topicSlot, proposal.content, {
    proposal,
    sources: evidenceSources,
    nowUtc: loggedAtUtc,
  });

  if (tombstoneRes.blocked) {
    if (tombstoneRes.routeToOwnerConfirmation) {
      const routeEvidence = validateEvidenceAndRelations(proposal, evCtx);
      if (!routeEvidence.ok) {
        return reject(
          routeEvidence.reasonCode ?? 'EVIDENCE_SPAN_MISMATCH',
          routeEvidence.reasonSummary ?? 'Evidence validation failed for the confirmation route.',
          proposal.subject,
          proposal.topicSlot,
          proposal.runId,
          proposal.actorType,
        );
      }
      const persisted = await deps.persistItem({
        proposalId,
        status: 'pending_confirm',
        sourceIds: evidenceSources.map((s) => s.id),
        routeToConfirmQueue: true,
        proposal,
        proposalDigest: digest,
        routeKind: 'resurrection_review',
        reasonCode: 'BLOCKED_RESURRECTION',
        reasonSummary: tombstoneRes.reasonSummary ?? 'Prior deletion matched; owner confirmation is required.',
        ...(tombstoneRes.ownerPrompt !== undefined ? { ownerPrompt: tombstoneRes.ownerPrompt } : {}),
      });
      return {
        proposalId,
        accepted: true,
        resultingStatus: 'pending_confirm',
        ...(persisted.itemId !== undefined ? { itemId: persisted.itemId } : {}),
        ...(persisted.queueId !== undefined ? { queueId: persisted.queueId } : {}),
        reasonCode: 'BLOCKED_RESURRECTION',
        reasonSummary: tombstoneRes.reasonSummary ?? 'Prior deletion matched; routed to abstracted owner confirmation.',
        loggedAtUtc,
      };
    }
    return reject(
      tombstoneRes.reasonCode ?? 'BLOCKED_RESURRECTION',
      tombstoneRes.reasonSummary ?? 'Proposal matched an active tombstone or suppression.',
      proposal.subject,
      proposal.topicSlot,
      proposal.runId,
      proposal.actorType,
      tombstoneRes.auditEvent,
    );
  }

  const evRes = validateEvidenceAndRelations(proposal, evCtx);
  if (!evRes.ok) {
    return reject(
      evRes.reasonCode ?? 'EVIDENCE_SPAN_MISMATCH',
      evRes.reasonSummary ?? 'Evidence or relation validation failed.',
      proposal.subject,
      proposal.topicSlot,
      proposal.runId,
      proposal.actorType,
    );
  }

  const admission = evaluateAdmission(proposal, evRes.effectiveSources, deps.policy, loggedAtUtc);
  if (!admission.allowed) {
    return reject(
      admission.reasonCode ?? 'PROMOTION_THRESHOLD_NOT_MET',
      admission.reasonSummary ?? 'Proposal did not meet admission rules.',
      proposal.subject,
      proposal.topicSlot,
      proposal.runId,
      proposal.actorType,
    );
  }

  const routeKind: ConfirmationQueueKind | undefined = admission.routeToConfirmQueue
    ? admission.highImpactDomain !== undefined
      ? 'high_impact_confirmation'
      : 'confirmation'
    : undefined;

  const persisted = await deps.persistItem({
    proposalId,
    status: admission.targetStatus,
    sourceIds: evRes.effectiveSources.map((s) => s.id),
    routeToConfirmQueue: admission.routeToConfirmQueue,
    proposal,
    proposalDigest: digest,
    decision: admission,
    ...(routeKind !== undefined ? { routeKind } : {}),
    ...(admission.reasonCode !== undefined ? { reasonCode: admission.reasonCode } : {}),
    ...(admission.reasonSummary !== undefined ? { reasonSummary: admission.reasonSummary } : {}),
    ...(admission.expiresAtUtc !== undefined ? { expiresAtUtc: admission.expiresAtUtc } : {}),
    ...(admission.highImpactDomain !== undefined ? { highImpactDomain: admission.highImpactDomain } : {}),
  });

  return {
    proposalId,
    accepted: true,
    resultingStatus: admission.targetStatus,
    ...(persisted.itemId !== undefined ? { itemId: persisted.itemId } : {}),
    ...(persisted.queueId !== undefined ? { queueId: persisted.queueId } : {}),
    ...(admission.reasonCode !== undefined ? { reasonCode: admission.reasonCode } : {}),
    ...(admission.reasonSummary !== undefined ? { reasonSummary: admission.reasonSummary } : {}),
    loggedAtUtc,
  };
}
