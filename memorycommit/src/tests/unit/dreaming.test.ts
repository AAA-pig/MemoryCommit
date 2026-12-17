import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addSource,
  commitOnSnapshot,
  makeCore,
  seedTwoDayFact,
  spanOf,
} from '../helpers.js';
import {
  DEFAULT_DREAMING_BUDGETS,
  DreamingBudgetExceededError,
  DreamingCycleGuard,
  archiveExpiredHypotheses,
  enforceDreamingBudget,
  verifySnapshotHash,
} from '../../index.js';

test('dreaming snapshot: excludes hypotheses/suppressed/quarantined and is deeply frozen', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const activeId = seeded.receipt.itemId as string;

  const hsrc = await addSource(core, { rawText: 'I ate noodles today.' });
  const snapshot0 = await core.captureSnapshot({ runId: 'run-dream-hyp', cycle: 'small' });
  const hyp = await commitOnSnapshot(core, snapshot0, [spanOf(hsrc)], {
    candidateKind: 'hypothesis',
    content: 'user likes noodles',
    topicSlot: 'hypothesis.food',
  });
  assert.equal(hyp.accepted, true);
  const hypId = hyp.itemId as string;

  await core.store.transact((draft) => {
    const some = draft.items[activeId];
    if (some) draft.items['quarantined_synth'] = { ...some, id: 'quarantined_synth', status: 'quarantined', topicSlot: 'quarantine.test' };
  });
  const secret = await addSource(core, { rawText: 'a secret line' });
  await core.store.transact((draft) => {
    draft.sourceStates[secret.id] = 'suppressed';
  });

  const snapshot = await core.captureSnapshot({ runId: 'run-dream-1', cycle: 'small' });
  const ids = snapshot.items.map((i) => i.id);
  assert.ok(ids.includes(activeId));
  assert.equal(ids.includes(hypId), false);
  assert.equal(ids.includes('quarantined_synth'), false);
  assert.equal(snapshot.sources.some((s) => s.id === secret.id), false);
  assert.equal(verifySnapshotHash(snapshot), true);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.items), true);
  assert.throws(() => {
    (snapshot.items as unknown as unknown[]).push({});
  });
});

test('dreaming snapshot: an active suppression removes the item and changes the snapshot hash', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const before = await core.captureSnapshot({ runId: 'run-dream-before', cycle: 'small' });
  assert.ok(before.items.some((i) => i.id === seeded.receipt.itemId));

  await core.suppressTopic({ subject: 'user', topicSlot: 'preference.food' });
  const after = await core.captureSnapshot({ runId: 'run-dream-after', cycle: 'small' });
  assert.equal(after.items.some((i) => i.id === seeded.receipt.itemId), false);
  assert.notEqual(after.snapshotHash, before.snapshotHash);
});

test('dreaming snapshot: doc mention requires the proposal snapshot hash to match exactly', async () => {
  const core = makeCore();
  const src = await addSource(core, { rawText: 'I like apples.' });
  const snap = await core.captureSnapshot({ runId: 'run-dream-hash', cycle: 'large' });
  assert.equal(snap.snapshotHash.length, 64);
  assert.equal(verifySnapshotHash(snap), true);
  const tampered = JSON.parse(JSON.stringify(snap)) as typeof snap;
  (tampered.items as unknown[]).push({});
  // JSON round-trip creates a mutable copy; a modified payload must not verify.
  const tamperedObj = { ...tampered, snapshotHash: snap.snapshotHash } as typeof snap;
  assert.equal(verifySnapshotHash(tamperedObj), false);
  assert.ok(src.id);
});

test('dreaming budgets: exceeding any budget throws BUDGET_EXCEEDED and marks the cycle exceeded', () => {
  assert.throws(
    () => enforceDreamingBudget({ proposals: 31, elapsedMs: 0, tokens: 0 }, DEFAULT_DREAMING_BUDGETS.small),
    DreamingBudgetExceededError,
  );
  assert.throws(
    () => enforceDreamingBudget({ proposals: 0, elapsedMs: 0, tokens: 6001 }, DEFAULT_DREAMING_BUDGETS.small),
    DreamingBudgetExceededError,
  );
  assert.doesNotThrow(() =>
    enforceDreamingBudget({ proposals: 30, elapsedMs: 120000, tokens: 6000 }, DEFAULT_DREAMING_BUDGETS.small),
  );

  const guard = new DreamingCycleGuard();
  guard.startCycle('c1', 'small', DEFAULT_DREAMING_BUDGETS.small, 0);
  guard.record('c1', { proposals: 1, tokens: 10 }, 100);
  assert.throws(() => guard.record('c1', { proposals: 100 }, 200), DreamingBudgetExceededError);
  assert.equal(guard.get('c1')?.status, 'exceeded');
});

test('dreaming cycle isolation: same-cycle input is rejected', () => {
  const guard = new DreamingCycleGuard();
  guard.startCycle('c2', 'large', DEFAULT_DREAMING_BUDGETS.large, 0);
  assert.throws(() => guard.assertNoSameCycleInput('c2', ['other', 'c2']));
  assert.doesNotThrow(() => guard.assertNoSameCycleInput('c2', ['other']));
  guard.closeCycle('c2');
  assert.equal(guard.get('c2')?.status, 'closed');
});

test('hypothesis expiry: expired hypotheses are archived deterministically and leave Dreaming input', async () => {
  const core = makeCore();
  const src = await addSource(core, { rawText: 'I ate noodles today.' });
  const snap = await core.captureSnapshot({ runId: 'run-hyp-expiry', cycle: 'small' });
  const receipt = await commitOnSnapshot(core, snap, [spanOf(src)], {
    candidateKind: 'hypothesis',
    content: 'user likes noodles',
    topicSlot: 'hypothesis.food',
  });
  const id = receipt.itemId as string;
  assert.equal(core.readState().items[id]?.expiresAtUtc, '2026-12-15T10:00:00.000Z');
  const archived = await core.expireHypotheses('2026-12-20T00:00:00.000Z');
  assert.deepEqual(archived, [id]);
  assert.equal(core.readState().items[id]?.status, 'archived');

  const state = core.readState();
  const copy = structuredClone(state.items);
  assert.deepEqual(archiveExpiredHypotheses(copy, '2026-12-21T00:00:00.000Z'), []);
});
