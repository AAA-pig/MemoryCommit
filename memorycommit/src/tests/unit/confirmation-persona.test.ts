import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addSource,
  commitOnSnapshot,
  makeCore,
  spanOf,
  OWNER,
  NOT_OWNER,
  FIXED_NOW,
} from '../helpers.js';
import {
  BulkHighImpactApprovalError,
  DEFAULT_POLICY,
  InMemoryStore,
  MemoryCore,
} from '../../index.js';

async function highImpactPending(core: MemoryCore, runId = 'run-confirm') {
  const src = await addSource(core, { rawText: '我确诊了抑郁症' });
  const snapshot = await core.captureSnapshot({ runId, cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(src)], {
    content: 'user has a depression diagnosis',
    topicSlot: 'health.mental',
  });
  return { src, receipt, snapshot };
}

test('confirmation: view shows diff + verbatim spans; only authenticated owner can approve and it creates a user_confirmation Source', async () => {
  const core = makeCore();
  const { src, receipt } = await highImpactPending(core);
  const queueId = receipt.queueId as string;
  assert.ok(queueId);

  const view = core.getConfirmationView(queueId);
  assert.equal(view?.diff.after, 'user has a depression diagnosis');
  assert.equal(view?.evidenceSpans[0]?.quotedText, '我确诊了抑郁症');
  assert.equal(view?.evidenceSpans[0]?.verbatim, true);
  assert.equal(view?.highImpactDomain, 'health_diagnosis');

  const notOwner = await core.approveConfirmation(queueId, NOT_OWNER);
  assert.equal(notOwner.ok, false);
  assert.equal(notOwner.reasonCode, 'OWNER_CHANNEL_REQUIRED');
  assert.equal(core.readState().confirmationQueue.find((q) => q.id === queueId)?.status, 'pending');

  const approved = await core.approveConfirmation(queueId, OWNER);
  assert.equal(approved.ok, true);
  assert.ok(approved.confirmedSourceId);
  const state = core.readState();
  assert.equal(state.confirmationQueue.find((q) => q.id === queueId)?.status, 'approved');
  assert.equal(state.items[receipt.itemId as string]?.status, 'active');
  const newSrc = state.sources[approved.confirmedSourceId as string];
  assert.equal(newSrc?.provenance, 'user_confirmation');
  assert.equal(newSrc?.confirmedFromSourceId, src.id);
  assert.equal(newSrc?.rawText, 'user has a depression diagnosis');
  assert.equal(newSrc?.frame, 'literal');
  assert.ok(state.items[receipt.itemId as string]?.evidenceSpans.some((s) => s.sourceId === approved.confirmedSourceId));
});

test('confirmation: timeout is default-deny and the pending item is not activated', async () => {
  let now = FIXED_NOW;
  const core = new MemoryCore({ store: new InMemoryStore(), nowUtc: () => now });
  const { receipt } = await highImpactPending(core, 'run-confirm-expiry');
  now = '2026-12-05T00:00:00.000Z';
  const result = await core.approveConfirmation(receipt.queueId as string, OWNER);
  assert.equal(result.ok, false);
  assert.equal(result.reasonCode, 'CONFIRMATION_EXPIRED');
  const state = core.readState();
  assert.equal(state.confirmationQueue.find((q) => q.id === receipt.queueId)?.status, 'expired');
  assert.equal(state.items[receipt.itemId as string]?.status, 'archived');

  const expiredIds = await core.expirePendingConfirmations();
  assert.deepEqual(expiredIds, []);
});

test('confirmation: expirePendingConfirmations marks overdue entries and archives pending items', async () => {
  const core = makeCore();
  const { receipt } = await highImpactPending(core, 'run-confirm-expire-batch');
  const expired = await core.expirePendingConfirmations('2026-12-05T00:00:00.000Z');
  assert.deepEqual(expired, [receipt.queueId]);
  assert.equal(core.readState().confirmationQueue.find((q) => q.id === receipt.queueId)?.status, 'expired');
  assert.equal(core.readState().items[receipt.itemId as string]?.status, 'archived');
});

test('confirmation: daily quota overflow queues without auto-approval', async () => {
  const policy = {
    ...DEFAULT_POLICY,
    confirmation: { ...DEFAULT_POLICY.confirmation, dailyQuota: 1 },
  };
  const core = makeCore({ policy });
  const a = await addSource(core, { rawText: 'I like tea.' });
  const b = await addSource(core, { rawText: 'I like coffee.' });
  const snapshot = await core.captureSnapshot({ runId: 'run-quota', cycle: 'manual' });
  const r1 = await commitOnSnapshot(core, snapshot, [spanOf(a)], {
    content: 'user likes tea',
    topicSlot: 'preference.drink',
    nominateForConfirm: true,
  });
  const r2 = await commitOnSnapshot(core, snapshot, [spanOf(b)], {
    content: 'user likes coffee',
    topicSlot: 'preference.drink',
    nominateForConfirm: true,
  });
  assert.equal(r1.resultingStatus, 'pending_confirm');
  assert.equal(r2.resultingStatus, 'pending_confirm');

  const one = await core.approveConfirmation(r1.queueId as string, OWNER);
  assert.equal(one.ok, true);
  const two = await core.approveConfirmation(r2.queueId as string, OWNER);
  assert.equal(two.ok, false);
  assert.equal(two.reasonCode, 'BUDGET_EXCEEDED');
  assert.equal(core.readState().confirmationQueue.find((q) => q.id === r2.queueId)?.status, 'pending');
});

test('confirmation: bulk approval rejects entirely when any entry is high-impact', async () => {
  const core = makeCore();
  const hi = await addSource(core, { rawText: '我确诊了抑郁症' });
  const lo = await addSource(core, { rawText: 'I like tea.' });
  const snapshot = await core.captureSnapshot({ runId: 'run-bulk', cycle: 'manual' });
  const hiReceipt = await commitOnSnapshot(core, snapshot, [spanOf(hi)], {
    content: 'user has a depression diagnosis',
    topicSlot: 'health.mental',
  });
  const loReceipt = await commitOnSnapshot(core, snapshot, [spanOf(lo)], {
    content: 'user likes tea',
    topicSlot: 'preference.drink',
    nominateForConfirm: true,
  });
  await assert.rejects(
    () => core.approveConfirmations([hiReceipt.queueId as string, loReceipt.queueId as string], OWNER),
    BulkHighImpactApprovalError,
  );
  assert.equal(core.readState().confirmationQueue.find((q) => q.id === hiReceipt.queueId)?.status, 'pending');
  assert.equal(core.readState().confirmationQueue.find((q) => q.id === loReceipt.queueId)?.status, 'pending');
});

test('confirmation: explicit rejection by the owner is recorded and archives the pending item', async () => {
  const core = makeCore();
  const { receipt } = await highImpactPending(core, 'run-reject');
  const result = await core.rejectConfirmation(receipt.queueId as string, OWNER, 'user said no');
  assert.equal(result.ok, true);
  assert.equal(core.readState().confirmationQueue.find((q) => q.id === receipt.queueId)?.status, 'rejected');
  assert.equal(core.readState().items[receipt.itemId as string]?.status, 'archived');
});

test('persona: core is read-only; self belongs to owner and models are locked out', async () => {
  const core = makeCore();
  await core.seedPersonaCore([{ id: 'core-1', key: 'name', content: '纪汐', priority: 10 }]);
  assert.equal((await core.applyPersonaChange({ actor: 'jingjing_owner', action: 'edit', partition: 'core', id: 'core-1', content: 'x' })).reasonCode, 'PERSONA_CORE_READONLY');
  assert.equal((await core.applyPersonaChange({ actor: 'model', action: 'edit', partition: 'core', id: 'core-1', content: 'x' })).reasonCode, 'PERSONA_CORE_READONLY');

  const added = await core.applyPersonaChange({ actor: 'model', action: 'add', partition: 'self', key: 'tone', content: 'calm' });
  assert.equal(added.ok, false);
  assert.equal(added.reasonCode, 'PERSONA_SELF_MODEL_LOCKED');

  const ownerAdd = await core.applyPersonaChange({ actor: 'jingjing_owner', action: 'add', partition: 'self', key: 'tone', content: 'calm', priority: 2 });
  assert.equal(ownerAdd.ok, true);
  const id = ownerAdd.changedId as string;
  assert.equal(ownerAdd.entries.find((e) => e.id === id)?.updatedBy, 'jingjing_owner');
  assert.equal(ownerAdd.entries.find((e) => e.id === id)?.partition, 'self');

  const second = await core.applyPersonaChange({ actor: 'jingjing_owner', action: 'add', partition: 'self', key: 'style', content: 'brief', priority: 1 });
  const secondId = second.changedId as string;
  const reordered = await core.applyPersonaChange({ actor: 'jingjing_owner', action: 'reorder', partition: 'self', order: [secondId, id] });
  assert.equal(reordered.ok, true);
  assert.ok((reordered.entries.find((e) => e.id === secondId)?.priority ?? 0) > (reordered.entries.find((e) => e.id === id)?.priority ?? 0));

  const edited = await core.applyPersonaChange({ actor: 'jingjing_owner', action: 'edit', partition: 'self', id, content: 'gentle' });
  assert.equal(edited.ok, true);
  assert.equal(edited.entries.find((e) => e.id === id)?.content, 'gentle');

  const deleted = await core.applyPersonaChange({ actor: 'jingjing_owner', action: 'delete', partition: 'self', id });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.entries.some((e) => e.id === id), false);
});
