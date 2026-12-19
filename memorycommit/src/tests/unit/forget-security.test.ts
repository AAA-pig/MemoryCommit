import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BridgeDispatcher } from '../../bridge/bridge.js';
import { openMemoryCore } from '../../index.js';
import type { MemoryCore } from '../../index.js';
import { addSource, commitOnSnapshot, makeCore, OWNER_DELETION_ACTOR, seedTwoDayFact, spanOf } from '../helpers.js';

const badActor = { id: 'x', isOwner: false, authenticated: true, channelType: 'owner_dm' };
const groupActor = { id: 'owner-1', isOwner: true, authenticated: true, channelType: 'group' };
const unauthActor = { id: 'owner-1', isOwner: true, authenticated: false, channelType: 'owner_dm' };

test('two-stage forgetting: requestForget suppresses without deleting, is idempotent, and blocks resurrection', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const request = await core.requestForget(id);
  assert.equal(request.status, 'pending');
  assert.equal(request.itemId, id);
  assert.equal(core.readState().items[id]?.status, 'suppressed');
  assert.equal(core.search('apples', 5).length, 0);
  assert.equal(core.searchForInjection('apples', 5).length, 0);
  assert.equal(core.readState().tombstones.length, 0);
  assert.equal((await core.captureSnapshot({ runId: 'forget-snap', cycle: 'manual' })).items.some((i) => i.id === id), false);
  const again = await core.requestForget(id);
  assert.equal(again.requestId, request.requestId);
  assert.equal(core.listDeletionRequests().length, 1);
  assert.equal(core.readState().suppressions.filter((s) => s.requestId === request.requestId).length, 2);
  const promoted = await core.promoteCandidatesToActive([id]);
  assert.deepEqual(promoted.promotedIds, []);
  const side = await addSource(core, { rawText: 'I also like apples.' });
  const snap = await core.captureSnapshot({ runId: 'forget-resurrect', cycle: 'manual' });
  const resurrect = await commitOnSnapshot(core, snap, [spanOf(side)], { content: 'user likes apples', candidateKind: 'fact', topicSlot: 'preference.food' });
  assert.equal(resurrect.accepted, false);
  assert.equal(['BLOCKED_RESURRECTION', 'TOMBSTONE_HIT', 'BLOCKED_BY_SUPPRESSION'].includes(resurrect.reasonCode ?? ''), true);
  await core.expirePendingConfirmations('2099-01-01T00:00:00.000Z');
  await core.expireHypotheses('2099-01-01T00:00:00.000Z');
  assert.equal(core.listDeletionRequests()[0]?.status, 'pending');
  assert.equal(core.readState().items[id]?.status, 'suppressed');
});

test('two-stage forgetting: confirmation requires authenticated owner private-chat actor and performs verified purge', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  await core.denyItem(id, 'deny reason that must be scrubbed');
  const request = await core.requestForget(id);
  for (const actor of [badActor, groupActor, unauthActor]) {
    const denied = await core.confirmForgetRequest(request.requestId, actor);
    assert.equal(denied.ok, false);
    assert.equal(denied.reasonCode, 'OWNER_CHANNEL_REQUIRED');
  }
  assert.equal((await core.confirmForgetRequest('missing', OWNER_DELETION_ACTOR)).reasonCode, 'DELETION_REQUEST_NOT_FOUND');
  assert.equal(core.readState().items[id]?.status, 'suppressed');
  assert.equal(core.readState().tombstones.length, 0);
  const confirmed = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
  assert.equal(confirmed.ok, true);
  assert.ok((confirmed.purgeReports?.length ?? 0) >= 6);
  assert.equal(confirmed.purgeReports?.every((report) => report.residualMatches === 0), true);
  const state = core.readState();
  assert.equal(state.items[id], undefined);
  assert.equal(state.deletionRequests[request.requestId]?.status, 'confirmed');
  assert.equal(state.meta['deny_reason:' + id], undefined);
  const tomb = state.tombstones.find((t) => t.tombstoneId === confirmed.tombstoneId);
  assert.ok(tomb);
  assert.deepEqual(Object.keys(tomb).sort(), ['createdAtUtc', 'retainUntilUtc', 'saltedContentHash', 'scope', 'tombstoneId', 'topicSlot']);
  assert.equal(Object.hasOwn(tomb, 'originReason'), false);
  assert.equal(Object.hasOwn(tomb, 'subject'), false);
  assert.equal(Object.hasOwn(tomb, 'content'), false);
  assert.equal(core.listDeletionRequests()[0]?.status, 'confirmed');
  assert.equal((await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR)).reasonCode, 'DELETION_REQUEST_NOT_PENDING');
});

test('two-stage forgetting: pending request survives Core restart and stays suppressed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mc-forget-restart-'));
  try {
    const file = path.join(dir, 'state.json');
    let core: MemoryCore = await openMemoryCore(file);
    const seeded = await seedTwoDayFact(core);
    const id = seeded.receipt.itemId as string;
    const request = await core.requestForget(id);
    core = await openMemoryCore(file);
    assert.equal(core.listDeletionRequests()[0]?.requestId, request.requestId);
    assert.equal(core.readState().items[id]?.status, 'suppressed');
    assert.equal(core.search('apples', 5).length, 0);
    const snap = await core.captureSnapshot({ runId: 'restart-check', cycle: 'manual' });
    assert.equal(snap.items.some((i) => i.id === id), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('two-stage forgetting: bridge forget_item is gone; request/list/confirm complete the verified purge', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const dispatcher = new BridgeDispatcher(core, 'state.json');
  const oldOp = await dispatcher.handle({ id: 1, op: 'forget_item', args: { itemId: id } });
  assert.equal(oldOp.ok, false);
  const requested = await dispatcher.handle({ id: 2, op: 'request_forget', args: { itemId: id } });
  assert.equal(requested.ok, true);
  const request = requested.result as { requestId: string; status: string };
  assert.equal(request.status, 'pending');
  const listed = await dispatcher.handle({ id: 3, op: 'list_deletion_requests' });
  assert.equal((listed.result as { requests: unknown[] }).requests.length, 1);
  const confirm = await dispatcher.handle({ id: 4, op: 'confirm_forget_request', args: { requestId: request.requestId, actor: OWNER_DELETION_ACTOR } });
  assert.equal((confirm.result as { ok: boolean }).ok, true);
  assert.equal(core.readState().items[id], undefined);
  assert.equal(core.listDeletionRequests()[0]?.status, 'confirmed');
  assert.equal(core.readState().tombstones.length, 1);
});

test('two-stage forgetting: old backup cannot erase a pending deletion request or un-suppress its target', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const oldBackup = core.exportBackup();
  const request = await core.requestForget(id);
  const imported = await core.importBackup(oldBackup);
  assert.equal(imported.imported, true);
  assert.equal(core.readState().deletionRequests[request.requestId]?.status, 'pending');
  assert.equal(core.readState().items[id], undefined);
  assert.equal(imported.blockedByTombstone >= 1, true);
  assert.equal(core.search('apples', 5).length, 0);
  assert.equal((await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR)).reasonCode, 'DELETION_TARGET_MISSING');
});

test('two-stage forgetting: old boolean cannot bypass owner auth; a purge failure leaves the request pending', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const request = await core.requestForget(id);
  const legacyCall = core.confirmForgetRequest.bind(core) as unknown as (
    requestId: string,
    actor: { id: string; isOwner: boolean; authenticated: boolean; channelType: string },
    options: { purgeCoverageVerified: boolean },
  ) => Promise<{ ok: boolean; reasonCode?: string }>;
  const spoofedAuth = await legacyCall(request.requestId, badActor, { purgeCoverageVerified: true });
  assert.equal(spoofedAuth.ok, false);
  assert.equal(spoofedAuth.reasonCode, 'OWNER_CHANNEL_REQUIRED');
  assert.equal(core.readState().items[id]?.status, 'suppressed');
  const originalPurge = core.purgeByIds.bind(core);
  core.purgeByIds = async () => { throw new Error('simulated purge layer failure'); };
  const failed = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
  assert.equal(failed.ok, false);
  assert.equal(failed.reasonCode, 'PURGE_INCOMPLETE');
  assert.match(failed.reasonSummary ?? '', /simulated purge layer failure/);
  assert.equal(core.readState().deletionRequests[request.requestId]?.status, 'pending');
  assert.equal(core.readState().items[id]?.status, 'suppressed');
  assert.equal(core.readState().tombstones.length, 0);
  assert.equal(core.search('apples', 5).length, 0);
  core.purgeByIds = originalPurge;
});

test('legacy content delete is request-only: exact match suppresses, never writes a tombstone or deletes', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const requests = await core.requestForgetByContent('user likes apples');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.itemId, id);
  assert.equal(requests[0]?.status, 'pending');
  assert.equal(core.readState().items[id]?.status, 'suppressed');
  assert.equal(core.readState().tombstones.length, 0);
  assert.equal(core.search('apples', 5).length, 0);
  const again = await core.requestForgetByContent('user likes apples');
  assert.equal(again[0]?.requestId, requests[0]?.requestId);
  assert.deepEqual(await core.requestForgetByContent('nothing matches this'), []);
  assert.equal('addTombstone' in core, false);
  const dispatcher = new BridgeDispatcher(core, 'state.json');
  const removed = await dispatcher.handle({ id: 1, op: 'add_tombstone', args: { content: 'user likes apples' } });
  assert.equal(removed.ok, false);
  assert.equal(core.readState().tombstones.length, 0);
  assert.equal(core.readState().items[id]?.status, 'suppressed');
});
