import test from 'node:test';
import assert from 'node:assert/strict';
import { assessMemoryQuality } from '../../core/quality.js';
import { aggregateTimeQuality, earliestValidFrom, isValidityExpired } from '../../core/dual-time.js';
import { traverseRelationships } from '../../core/relationship-graph.js';
import type { MemoryRelationship } from '../../core/types/relationship.js';
import type { MemorySource } from '../../core/types/source-item.js';
import { addSource, commitOnSnapshot, FIXED_NOW, forgetAfterVerifiedPurge, makeCore, makePurgeVerifiedCore, seedTwoDayFact, spanOf } from '../helpers.js';

function fakeSource(over: Partial<MemorySource> = {}): MemorySource {
  return {
    id: 'qsrc',
    sessionId: 's',
    speaker: 'owner',
    audience: ['owner'],
    rawText: 'raw',
    frame: 'literal',
    isRoleplaySegment: false,
    validTimeUtc: FIXED_NOW,
    timeQuality: 'exact',
    recordedAtUtc: FIXED_NOW,
    provenance: 'live',
    ...over,
  };
}

test('quality: reliability, source quality and maturity are independent dimensions', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const item = core.readState().items[seeded.receipt.itemId as string]!;
  const sources = [seeded.first, seeded.second];
  const profile = assessMemoryQuality(item, sources);
  assert.equal(profile.reliability, 'medium');
  assert.equal(profile.sourceQuality, 'moderate');
  assert.equal(profile.maturity, 'developing');
  assert.equal(profile.timeQuality, 'exact');
  assert.equal(profile.lifecycleStatus, 'active');
  const high = assessMemoryQuality({ ...item, distinctDayCount: 3, supportingSourceIds: ['a', 'b', 'c'] }, [fakeSource({ provenance: 'user_confirmation' })]);
  assert.equal(high.reliability, 'high');
  assert.equal(high.sourceQuality, 'strong');
  assert.equal(high.maturity, 'established');
  const { timeQuality: _oldTimeQuality, ...withoutTimeQuality } = item;
  const weak = assessMemoryQuality({ ...withoutTimeQuality, distinctDayCount: 1, supportingSourceIds: ['a'], status: 'candidate' }, [fakeSource({ provenance: 'tool_output' })]);
  assert.equal(weak.reliability, 'low');
  assert.equal(weak.sourceQuality, 'weak');
  assert.equal(weak.maturity, 'initial');
  assert.equal(weak.timeQuality, 'unknown');
  assert.equal(assessMemoryQuality(item, []).sourceQuality, 'weak');
});

test('dual time: aggregation never turns unknown time into exact, earliest start is used', () => {
  assert.equal(aggregateTimeQuality([]), 'unknown');
  assert.equal(aggregateTimeQuality([fakeSource()]), 'exact');
  assert.equal(aggregateTimeQuality([fakeSource({ timeQuality: 'unknown' })]), 'unknown');
  assert.equal(aggregateTimeQuality([fakeSource(), fakeSource({ timeQuality: 'unknown' })]), 'approximate');
  assert.equal(earliestValidFrom([fakeSource({ validTimeUtc: '2026-12-02T00:00:00.000Z' }), fakeSource({ validTimeUtc: '2026-12-01T00:00:00.000Z' })]), '2026-12-01T00:00:00.000Z');
  assert.equal(earliestValidFrom([fakeSource({ timeQuality: 'unknown' })]), null);
  assert.equal(earliestValidFrom([fakeSource({ validTimeUtc: 'not-a-date' })]), null);
  assert.equal(isValidityExpired({}, '2026-01-01T00:00:00.000Z'), false);
  assert.equal(isValidityExpired({ validToUtc: '2026-01-01T00:00:00.000Z' }, '2026-01-02T00:00:00.000Z'), true);
  assert.equal(isValidityExpired({ validToUtc: '2026-01-03T00:00:00.000Z' }, '2026-01-02T00:00:00.000Z'), false);
});

test('dual time: expired valid-time items leave default search while recorded time stays distinct', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const before = core.readState().items[id]!;
  assert.equal(before.recordedAtUtc, FIXED_NOW);
  assert.equal(before.validFromUtc, '2026-12-01T10:00:00.000Z');
  assert.equal(core.search('apples', 5).length, 1);
  await core.store.transact((draft) => {
    draft.items[id] = { ...draft.items[id]!, validToUtc: '2026-12-01T09:00:00.000Z' };
  });
  assert.equal(core.search('apples', 5).length, 0);
  assert.equal(core.readState().items[id]?.recordedAtUtc, FIXED_NOW);
});

test('relationships: accepted proposals persist typed edges with evidence and traversal is bounded', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const targetId = seeded.receipt.itemId as string;
  const src = await addSource(core, { rawText: 'Apples are a good snack.' });
  const snap = await core.captureSnapshot({ runId: 'rel-run-1', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snap, [spanOf(src)], {
    content: 'Apples are a good snack', candidateKind: 'lesson', topicSlot: 'food.snack',
    proposedRelations: [{ targetItemId: targetId, relationType: 'supports' }],
  });
  assert.equal(receipt.accepted, true);
  const newId = receipt.itemId as string;
  const edges = core.listRelationships(newId);
  assert.equal(edges.length, 1);
  assert.equal(edges[0]?.fromItemId, newId);
  assert.equal(edges[0]?.toItemId, targetId);
  assert.equal(edges[0]?.type, 'supports');
  assert.equal(edges[0]?.createdBy, 'proposal');
  assert.equal(edges[0]?.sourceIds[0], src.id);
  assert.equal(edges[0]?.evidenceSpans[0]?.quotedText, 'Apples are a good snack.');
  assert.equal(core.listRelationships().length, 1);
  const outward = core.traverseRelationships(newId, { maxHops: 1 });
  assert.equal(outward.length, 1);
  assert.equal(outward[0]?.itemId, targetId);
  assert.equal(outward[0]?.direction, 'outgoing');
  const inward = core.traverseRelationships(targetId, { maxHops: 1 });
  assert.equal(inward[0]?.direction, 'incoming');
  assert.equal(inward[0]?.itemId, newId);
  assert.equal(core.traverseRelationships(newId, { maxHops: 0 }).length, 0);
  assert.equal(core.traverseRelationships(newId, { types: ['conflicts'] }).length, 0);
  assert.equal(core.traverseRelationships(newId, { types: ['supports'] }).length, 1);
  assert.equal(core.traverseRelationships(newId, { limit: 1 }).length, 1);
  assert.equal(core.traverseRelationships('nobody').length, 0);
});

test('relationships: missing targets reject the whole proposal and leave no edge', async () => {
  const core = makeCore();
  const src = await addSource(core, { rawText: 'Some evidence sentence.' });
  const snap = await core.captureSnapshot({ runId: 'rel-run-2', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snap, [spanOf(src)], {
    content: 'some claim', candidateKind: 'lesson', topicSlot: 'x',
    proposedRelations: [{ targetItemId: 'missing-target', relationType: 'related' }],
  });
  assert.equal(receipt.accepted, false);
  assert.equal(receipt.reasonCode, 'RELATION_TARGET_NOT_FOUND');
  assert.equal(Object.keys(core.readState().items).length, 0);
  assert.equal(core.listRelationships().length, 0);
});

test('relationships: duplicate relation entries in one proposal collapse to one edge', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const targetId = seeded.receipt.itemId as string;
  const src = await addSource(core, { rawText: 'A duplicate edge test.' });
  const snap = await core.captureSnapshot({ runId: 'rel-run-3', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snap, [spanOf(src)], {
    content: 'duplicate edge test', candidateKind: 'lesson', topicSlot: 'x',
    proposedRelations: [
      { targetItemId: targetId, relationType: 'related' },
      { targetItemId: targetId, relationType: 'related' },
    ],
  });
  assert.equal(receipt.accepted, true);
  assert.equal(core.listRelationships(receipt.itemId as string).length, 1);
});

test('relationships: forgetting an endpoint removes incident edges from the active store', async () => {
  const core = makePurgeVerifiedCore();
  const seeded = await seedTwoDayFact(core);
  const targetId = seeded.receipt.itemId as string;
  const src = await addSource(core, { rawText: 'Another relation to forget.' });
  const snap = await core.captureSnapshot({ runId: 'rel-run-4', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snap, [spanOf(src)], {
    content: 'another relation to forget', candidateKind: 'lesson', topicSlot: 'x',
    proposedRelations: [{ targetItemId: targetId, relationType: 'related' }],
  });
  assert.equal(core.listRelationships().length, 1);
  await forgetAfterVerifiedPurge(core, receipt.itemId as string);
  assert.equal(core.listRelationships().length, 0);
  assert.equal(core.listRelationships(targetId).length, 0);
});

test('relationship graph traversal handles cycles, directions and limits', () => {
  const mk = (id: string, from: string, to: string, type: MemoryRelationship['type']): MemoryRelationship => ({
    id, fromItemId: from, toItemId: to, type, createdAtUtc: FIXED_NOW, sourceIds: [], evidenceSpans: [], createdBy: 'system',
  });
  const rels = [mk('r1', 'a', 'b', 'related'), mk('r2', 'b', 'c', 'causes'), mk('r3', 'c', 'b', 'related')];
  const nodes = traverseRelationships(rels, 'a', { maxHops: 5 });
  assert.deepEqual(nodes.map((n) => [n.itemId, n.depth, n.direction]), [['b', 1, 'outgoing'], ['c', 2, 'outgoing']]);
  assert.equal(traverseRelationships(rels, 'a', { maxHops: 2, limit: 1 }).length, 1);
  assert.equal(traverseRelationships([], 'a').length, 0);
});
