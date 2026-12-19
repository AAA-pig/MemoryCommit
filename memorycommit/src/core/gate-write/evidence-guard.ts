import type { ReasonCode } from '../types/constitution.js';
import type { MemoryProposal, ProposedRelation } from '../types/proposal-receipt.js';
import type { MemorySource } from '../types/source-item.js';

export interface LifecycleItemView {
  readonly status: string;
  readonly subject: string;
  readonly topicSlot: string;
  readonly revision?: number;
  readonly supersededBy?: string;
}

export interface EvidenceGuardContext {
  readonly sourcesById: ReadonlyMap<string, MemorySource>;
  readonly suppressedOrPurgedSourceIds: ReadonlySet<string>;
  readonly getTargetItemKind?: (itemId: string) => string | undefined;
  readonly getItemExists?: (itemId: string) => boolean;
  /** When present, evidence must come from the snapshot the proposal is based on. */
  readonly snapshotSourceIds?: ReadonlySet<string>;
  readonly snapshotItemIds?: ReadonlySet<string>;
  readonly getItemForLifecycle?: (itemId: string) => LifecycleItemView | undefined;
}

export interface EvidenceGuardResult {
  readonly ok: boolean;
  readonly reasonCode?: ReasonCode;
  readonly reasonSummary?: string;
  readonly effectiveSources: readonly MemorySource[];
}

function isAssistantSpeaker(speaker: string): boolean {
  const s = speaker.trim().toLowerCase();
  return s === 'assistant' || s === 'ai' || s === 'bot' || s === '助手';
}

function fail(reasonCode: ReasonCode, reasonSummary: string): EvidenceGuardResult {
  return { ok: false, reasonCode, reasonSummary, effectiveSources: [] };
}

/**
 * Exact span + speaker/frame guard and hypothesis relation guard.
 * Ordering here is intentional: identity/state failures surface before frame
 * rules, and every span has to be an exact slice of an immutable Source.
 */
export function validateEvidenceAndRelations(
  proposal: MemoryProposal,
  ctx: EvidenceGuardContext,
): EvidenceGuardResult {
  const effective: MemorySource[] = [];
  const seen = new Set<string>();

  for (const span of proposal.evidenceSpans) {
    if (ctx.suppressedOrPurgedSourceIds.has(span.sourceId)) {
      return fail(
        'CAS_SNAPSHOT_MISMATCH',
        `Referenced source ${span.sourceId} is no longer active (suppressed, purged or retracted).`,
      );
    }
    if (ctx.snapshotSourceIds && !ctx.snapshotSourceIds.has(span.sourceId)) {
      return fail(
        'CAS_SNAPSHOT_MISMATCH',
        `Referenced source ${span.sourceId} was not part of the proposal input snapshot.`,
      );
    }

    const source = ctx.sourcesById.get(span.sourceId);
    if (!source) {
      return fail('EVIDENCE_SPAN_MISMATCH', `Referenced source ${span.sourceId} does not exist.`);
    }
    if (source.provenance === 'legacy_import') {
      return fail(
        'LEGACY_HISTORY_NOT_EVIDENCE',
        'Legacy History records cannot be evidence for new Active Memory cognition; recall them explicitly instead.',
      );
    }

    const sliced = source.rawText.slice(span.startOffset, span.endOffset);
    if (
      !Number.isInteger(span.startOffset) ||
      !Number.isInteger(span.endOffset) ||
      span.startOffset < 0 ||
      span.endOffset > source.rawText.length ||
      span.endOffset <= span.startOffset ||
      sliced !== span.quotedText
    ) {
      return fail(
        'EVIDENCE_SPAN_MISMATCH',
        `Evidence span in source ${source.id} does not match exact verbatim text.`,
      );
    }

    if (source.provenance === 'user_confirmation') {
      if (
        source.confirmedFromSourceId === undefined ||
        source.confirmedFromSourceId === source.id ||
        !ctx.sourcesById.has(source.confirmedFromSourceId)
      ) {
        return fail(
          'USER_CONFIRMATION_UNBOUND',
          'A user_confirmation source must bind to the specific original source it confirms.',
        );
      }
    }

    const isFactOrProfile = proposal.candidateKind === 'fact' || proposal.candidateKind === 'profile';

    if (isAssistantSpeaker(source.speaker) && isFactOrProfile) {
      return fail(
        'ASSISTANT_EVIDENCE_FORBIDDEN',
        'Assistant utterances cannot serve as evidence for user fact or profile items.',
      );
    }

    if (isFactOrProfile && source.speaker !== proposal.subject) {
      return fail(
        'SPEAKER_SUBJECT_MISMATCH',
        `Speaker ${source.speaker} does not match target subject ${proposal.subject}.`,
      );
    }

    if (
      source.provenance !== 'user_confirmation' &&
      (source.frame !== 'literal' || source.isRoleplaySegment)
    ) {
      return fail(
        'FRAME_ESCALATION_FORBIDDEN',
        'Non-literal or roleplay-segment evidence cannot create any formal memory type without a separate user_confirmation Source.',
      );
    }

    if (
      source.provenance === 'user_confirmation' &&
      (source.frame !== 'literal' || source.isRoleplaySegment)
    ) {
      return fail(
        'FRAME_ESCALATION_FORBIDDEN',
        'A user_confirmation source must itself be a literal evidence source.',
      );
    }

    if (!seen.has(source.id)) {
      seen.add(source.id);
      effective.push(source);
    }
  }

  const relations: readonly ProposedRelation[] = proposal.proposedRelations ?? [];
  for (const rel of relations) {
    if (ctx.getItemExists !== undefined && !ctx.getItemExists(rel.targetItemId)) {
      return fail(
        'RELATION_TARGET_NOT_FOUND',
        `Proposed relationship target ${rel.targetItemId} does not exist in Active Memory.`,
      );
    }
    if (rel.relationType === 'supports' || rel.relationType === 'cluster_of') {
      const targetKind = ctx.getTargetItemKind?.(rel.targetItemId);
      if (proposal.candidateKind === 'hypothesis' || targetKind === 'hypothesis') {
        return fail(
          'HYPOTHESIS_CANNOT_SUPPORT',
          'Hypothesis items cannot act as supporting evidence, be supported, or be nominated as a cluster node.',
        );
      }
    }
  }

  return { ok: true, effectiveSources: effective };
}
