import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ConversationArchive,
  MemoryCore,
  computeSaltedContentHash,
  createCoreStorageRegistry,
  openMemoryCore,
  type TransactionalStore,
} from '../../index.js';
import { FIXED_NOW, makeCore, OWNER_DELETION_ACTOR, seedTwoDayFact } from '../helpers.js';

class FailOnceArchive extends ConversationArchive {
  failuresRemaining = 1;
  override purgeByIds(ids: readonly string[], saltedHashes: readonly string[], salt: string): number {
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      throw new Error('simulated archive layer failure');
    }
    return super.purgeByIds(ids, saltedHashes, salt);
  }
}

test('P0-A: failure before any destructive purge layer leaves a retryable pending request', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const before = core.readState();
  const hash = computeSaltedContentHash(before.items[id]!.content, before.salt);
  const request = await core.requestForget(id);
  assert.deepEqual(request.purgePlan, {
    saltedContentHash: hash,
    topicSlot: 'preference.food',
    purgeIds: [id, seeded.first.id, seeded.second.id].sort(),
  });
  const originalPurge = core.purgeByIds.bind(core);
  core.purgeByIds = async () => { throw new Error('simulated failure before first layer'); };
  const failed = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
  assert.equal(failed.ok, false);
  assert.equal(failed.reasonCode, 'PURGE_INCOMPLETE');
  assert.match(failed.reasonSummary ?? '', /simulated failure before first layer/);
  const pending = core.readState();
  assert.equal(pending.deletionRequests[request.requestId]?.status, 'pending');
  assert.equal(pending.deletionRequests[request.requestId]?.purgeProgress?.attempts, 1);
  assert.deepEqual(pending.deletionRequests[request.requestId]?.purgeProgress?.lastAttemptReports, []);
  assert.equal(pending.items[id]?.status, 'suppressed');
  assert.equal(pending.sources[seeded.first.id]?.rawText, seeded.first.rawText);
  assert.equal(pending.tombstones.length, 0);
  core.purgeByIds = originalPurge;
  const retried = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
  assert.equal(retried.ok, true);
  const confirmed = core.readState();
  assert.equal(confirmed.deletionRequests[request.requestId]?.status, 'confirmed');
  assert.equal(confirmed.deletionRequests[request.requestId]?.purgeProgress?.attempts, 2);
  assert.equal(confirmed.tombstones.length, 1);
  assert.equal(confirmed.tombstones[0]?.saltedContentHash, hash);
});

test('P0-A: failure after the primary-state layer commits survives JsonFileStore restart and resumes without the item', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mc-p0a-restart-'));
  const file = path.join(dir, 'state.json');
  const archiveFile = path.join(dir, 'conversation-archive.jsonl');
  try {
    const core = await openMemoryCore(file, { nowUtc: () => FIXED_NOW });
    const archive = new ConversationArchive(archiveFile);
    const seeded = await seedTwoDayFact(core);
    const id = seeded.receipt.itemId as string;
    const hash = computeSaltedContentHash(core.readState().items[id]!.content, core.readState().salt);
    archive.append(seeded.first);
    archive.append(seeded.second);
    assert.equal(archive.count(), 2);
    const request = await core.requestForget(id);
    const baseStore = core.store;
    let crashed = false;
    const crashingStore: TransactionalStore = {
      read: () => baseStore.read(),
      async transact(work) {
        const result = await baseStore.transact(work);
        if (!crashed && baseStore.read().items[id] === undefined) {
          crashed = true;
          throw new Error('simulated crash after primary-state layer commit');
        }
        return result;
      },
    };
    const crashing = new MemoryCore({ store: crashingStore, nowUtc: () => FIXED_NOW, archive });
    const failed = await crashing.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(crashed, true);
    assert.equal(failed.ok, false);
    assert.equal(failed.reasonCode, 'PURGE_INCOMPLETE');
    assert.match(failed.reasonSummary ?? '', /simulated crash after primary-state layer commit/);
    const partial = baseStore.read();
    assert.equal(partial.items[id], undefined);
    assert.equal(partial.sources[seeded.first.id], undefined);
    assert.equal(partial.deletionRequests[request.requestId]?.status, 'pending');
    assert.equal(partial.deletionRequests[request.requestId]?.purgeProgress?.attempts, 1);
    assert.equal(partial.deletionRequests[request.requestId]?.purgeReports, undefined);
    assert.equal(partial.tombstones.length, 0);
    assert.equal(archive.count(), 2);
    assert.equal(JSON.stringify(partial).includes('user likes apples'), false);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).deletionRequests[request.requestId].status, 'pending');
    const reopenedArchive = new ConversationArchive(archiveFile);
    const reopened = await openMemoryCore(file, { nowUtc: () => FIXED_NOW, archive: reopenedArchive });
    assert.equal(reopened.readState().items[id], undefined);
    assert.equal(reopened.listDeletionRequests()[0]?.status, 'pending');
    assert.equal(reopened.listDeletionRequests()[0]?.purgeProgress?.attempts, 1);
    assert.ok(reopened.listDeletionRequests()[0]?.purgePlan?.purgeIds.includes(id));
    const retried = await reopened.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(retried.ok, true);
    const confirmed = reopened.readState();
    assert.equal(confirmed.deletionRequests[request.requestId]?.status, 'confirmed');
    assert.equal(confirmed.deletionRequests[request.requestId]?.purgeProgress?.attempts, 2);
    assert.equal(confirmed.tombstones.length, 1);
    assert.equal(confirmed.tombstones[0]?.saltedContentHash, hash);
    assert.equal(confirmed.tombstones[0]?.topicSlot, 'preference.food');
    assert.equal(reopenedArchive.count(), 0);
    assert.equal(JSON.stringify(confirmed).includes('user likes apples'), false);
    assert.equal(JSON.stringify(confirmed).includes(seeded.first.rawText), false);
    assert.equal(JSON.stringify(confirmed).includes(seeded.second.rawText), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P0-A: archive failure after every registry layer leaves durable progress and retry repeats layers idempotently', async () => {
  const archive = new FailOnceArchive();
  const core = makeCore({ archive });
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  archive.append(seeded.first);
  archive.append(seeded.second);
  const request = await core.requestForget(id);
  const failed = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
  assert.equal(failed.ok, false);
  assert.equal(failed.reasonCode, 'PURGE_INCOMPLETE');
  const partial = core.readState();
  assert.equal(partial.items[id], undefined);
  assert.equal(partial.tombstones.length, 0);
  assert.equal(partial.deletionRequests[request.requestId]?.status, 'pending');
  const progress = partial.deletionRequests[request.requestId]?.purgeProgress;
  assert.equal(progress?.attempts, 1);
  const registered = createCoreStorageRegistry(core.store).list().map((layer) => layer.name).sort();
  assert.deepEqual([...progress!.completedLayers].sort(), registered);
  assert.equal(progress?.lastAttemptReports.length, registered.length);
  assert.equal(progress?.lastAttemptReports.every((report) => report.residualMatches === 0), true);
  assert.equal(archive.count(), 2);
  const retried = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
  assert.equal(retried.ok, true);
  const confirmed = core.readState();
  assert.equal(confirmed.deletionRequests[request.requestId]?.status, 'confirmed');
  assert.equal(confirmed.tombstones.length, 1);
  assert.equal(archive.count(), 0);
  const plan = confirmed.deletionRequests[request.requestId]!.purgePlan!;
  const beforeRepeat = JSON.stringify(confirmed);
  const repeated = await core.purgeByIds(plan.purgeIds, [plan.saltedContentHash]);
  assert.equal(repeated.every((report) => report.residualMatches === 0), true);
  assert.equal(JSON.stringify(core.readState()), beforeRepeat);
});
