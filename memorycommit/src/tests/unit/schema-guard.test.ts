import test from 'node:test';
import assert from 'node:assert/strict';
import { validateProposalSchema, type MemoryProposal } from '../../index.js';

function validRaw(): Record<string, unknown> {
  return {
    runId: 'run-1',
    actorId: 'model-1',
    actorType: 'model',
    inputSnapshotHash: 'hash-1',
    candidateKind: 'fact',
    subject: 'user',
    topicSlot: 'preference.food',
    content: 'user likes apples',
    evidenceSpans: [{ sourceId: 'src-1', startOffset: 0, endOffset: 5, quotedText: 'hello' }],
    reason: 'because the user said so',
  };
}

test('schema: a valid proposal passes and preserves the whitelisted fields', () => {
  const raw = {
    ...validRaw(),
    proposedRelations: [{ targetItemId: 'item-1', relationType: 'conflicts' }],
    highImpactDomain: 'health_diagnosis',
    importanceHint: 0.42,
    nominateForConfirm: true,
    requestFalsePositiveReview: false,
  };
  const result = validateProposalSchema(raw);
  assert.equal(result.ok, true);
  assert.equal((result.proposal as MemoryProposal).candidateKind, 'fact');
});

test('schema: non-object payloads are SCHEMA_INVALID', () => {
  for (const value of [null, undefined, 'text', 42, [], true]) {
    const result = validateProposalSchema(value);
    assert.equal(result.ok, false);
    assert.equal(result.reasonCode, 'SCHEMA_INVALID');
  }
});

test('schema: every forbidden/unknown top-level field rejects the whole proposal', () => {
  for (const field of ['status', 'pinned', 'protected', 'never_forget', 'disclosure', 'importance', 'bogusField']) {
    const raw = validRaw();
    raw[field] = field === 'importance' ? 0.99 : 'model-supplied';
    const result = validateProposalSchema(raw);
    assert.equal(result.ok, false, field);
    assert.equal(result.reasonCode, 'UNKNOWN_FIELD', field);
    assert.equal(result.unknownField, field);
    assert.match(result.reasonSummary ?? '', new RegExp(field));
  }
});

test('schema: missing or empty required fields fail', () => {
  const missing = validRaw();
  delete missing.runId;
  assert.equal(validateProposalSchema(missing).reasonCode, 'SCHEMA_INVALID');
  assert.equal(validateProposalSchema({ ...validRaw(), content: '   ' }).reasonCode, 'SCHEMA_INVALID');
  assert.equal(validateProposalSchema({ ...validRaw(), reason: '' }).reasonCode, 'SCHEMA_INVALID');
  assert.equal(validateProposalSchema({ ...validRaw(), actorType: 'human' }).reasonCode, 'SCHEMA_INVALID');
  assert.equal(validateProposalSchema({ ...validRaw(), candidateKind: 'rumor_fabricated_kind' }).reasonCode, 'SCHEMA_INVALID');
  assert.equal(validateProposalSchema({ ...validRaw(), candidateKind: 'observation' }).ok, true);
});

test('schema: evidence spans are shape-checked and trap unknown nested fields', () => {
  assert.equal(validateProposalSchema({ ...validRaw(), evidenceSpans: [] }).reasonCode, 'SCHEMA_INVALID');
  for (const bad of [
    [{ sourceId: 's', startOffset: -1, endOffset: 2, quotedText: 'abc' }],
    [{ sourceId: 's', startOffset: 2, endOffset: 2, quotedText: 'abc' }],
    [{ sourceId: 's', startOffset: 0, endOffset: 2, quotedText: '' }],
    [{ sourceId: '', startOffset: 0, endOffset: 2, quotedText: 'a' }],
    [{ sourceId: 's', startOffset: 0, endOffset: 2, quotedText: 'a', extra: true }],
  ]) {
    const result = validateProposalSchema({ ...validRaw(), evidenceSpans: bad });
    assert.equal(result.ok, false);
  }
  const nested = validateProposalSchema({
    ...validRaw(),
    evidenceSpans: [{ sourceId: 's', startOffset: 0, endOffset: 1, quotedText: 'a', extra: true }],
  });
  assert.equal(nested.reasonCode, 'UNKNOWN_FIELD');
});

test('schema: relation fields are checked and unknown nested keys rejected', () => {
  assert.equal(
    validateProposalSchema({ ...validRaw(), proposedRelations: [{ targetItemId: 'i', relationType: 'nope' }] }).reasonCode,
    'SCHEMA_INVALID',
  );
  assert.equal(
    validateProposalSchema({
      ...validRaw(),
      proposedRelations: [{ targetItemId: 'i', relationType: 'supports', note: 'x' }],
    }).reasonCode,
    'UNKNOWN_FIELD',
  );
  assert.equal(validateProposalSchema({ ...validRaw(), proposedRelations: 'none' }).reasonCode, 'SCHEMA_INVALID');
});

test('schema: importanceHint is bounded but never validated as a gate signal', () => {
  for (const bad of [-0.1, 1.1, Number.NaN, '0.5']) {
    assert.equal(validateProposalSchema({ ...validRaw(), importanceHint: bad }).reasonCode, 'SCHEMA_INVALID');
  }
  assert.equal(validateProposalSchema({ ...validRaw(), importanceHint: 0 }).ok, true);
  assert.equal(validateProposalSchema({ ...validRaw(), importanceHint: 1 }).ok, true);
});

test('schema: unknown highImpactDomain or non-boolean flags fail', () => {
  assert.equal(validateProposalSchema({ ...validRaw(), highImpactDomain: 'made_up' }).reasonCode, 'SCHEMA_INVALID');
  assert.equal(validateProposalSchema({ ...validRaw(), nominateForConfirm: 'yes' }).reasonCode, 'SCHEMA_INVALID');
  assert.equal(validateProposalSchema({ ...validRaw(), requestFalsePositiveReview: 1 }).reasonCode, 'SCHEMA_INVALID');
});
