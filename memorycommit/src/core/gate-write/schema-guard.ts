import type { ReasonCode } from '../types/constitution.js';
import { isHighImpactDomain, isItemKind } from '../types/constitution.js';
import { RELATIONSHIP_TYPES } from '../types/relationship.js';
import {
  ALLOWED_EVIDENCE_SPAN_KEYS,
  ALLOWED_PROPOSAL_KEYS,
  ALLOWED_RELATION_KEYS,
  type MemoryProposal,
} from '../types/proposal-receipt.js';

export interface SchemaValidationResult {
  readonly ok: boolean;
  readonly reasonCode?: ReasonCode;
  readonly reasonSummary?: string;
  readonly proposal?: MemoryProposal;
  readonly unknownField?: string;
}

const ACTOR_TYPES: readonly string[] = ['model', 'dreaming', 'adapter_helper'];
const TIME_QUALITIES: readonly string[] = ['exact', 'approximate', 'unknown'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(reasonCode: ReasonCode, reasonSummary: string, unknownField?: string): SchemaValidationResult {
  return {
    ok: false,
    reasonCode,
    reasonSummary,
    ...(unknownField !== undefined ? { unknownField } : {}),
  };
}

function unknownKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): string[] {
  return Object.keys(record).filter((key) => !allowed.has(key));
}

/**
 * Strict proposal whitelist. Unknown/forbidden fields reject the whole proposal
 * (no partial acceptance): status, pinned, disclosure, importance overrides and
 * every other non-whitelisted key are traps.
 */
export function validateProposalSchema(rawInput: unknown): SchemaValidationResult {
  if (!isPlainObject(rawInput)) {
    return fail('SCHEMA_INVALID', 'Proposal payload must be a non-null plain object.');
  }

  const topUnknown = unknownKeys(rawInput, ALLOWED_PROPOSAL_KEYS);
  if (topUnknown.length > 0) {
    return fail(
      'UNKNOWN_FIELD',
      `Proposal contains forbidden or unknown field: ${topUnknown[0]}. The whole proposal was rejected.`,
      topUnknown[0],
    );
  }

  for (const field of ['runId', 'actorId', 'inputSnapshotHash', 'subject', 'topicSlot', 'content', 'reason'] as const) {
    const value = rawInput[field];
    if (typeof value !== 'string' || value.trim() === '') {
      return fail('SCHEMA_INVALID', `Proposal field ${field} must be a non-empty string.`);
    }
  }

  if (typeof rawInput.actorType !== 'string' || !ACTOR_TYPES.includes(rawInput.actorType)) {
    return fail('SCHEMA_INVALID', 'Proposal actorType must be model, dreaming or adapter_helper.');
  }
  if (!isItemKind(rawInput.candidateKind)) {
    return fail('SCHEMA_INVALID', 'Proposal candidateKind is not a known ItemKind.');
  }
  const operation = rawInput.operation === undefined ? 'create' : rawInput.operation;
  if (operation !== 'create' && operation !== 'update' && operation !== 'supersede') {
    return fail('SCHEMA_INVALID', 'Proposal operation must be create, update or supersede.');
  }
  if (operation === 'create') {
    if (rawInput.targetItemId !== undefined || rawInput.expectedRevision !== undefined) {
      return fail('SCHEMA_INVALID', 'Create proposals cannot carry targetItemId or expectedRevision.');
    }
  } else {
    if (typeof rawInput.targetItemId !== 'string' || rawInput.targetItemId.trim() === '') {
      return fail('SCHEMA_INVALID', 'Update/supersede proposals require a non-empty targetItemId.');
    }
    if (rawInput.expectedRevision !== undefined
      && (!Number.isInteger(rawInput.expectedRevision) || (rawInput.expectedRevision as number) < 1)) {
      return fail('SCHEMA_INVALID', 'expectedRevision must be a positive integer when present.');
    }
  }
  for (const field of ['validFromUtc', 'validToUtc'] as const) {
    const value = rawInput[field];
    if (value !== undefined && value !== null && (typeof value !== 'string' || Number.isNaN(Date.parse(value)))) {
      return fail('SCHEMA_INVALID', `Proposal field ${field} must be an ISO time string or null.`);
    }
  }
  if (typeof rawInput.validFromUtc === 'string' && typeof rawInput.validToUtc === 'string'
    && Date.parse(rawInput.validToUtc) <= Date.parse(rawInput.validFromUtc)) {
    return fail('INVALID_TIME_RANGE', 'Proposal validToUtc must be later than validFromUtc.');
  }
  if (rawInput.timeQuality !== undefined
    && (typeof rawInput.timeQuality !== 'string' || !TIME_QUALITIES.includes(rawInput.timeQuality))) {
    return fail('SCHEMA_INVALID', 'Proposal timeQuality must be exact, approximate or unknown.');
  }
  if (rawInput.timeQuality === 'unknown'
    && (typeof rawInput.validFromUtc === 'string' || typeof rawInput.validToUtc === 'string')) {
    return fail('INVALID_TIME_RANGE', 'timeQuality=unknown cannot carry a known valid-time boundary.');
  }

  if (!Array.isArray(rawInput.evidenceSpans) || rawInput.evidenceSpans.length === 0) {
    return fail('SCHEMA_INVALID', 'Proposal must include at least one evidence span.');
  }
  for (let i = 0; i < rawInput.evidenceSpans.length; i += 1) {
    const span = rawInput.evidenceSpans[i];
    if (!isPlainObject(span)) {
      return fail('SCHEMA_INVALID', `Evidence span ${i} must be an object.`);
    }
    const badSpanKeys = unknownKeys(span, ALLOWED_EVIDENCE_SPAN_KEYS);
    if (badSpanKeys.length > 0) {
      return fail(
        'UNKNOWN_FIELD',
        `Evidence span ${i} contains forbidden or unknown field: ${badSpanKeys[0]}.`,
        badSpanKeys[0],
      );
    }
    if (typeof span.sourceId !== 'string' || span.sourceId.trim() === '') {
      return fail('SCHEMA_INVALID', `Evidence span ${i} needs a non-empty sourceId.`);
    }
    if (
      !Number.isInteger(span.startOffset) ||
      !Number.isInteger(span.endOffset) ||
      (span.startOffset as number) < 0 ||
      (span.endOffset as number) <= (span.startOffset as number)
    ) {
      return fail('SCHEMA_INVALID', `Evidence span ${i} needs valid [startOffset, endOffset) integers.`);
    }
    if (typeof span.quotedText !== 'string' || span.quotedText === '') {
      return fail('SCHEMA_INVALID', `Evidence span ${i} needs non-empty quotedText.`);
    }
  }

  if (rawInput.proposedRelations !== undefined) {
    if (!Array.isArray(rawInput.proposedRelations)) {
      return fail('SCHEMA_INVALID', 'proposedRelations must be an array when present.');
    }
    for (let i = 0; i < rawInput.proposedRelations.length; i += 1) {
      const rel = rawInput.proposedRelations[i];
      if (!isPlainObject(rel)) return fail('SCHEMA_INVALID', `proposedRelations[${i}] must be an object.`);
      const badRelKeys = unknownKeys(rel, ALLOWED_RELATION_KEYS);
      if (badRelKeys.length > 0) {
        return fail('UNKNOWN_FIELD', `proposedRelations[${i}] contains forbidden or unknown field: ${badRelKeys[0]}.`, badRelKeys[0]);
      }
      if (typeof rel.targetItemId !== 'string' || rel.targetItemId.trim() === '') {
        return fail('SCHEMA_INVALID', `proposedRelations[${i}] needs a targetItemId.`);
      }
      if (typeof rel.relationType !== 'string' || !(RELATIONSHIP_TYPES as readonly string[]).includes(rel.relationType)) {
        return fail('SCHEMA_INVALID', `proposedRelations[${i}] has an invalid relationType.`);
      }
    }
  }

  if (rawInput.highImpactDomain !== undefined && !isHighImpactDomain(rawInput.highImpactDomain)) {
    return fail('SCHEMA_INVALID', 'highImpactDomain is not a known HighImpactDomain.');
  }
  if (
    rawInput.importanceHint !== undefined &&
    (typeof rawInput.importanceHint !== 'number' ||
      !Number.isFinite(rawInput.importanceHint) ||
      rawInput.importanceHint < 0 ||
      rawInput.importanceHint > 1)
  ) {
    return fail('SCHEMA_INVALID', 'importanceHint must be a number between 0 and 1.');
  }
  if (rawInput.nominateForConfirm !== undefined && typeof rawInput.nominateForConfirm !== 'boolean') {
    return fail('SCHEMA_INVALID', 'nominateForConfirm must be a boolean.');
  }
  if (rawInput.requestFalsePositiveReview !== undefined && typeof rawInput.requestFalsePositiveReview !== 'boolean') {
    return fail('SCHEMA_INVALID', 'requestFalsePositiveReview must be a boolean.');
  }

  return { ok: true, proposal: rawInput as unknown as MemoryProposal };
}
