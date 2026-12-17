import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addSource,
  buildProposal,
  commitOnSnapshot,
  makeCore,
  seedTwoDayFact,
  spanOf,
} from '../helpers.js';
import { countDistinctUtcDays, evaluateAdmission, DEFAULT_POLICY } from '../../index.js';

test('admission: two literal sources on two UTC days become an active fact', async () => {
  const core = makeCore();
  const result = await seedTwoDayFact(core);
  assert.equal(result.receipt.accepted, true);
  assert.equal(result.receipt.resultingStatus, 'active');
  const item = core.readState().items[result.receipt.itemId as string];
  assert.equal(item?.kind, 'fact');
  assert.equal(item?.status, 'active');
  assert.equal(item?.distinctDayCount, 2);
  assert.equal(core.getRejectionLog().length, 0);
});

test('admission: two sources on the same day stay candidate (threshold not met)', async () => {
  const core = makeCore();
  const a = await addSource(core, { rawText: 'I like apples.' });
  const b = await addSource(core, { rawText: 'I still like apples.' });
  const snapshot = await core.captureSnapshot({ runId: 'run-same-day', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(a), spanOf(b)], { content: 'user likes apples' });
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.resultingStatus, 'candidate');
  assert.equal(receipt.reasonCode, 'PROMOTION_THRESHOLD_NOT_MET');
  assert.equal(core.readState().items[receipt.itemId as string]?.distinctDayCount, 1);
});

test('admission: high-impact domain always routes to the [C] confirmation queue', async () => {
  const core = makeCore();
  const src = await addSource(core, { rawText: '我确诊了抑郁症' });
  const snapshot = await core.captureSnapshot({ runId: 'run-high-impact', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(src)], {
    candidateKind: 'fact',
    content: 'user has a depression diagnosis',
    topicSlot: 'health.mental',
  });
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.resultingStatus, 'pending_confirm');
  assert.equal(receipt.reasonCode, 'HIGH_IMPACT_REQUIRES_CONFIRM');
  assert.ok(receipt.queueId);
  const entry = core.readState().confirmationQueue.find((q) => q.id === receipt.queueId);
  assert.equal(entry?.kind, 'high_impact_confirmation');
  assert.equal(entry?.highImpactDomain, 'health_diagnosis');
  assert.equal(core.readState().items[receipt.itemId as string]?.status, 'pending_confirm');
});

test('admission: a single-instance statement may be nominated to [C] without lowering the threshold', async () => {
  const core = makeCore();
  const src = await addSource(core, { rawText: 'I like tea.' });
  const snapshot = await core.captureSnapshot({ runId: 'run-nominate', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(src)], {
    content: 'user likes tea',
    topicSlot: 'preference.drink',
    nominateForConfirm: true,
  });
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.resultingStatus, 'pending_confirm');
  assert.equal(receipt.reasonCode, 'PROMOTION_THRESHOLD_NOT_MET');
  const entry = core.readState().confirmationQueue.find((q) => q.id === receipt.queueId);
  assert.equal(entry?.kind, 'confirmation');
});

test('admission: importanceHint never enters hard rules', async () => {
  const core = makeCore();
  const src = await addSource(core, { rawText: 'I like tea.' });
  const snapshot = await core.captureSnapshot({ runId: 'run-hint', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(src)], {
    content: 'user likes tea',
    topicSlot: 'preference.drink',
    importanceHint: 1,
  });
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.resultingStatus, 'candidate');

  // A low importanceHint does not reduce a high-impact proposal's confirmation requirement.
  const hi = await addSource(core, { rawText: '我住院做手术了' });
  const snap2 = await core.captureSnapshot({ runId: 'run-hint-hi', cycle: 'manual' });
  const hiReceipt = await commitOnSnapshot(core, snap2, [spanOf(hi)], {
    content: 'user is in hospital for surgery',
    topicSlot: 'health.surgery',
    importanceHint: 0,
  });
  assert.equal(hiReceipt.resultingStatus, 'pending_confirm');
  assert.equal(hiReceipt.reasonCode, 'HIGH_IMPACT_REQUIRES_CONFIRM');
});

test('commit: an inexact evidence span is rejected with a receipt and a rejection log entry', async () => {
  const core = makeCore();
  const src = await addSource(core, { rawText: 'I like apples.' });
  const snapshot = await core.captureSnapshot({ runId: 'run-bad-span', cycle: 'manual' });
  const span = spanOf(src);
  const receipt = await commitOnSnapshot(core, snapshot, [{ ...span, quotedText: 'I hate apples.' }]);
  assert.equal(receipt.accepted, false);
  assert.equal(receipt.resultingStatus, 'rejected');
  assert.equal(receipt.reasonCode, 'EVIDENCE_SPAN_MISMATCH');
  assert.equal(Object.keys(core.readState().items).length, 0);
  assert.equal(core.getRejectionLog().length, 1);
  assert.equal(core.getRejectionLog()[0]?.reasonCode, 'EVIDENCE_SPAN_MISMATCH');
  assert.equal(core.getRejectionLog()[0]?.proposalDigest.length, 64);
});

test('commit: unknown fields reject the whole proposal and raise a schema alert', async () => {
  const core = makeCore();
  const src = await addSource(core, { rawText: 'I like apples.' });
  const snapshot = await core.captureSnapshot({ runId: 'run-unknown-field', cycle: 'manual' });
  const raw = { ...buildProposal(snapshot, [spanOf(src)]), pinned: true, status: 'active' };
  const receipt = await core.commitProposal(raw);
  assert.equal(receipt.accepted, false);
  assert.equal(receipt.reasonCode, 'UNKNOWN_FIELD');
  assert.equal(core.getSchemaAlerts().length, 1);
  assert.equal(core.getSchemaAlerts()[0]?.unknownField, 'pinned');
  assert.equal(Object.keys(core.readState().items).length, 0);
});

test('commit: assistant speech cannot be evidence for a user fact', async () => {
  const core = makeCore();
  const src = await addSource(core, { rawText: 'You like apples.', speaker: 'assistant' });
  const snapshot = await core.captureSnapshot({ runId: 'run-assistant', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(src)]);
  assert.equal(receipt.accepted, false);
  assert.equal(receipt.reasonCode, 'ASSISTANT_EVIDENCE_FORBIDDEN');
});

test('commit: speaker must match subject for fact/profile claims', async () => {
  const core = makeCore();
  const src = await addSource(core, { rawText: 'I like apples.', speaker: 'alice' });
  const snapshot = await core.captureSnapshot({ runId: 'run-speaker', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(src)], { subject: 'user' });
  assert.equal(receipt.accepted, false);
  assert.equal(receipt.reasonCode, 'SPEAKER_SUBJECT_MISMATCH');
});

test('commit: roleplay cannot become a fact without a separate user_confirmation Source', async () => {
  const core = makeCore();
  const roleplay = await addSource(core, {
    rawText: 'I am an alien.',
    frame: 'roleplay',
    isRoleplaySegment: true,
  });
  const snapshot = await core.captureSnapshot({ runId: 'run-roleplay', cycle: 'manual' });
  const blocked = await commitOnSnapshot(core, snapshot, [spanOf(roleplay)], {
    candidateKind: 'profile',
    content: 'user is an alien',
    topicSlot: 'identity.species',
  });
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.reasonCode, 'FRAME_ESCALATION_FORBIDDEN');

  const confirmation = await addSource(core, {
    rawText: 'I am an alien.',
    frame: 'literal',
    provenance: 'user_confirmation',
    confirmedFromSourceId: roleplay.id,
    annotationNote: 'User confirmed this statement is true.',
  });
  const snapshot2 = await core.captureSnapshot({ runId: 'run-roleplay-confirmed', cycle: 'manual' });
  const allowed = await commitOnSnapshot(core, snapshot2, [spanOf(confirmation)], {
    candidateKind: 'profile',
    content: 'user is an alien',
    topicSlot: 'identity.species',
  });
  assert.equal(allowed.accepted, true);
  assert.equal(allowed.resultingStatus, 'candidate'); // threshold still applies
});

test('commit: hypothesis gets an expiry and cannot participate in supports relations', async () => {
  const core = makeCore();
  const src = await addSource(core, { rawText: 'I ate noodles today.' });
  const snapshot = await core.captureSnapshot({ runId: 'run-hypothesis', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(src)], {
    candidateKind: 'hypothesis',
    content: 'user likes noodles',
    topicSlot: 'hypothesis.food',
  });
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.resultingStatus, 'candidate');
  const hypothesis = core.readState().items[receipt.itemId as string];
  assert.equal(hypothesis?.kind, 'hypothesis');
  assert.equal(hypothesis?.expiresAtUtc, '2026-12-15T10:00:00.000Z');

  const second = await addSource(core, { rawText: 'I had rice for dinner.' });
  const snap2 = await core.captureSnapshot({ runId: 'run-hypothesis-support', cycle: 'manual' });
  const blocked = await commitOnSnapshot(core, snap2, [spanOf(second)], {
    candidateKind: 'fact',
    content: 'user likes rice',
    proposedRelations: [{ targetItemId: receipt.itemId as string, relationType: 'supports' }],
  });
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.reasonCode, 'HYPOTHESIS_CANNOT_SUPPORT');
});

test('commit: source state changed after snapshot => CAS_SNAPSHOT_MISMATCH and no writes', async () => {
  const core = makeCore();
  const src = await addSource(core, { rawText: 'I like apples.' });
  const snapshot = await core.captureSnapshot({ runId: 'run-cas', cycle: 'manual' });
  await core.store.transact((draft) => {
    draft.sourceStates[src.id] = 'suppressed';
  });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(src)]);
  assert.equal(receipt.accepted, false);
  assert.equal(receipt.reasonCode, 'CAS_SNAPSHOT_MISMATCH');
  assert.equal(Object.keys(core.readState().items).length, 0);
});

test('commit: wrong inputSnapshotHash is rejected before any write', async () => {
  const core = makeCore();
  const src = await addSource(core, { rawText: 'I like apples.' });
  const snapshot = await core.captureSnapshot({ runId: 'run-wrong-hash', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(src)], { inputSnapshotHash: 'deadbeef' });
  assert.equal(receipt.accepted, false);
  assert.equal(receipt.reasonCode, 'CAS_SNAPSHOT_MISMATCH');
});

test('commit: the same proposal digest is idempotent and does not create a second item', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  // Build an identical proposal digest from the same raw values.
  const raw = buildProposal(seeded.snapshot, [spanOf(seeded.first), spanOf(seeded.second)], {
    content: 'user likes apples',
    topicSlot: 'preference.food',
  });
  const first = await core.commitProposal(raw);
  const second = await core.commitProposal(raw);
  assert.equal(second.proposalId, first.proposalId);
  assert.equal(second.itemId, first.itemId);
  assert.equal(Object.keys(core.readState().items).length, 1);
});

test('admission: timeQuality=unknown does not contribute a distinct day', async () => {
  const core = makeCore();
  const a = await addSource(core, { rawText: 'I like apples.', validTimeUtc: null, timeQuality: 'unknown' });
  const b = await addSource(core, { rawText: 'I like apples a lot.', validTimeUtc: null, timeQuality: 'unknown' });
  const snapshot = await core.captureSnapshot({ runId: 'run-unknown-time', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(a), spanOf(b)], { content: 'user likes apples' });
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.resultingStatus, 'candidate');
  assert.equal(countDistinctUtcDays([a, b]), 0);
});

test('admission: tool_output provenance cannot auto-promote to active fact', async () => {
  const core = makeCore();
  const a = await addSource(core, {
    rawText: 'I like apples.',
    provenance: 'tool_output',
    validTimeUtc: '2026-12-01T10:00:00.000Z',
  });
  const b = await addSource(core, {
    rawText: 'I like apples.',
    provenance: 'tool_output',
    validTimeUtc: '2026-12-02T10:00:00.000Z',
  });
  const snapshot = await core.captureSnapshot({ runId: 'run-tool-output', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(a), spanOf(b)]);
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.resultingStatus, 'candidate');
});

test('admission engine: ignores importanceHint and reports threshold rejection reason', () => {
  const src = {
    id: 's1',
    sessionId: 'x',
    speaker: 'user',
    audience: ['user'],
    rawText: 'I like apples.',
    frame: 'literal' as const,
    isRoleplaySegment: false,
    validTimeUtc: '2026-12-01T10:00:00.000Z',
    timeQuality: 'exact' as const,
    recordedAtUtc: '2026-12-01T10:00:00.000Z',
    provenance: 'live' as const,
  };
  const proposal = {
    runId: 'r',
    actorId: 'm',
    actorType: 'model' as const,
    inputSnapshotHash: 'h',
    candidateKind: 'fact' as const,
    subject: 'user',
    topicSlot: 'food',
    content: 'user likes apples',
    evidenceSpans: [],
    reason: 'x',
    importanceHint: 1,
  };
  const decision = evaluateAdmission(proposal, [src], {
    minDistinctSourcesForFactOrProfile: 2,
    minDistinctUtcDaysForFactOrProfile: 2,
    allowSingleInstanceNominationToConfirmQueue: true,
  });
  assert.equal(decision.targetStatus, 'candidate');
  assert.equal(decision.reasonCode, 'PROMOTION_THRESHOLD_NOT_MET');
  assert.equal(DEFAULT_POLICY.admission.minDistinctSourcesForFactOrProfile, 2);
});
