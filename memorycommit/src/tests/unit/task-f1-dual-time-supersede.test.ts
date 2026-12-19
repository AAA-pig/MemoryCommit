import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateTimeQuality, dualTimeKindClass, earliestValidFrom, isValidityExpired, isValidityInForce, isValidityNotYetStarted, resolveDualTime } from '../../core/dual-time.js';
import { validateProposalSchema } from '../../core/gate-write/schema-guard.js';
import { addSource, commitOnSnapshot, FIXED_NOW, makeCore, seedTwoDayFact, spanOf } from '../helpers.js';

test('Task F1 dual time: offsets use instants, future valid time is excluded, and unknown quality never invents dates', async () => {
  assert.equal(isValidityExpired({ validToUtc: '2026-12-01T08:00:00+08:00' }, '2026-12-01T00:00:00.000Z'), true);
  assert.equal(isValidityExpired({ validToUtc: '2026-12-01T09:00:00+08:00' }, '2026-12-01T00:00:00.000Z'), false);
  assert.equal(isValidityNotYetStarted({ validFromUtc: '2026-12-02T00:00:00.000Z' }, '2026-12-01T00:00:00.000Z'), true);
  assert.equal(isValidityInForce({ validFromUtc: '2026-12-02T00:00:00.000Z' }, '2026-12-01T00:00:00.000Z'), false);
  assert.equal(isValidityInForce({ validFromUtc: null, validToUtc: null }, '2026-12-01T00:00:00.000Z'), true);
  assert.equal(dualTimeKindClass('state'), 'current');
  assert.equal(dualTimeKindClass('experience'), 'event');
  assert.equal(dualTimeKindClass('fact'), 'durable');
  const core = makeCore();
  const unknown = await addSource(core, { rawText: 'time is unknown here.', validTimeUtc: null, timeQuality: 'unknown' });
  const exact = await addSource(core, { rawText: 'time is exact.', validTimeUtc: '2026-12-01T10:00:00.000Z' });
  assert.equal(aggregateTimeQuality([unknown]), 'unknown');
  assert.equal(aggregateTimeQuality([unknown, exact]), 'approximate');
  assert.equal(earliestValidFrom([unknown]), null);
  assert.deepEqual(resolveDualTime({}, [unknown]), { validFromUtc: null, validToUtc: null, timeQuality: 'unknown' });
  const knownFromUnknownSource = resolveDualTime({ validFromUtc: '2026-12-02T00:00:00.000Z' }, [unknown]);
  assert.equal(knownFromUnknownSource.timeQuality, 'approximate');
  const noDate = resolveDualTime({ timeQuality: 'exact' }, [unknown]);
  assert.equal(noDate.timeQuality, 'unknown');
  assert.equal(noDate.validFromUtc, null);
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  await core.store.transact((draft) => { draft.items[id] = { ...draft.items[id]!, validFromUtc: '2027-01-01T00:00:00.000Z' }; });
  assert.equal(core.search('apples', 5).some((hit) => hit.item.id === id), false);
  const snapshot = await core.captureSnapshot({ runId: 'f1-future-valid', cycle: 'manual' });
  assert.equal(snapshot.items.some((item) => item.id === id), false);
  await core.store.transact((draft) => { draft.items[id] = { ...draft.items[id]!, validFromUtc: FIXED_NOW, validToUtc: '2026-12-01T08:00:00+08:00' }; });
  assert.equal(core.search('apples', 5).some((hit) => hit.item.id === id), false);
  assert.equal(core.readState().items[id]?.recordedAtUtc, FIXED_NOW);
});

test('Task F1 proposal schema: supersede requires a target and unknown quality cannot carry a boundary', () => {
  const base = { runId: 'r', actorId: 'm', actorType: 'model', inputSnapshotHash: 'h', candidateKind: 'fact', subject: 'user', topicSlot: 't', content: 'c', evidenceSpans: [{ sourceId: 's', startOffset: 0, endOffset: 1, quotedText: 'c' }], reason: 'r' };
  assert.equal(validateProposalSchema({ ...base, operation: 'supersede' }).ok, false);
  assert.equal(validateProposalSchema({ ...base, operation: 'supersede', targetItemId: 'item_000001' }).ok, true);
  assert.equal(validateProposalSchema({ ...base, operation: 'update', targetItemId: 'item_000001', expectedRevision: 0 }).ok, false);
  assert.equal(validateProposalSchema({ ...base, operation: 'forget' }).ok, false);
  assert.equal(validateProposalSchema({ ...base, timeQuality: 'unknown', validFromUtc: '2026-12-01T00:00:00.000Z' }).reasonCode, 'INVALID_TIME_RANGE');
  assert.equal(validateProposalSchema({ ...base, validFromUtc: '2026-12-01T10:00:00+08:00', validToUtc: '2026-12-01T00:00:00.000Z' }).reasonCode, 'INVALID_TIME_RANGE');
});

test('Task F1 proposal lifecycle: supersede retains the prior view as history, CAS-checks revision, and blocks stale retries', async () => {
  let now = FIXED_NOW;
  const core = makeCore({ nowUtc: () => now });
  const seeded = await seedTwoDayFact(core);
  assert.equal(seeded.receipt.accepted, true);
  const oldId = seeded.receipt.itemId as string;
  assert.equal(core.readState().items[oldId]?.revision, 1);
  now = '2026-12-05T10:00:00.000Z';
  const first = await addSource(core, { rawText: 'I now prefer pears.', validTimeUtc: now, recordedAtUtc: now });
  const second = await addSource(core, { rawText: 'Pears are my favourite fruit.', validTimeUtc: '2026-12-06T10:00:00.000Z', recordedAtUtc: now });
  const snapshot = await core.captureSnapshot({ runId: 'f1-supersede-1', cycle: 'manual' });
  const wrongRevision = await commitOnSnapshot(core, snapshot, [spanOf(first), spanOf(second)], {
    operation: 'supersede', targetItemId: oldId, expectedRevision: 99, content: 'user prefers pears', topicSlot: 'preference.fruit',
  });
  assert.equal(wrongRevision.accepted, false);
  assert.equal(wrongRevision.reasonCode, 'CAS_SNAPSHOT_MISMATCH');
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(first), spanOf(second)], {
    operation: 'supersede', targetItemId: oldId, expectedRevision: 1, content: 'user prefers pears', topicSlot: 'preference.fruit',
  });
  assert.equal(receipt.accepted, true, JSON.stringify(receipt));
  const newId = receipt.itemId as string;
  const oldAfter = core.readState().items[oldId]!;
  const newItem = core.readState().items[newId]!;
  assert.equal(oldAfter.status, 'superseded');
  assert.equal(oldAfter.supersededBy, newId);
  assert.equal(oldAfter.supersededAtUtc, now);
  assert.equal(oldAfter.recordedAtUtc, FIXED_NOW);
  assert.equal(oldAfter.revisedAtUtc, now);
  assert.equal(newItem.supersedes, oldId);
  assert.equal(newItem.revision, 2);
  assert.equal(newItem.recordedAtUtc, now);
  assert.equal(newItem.revisedAtUtc, now);
  assert.deepEqual(core.getRevisionHistory(newId).map((item) => item.id), [oldId, newId]);
  assert.ok(core.listRelationships(newId).some((rel) => rel.type === 'supersedes' && rel.toItemId === oldId));
  assert.equal(core.search('apples', 5).some((hit) => hit.item.id === oldId), false);
  const stale = await commitOnSnapshot(core, snapshot, [spanOf(first)], {
    operation: 'supersede', targetItemId: oldId, expectedRevision: 1, content: 'stale retry', topicSlot: 'preference.fruit',
  });
  assert.equal(stale.accepted, false);
  assert.equal(stale.reasonCode, 'UPDATE_TARGET_NOT_ACTIVE');
});

test('Task F1 proposal lifecycle: update keeps topic continuity, requires current revision, and leaves rejected state untouched', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const oldId = seeded.receipt.itemId as string;
  const src = await addSource(core, { rawText: 'I like green apples too.', validTimeUtc: '2026-12-03T10:00:00.000Z' });
  const snapshot = await core.captureSnapshot({ runId: 'f1-update-1', cycle: 'manual' });
  const mismatch = await commitOnSnapshot(core, snapshot, [spanOf(src)], { operation: 'update', targetItemId: oldId, expectedRevision: 1, content: 'user likes green apples', topicSlot: 'different.slot' });
  assert.equal(mismatch.accepted, false);
  assert.equal(mismatch.reasonCode, 'UPDATE_TARGET_MISMATCH');
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(src)], { operation: 'update', targetItemId: oldId, expectedRevision: 1, content: 'user likes green apples' });
  assert.equal(receipt.accepted, true, JSON.stringify(receipt));
  const newId = receipt.itemId as string;
  assert.equal(core.readState().items[oldId]?.status, 'superseded');
  assert.equal(core.readState().items[newId]?.revision, 2);
  assert.ok(core.listRelationships(newId).some((rel) => rel.type === 'updates' && rel.toItemId === oldId));
  const stale = await commitOnSnapshot(core, snapshot, [spanOf(src)], { operation: 'update', targetItemId: newId, expectedRevision: 1, content: 'stale update' });
  assert.equal(stale.accepted, false);
});
