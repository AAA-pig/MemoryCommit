import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { makeTombstoneFromContent, openMemoryCore, selectLegacyImportCandidateIds } from '../../index.js';
import type { MemoryItem } from '../../index.js';
import { addSource, commitOnSnapshot, forgetAfterVerifiedPurge, makeCore, seedTwoDayFact, spanOf } from '../helpers.js';

function item(id: string, status: 'candidate' | 'active', sourceIds: string[]): MemoryItem {
  return {
    id, namespace: 'user_memory', kind: 'fact', status, subject: 'user', topicSlot: 'legacy.test',
    content: 'legacy candidate ' + id, disclosure: 'D1', evidenceSpans: [],
    supportingSourceIds: sourceIds, distinctDayCount: sourceIds.length ? 1 : 0,
    corePinned: false, createdAtUtc: '2026-12-01T00:00:00.000Z', updatedAtUtc: '2026-12-01T00:00:00.000Z',
    createdSeq: 1, lastAccessSeq: 1, importanceHint: 0.5,
  };
}

test('legacy promotion: explicit audited candidate→active skips live-source candidate and preserves side data', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.test-tmp-'));
  try {
    const statePath = join(dir, 'state.json');
    const NOW = '2026-12-17T12:00:00.000Z';
    const core = await openMemoryCore(statePath, { nowUtc: () => NOW });
    await core.recordSource({ id: 'legacy-src', sessionId: 's', speaker: 'user', rawText: 'legacy source', provenance: 'legacy_import' });
    await core.recordSource({ id: 'live-src', sessionId: 's', speaker: 'user', rawText: 'live source', provenance: 'live' });
    await core.store.transact((draft) => {
      for (const id of ['legacy-1', 'legacy-2', 'legacy-3']) draft.items[id] = item(id, 'candidate', ['legacy-src']);
      draft.items['live-candidate'] = item('live-candidate', 'candidate', ['live-src']);
      draft.items['already-active'] = item('already-active', 'active', ['legacy-src']);
      draft.tombstones.push(makeTombstoneFromContent({
        tombstoneId: 'tomb-keep', content: 'unrelated tombstone text', salt: draft.salt,
        originReason: 'user_purge', createdAtUtc: NOW, retainUntilUtc: '9999-12-31T23:59:59.999Z',
      }));
      draft.confirmationQueue.push({ id: 'queue-keep', kind: 'confirmation', proposalId: 'p-keep',
        proposalDigest: 'digest-keep', createdAtUtc: NOW, expiresAtUtc: '2026-12-18T12:00:00.000Z',
        status: 'pending', evidenceSpans: [], diff: { before: null, after: 'keep' }, reasonSummary: 'keep' } as never);
      draft.legacyClueGraph = { clues: [{ id: 'clue-keep', content: 'keep' }], memoryClues: [], links: [] } as never;
    });
    const before = core.readState();
    const selected = selectLegacyImportCandidateIds(before).sort();
    assert.deepEqual(selected, ['legacy-1', 'legacy-2', 'legacy-3']);
    const result = await core.promoteCandidatesToActive([...selected, 'already-active', 'missing-id'], 'owner-test');
    assert.deepEqual(result.promotedIds.sort(), selected);
    assert.equal(result.skipped.find((x) => x.itemId === 'already-active')?.reason.startsWith('not_candidate:'), true);
    assert.equal(result.skipped.find((x) => x.itemId === 'missing-id')?.reason, 'not_found');
    const after = core.readState();
    assert.equal(Object.values(after.items).filter((i) => i.status === 'active').length, 4);
    assert.equal(Object.values(after.items).filter((i) => i.status === 'candidate').length, 1);
    assert.equal(after.items['live-candidate']?.status, 'candidate');
    for (const id of selected) {
      assert.equal(after.items[id]?.updatedAtUtc, NOW);
      assert.equal(after.items[id]?.corePinned, false);
    }
    assert.equal(result.pinned, 0);
    assert.equal(after.promotionAudits?.[0]?.pinned, 0);
    assert.deepEqual(after.tombstones, before.tombstones);
    assert.deepEqual(after.confirmationQueue, before.confirmationQueue);
    assert.deepEqual(after.legacyClueGraph, before.legacyClueGraph);
    assert.equal(after.promotionAudits?.length, 1);
    assert.equal(after.promotionAudits?.[0]?.count, 3);
    assert.equal(after.promotionAudits?.[0]?.actor, 'owner-test');
    assert.deepEqual([...(after.promotionAudits?.[0]?.itemIds ?? [])].sort(), selected);
    const reopened = await openMemoryCore(statePath);
    assert.equal(Object.values(reopened.readState().items).filter((i) => i.status === 'active').length, 4);
    assert.equal(reopened.readState().promotionAudits?.[0]?.count, 3);
    assert.equal(reopened.readState().tombstones.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('legacy promotion: pin true pins promoted candidates, records count, and planFlush excludes them', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.test-tmp-'));
  try {
    const statePath = join(dir, 'state.json');
    const core = await openMemoryCore(statePath, { nowUtc: () => '2026-12-17T12:00:00.000Z' });
    await core.recordSource({ id: 'legacy-src', sessionId: 's', speaker: 'user', rawText: 'legacy source', provenance: 'legacy_import' });
    await core.store.transact((draft) => {
      for (const id of ['legacy-1', 'legacy-2', 'legacy-3']) draft.items[id] = item(id, 'candidate', ['legacy-src']);
      draft.items['keep-pinned'] = { ...item('keep-pinned', 'active', ['legacy-src']), corePinned: true };
      draft.items['flush-control'] = item('flush-control', 'active', ['legacy-src']);
      draft.eventSeq = 100000;
    });
    const selected = selectLegacyImportCandidateIds(core.readState()).sort();
    assert.deepEqual(selected, ['legacy-1', 'legacy-2', 'legacy-3']);
    const result = await core.promoteCandidatesToActive([...selected, 'keep-pinned'], 'owner-pin', { pin: true });
    assert.equal(result.pinned, 3);
    assert.equal(result.skipped.find((x) => x.itemId === 'keep-pinned')?.reason, 'not_candidate:active');
    const after = core.readState();
    for (const id of selected) assert.equal(after.items[id]?.corePinned, true);
    assert.equal(after.items['keep-pinned']?.corePinned, true);
    assert.equal(after.items['flush-control']?.corePinned, false);
    assert.equal(after.promotionAudits?.at(-1)?.pinned, 3);
    assert.deepEqual(core.planFlush().map((x) => x.itemId), ['flush-control']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('corePinned does not block a later commitProposal', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const pinnedId = seeded.receipt.itemId as string;
  await core.store.transact((draft) => { draft.items[pinnedId] = { ...draft.items[pinnedId]!, corePinned: true }; });
  assert.equal(core.readState().items[pinnedId]?.corePinned, true);
  const extra = await addSource(core, {
    rawText: 'I also like apple pie.', validTimeUtc: '2026-12-03T10:00:00.000Z', recordedAtUtc: '2026-12-03T10:00:00.000Z',
  });
  const snapshot = await core.captureSnapshot({ runId: 'pinned-commit-proposal', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(extra)], {
    content: 'user likes apple pie', topicSlot: 'preference.dessert',
  });
  assert.equal(receipt.accepted, true);
  assert.ok(receipt.itemId);
  assert.notEqual(receipt.itemId, pinnedId);
  assert.equal(core.readState().items[pinnedId]?.corePinned, true);
});

test('corePinned does not block forgetItem; the pinned item still produces a tombstone', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const pinnedId = seeded.receipt.itemId as string;
  await core.store.transact((draft) => { draft.items[pinnedId] = { ...draft.items[pinnedId]!, corePinned: true }; });
  const result = await forgetAfterVerifiedPurge(core, pinnedId);
  const state = core.readState();
  assert.equal(state.items[pinnedId], undefined);
  assert.ok(state.tombstones.some((t) => t.tombstoneId === result.tombstoneId));
  assert.equal(core.selfCheck().ok, true);
});

test('legacy promotion: owner promotion removes migrationRunId and makes the item searchable again', async () => {
  const core = makeCore();
  await core.recordSource({ id: 'legacy-src-grad', sessionId: 's', speaker: 'user', rawText: 'legacy source', provenance: 'legacy_import' });
  await core.store.transact((draft) => {
    draft.items['legacy-graduate'] = { ...item('legacy-graduate', 'candidate', ['legacy-src-grad']), migrationRunId: 'legacy-run-graduate' };
  });
  assert.equal(core.search('legacy candidate legacy-graduate', 5).length, 0);
  const result = await core.promoteCandidatesToActive(['legacy-graduate'], 'owner-graduate');
  assert.deepEqual(result.promotedIds, ['legacy-graduate']);
  const after = core.readState().items['legacy-graduate'];
  assert.equal(after?.status, 'active');
  assert.equal(after?.migrationRunId, undefined);
  assert.equal(after?.corePinned, false);
  assert.equal(core.search('legacy candidate legacy-graduate', 5)[0]?.item.id, 'legacy-graduate');
  assert.equal(core.searchForInjection('legacy candidate legacy-graduate', 5)[0]?.item.id, 'legacy-graduate');
  assert.equal(core.readState().promotionAudits?.at(-1)?.count, 1);
});
