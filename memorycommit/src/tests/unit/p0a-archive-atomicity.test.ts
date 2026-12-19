import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ConversationArchive,
  MemoryCore,
  createCoreStorageRegistry,
  openMemoryCore,
  type TransactionalStore,
} from '../../index.js';
import { FIXED_NOW, addSource, makeCore, OWNER_DELETION_ACTOR, seedTwoDayFact } from '../helpers.js';

class FaultyArchive extends ConversationArchive {
  failNextReplacement = false;
  failResidualCheckAt: number | undefined;
  residualCheckCalls = 0;

  protected override persistArchiveReplacement(tempPath: string, contents: string): void {
    if (this.failNextReplacement) {
      this.failNextReplacement = false;
      writeFileSync(tempPath, 'partial archive replacement', 'utf8');
      throw new Error('simulated archive replacement write failure');
    }
    super.persistArchiveReplacement(tempPath, contents);
  }

  override countResiduals(ids: readonly string[], saltedHashes: readonly string[], salt: string): number {
    this.residualCheckCalls += 1;
    if (this.failResidualCheckAt !== undefined && this.residualCheckCalls === this.failResidualCheckAt) {
      this.failResidualCheckAt = undefined;
      throw new Error('simulated archive residual verification failure');
    }
    return super.countResiduals(ids, saltedHashes, salt);
  }
}

async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mc-p0a-archive-'));
  const stateFile = path.join(dir, 'state.json');
  const archiveFile = path.join(dir, 'conversation-archive.jsonl');
  const archive = new FaultyArchive(archiveFile);
  const core = await openMemoryCore(stateFile, { nowUtc: () => FIXED_NOW, archive });
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const unrelated = await addSource(core, { rawText: 'unrelated retained archive line' });
  archive.append(seeded.first);
  archive.append(seeded.second);
  archive.append(unrelated);
  const request = await core.requestForget(id);
  const plan = core.readState().deletionRequests[request.requestId]!.purgePlan!;
  return { dir, stateFile, archiveFile, archive, core, seeded, id, unrelated, request, plan };
}

test('P0-A close-out A: archive replacement failure leaves both in-memory and on-disk archive unchanged', async () => {
  const fixture = await setup();
  try {
    fixture.archive.failNextReplacement = true;
    const failed = await fixture.core.confirmForgetRequest(fixture.request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(failed.ok, false);
    assert.equal(failed.reasonCode, 'PURGE_INCOMPLETE');
    assert.match(failed.reasonSummary ?? '', /simulated archive replacement write failure/);
    const state = fixture.core.readState();
    const request = state.deletionRequests[fixture.request.requestId];
    assert.equal(request?.status, 'pending');
    assert.equal(state.tombstones.length, 0);
    assert.equal(state.items[fixture.id], undefined);
    assert.ok(state.suppressions.some((entry) => entry.requestId === fixture.request.requestId && entry.active));
    assert.equal(request?.purgeReports, undefined);
    assert.equal(request?.purgeProgress?.completedLayers.includes('conversation-archive'), false);
    assert.equal(fixture.archive.count(), 3);
    assert.equal(fixture.archive.get(fixture.seeded.first.id)?.id, fixture.seeded.first.id);
    assert.equal(fixture.archive.get(fixture.seeded.second.id)?.id, fixture.seeded.second.id);
    assert.equal(fixture.archive.get(fixture.unrelated.id)?.id, fixture.unrelated.id);
    assert.ok(fixture.archive.countResiduals(fixture.plan.purgeIds, [fixture.plan.saltedContentHash], state.salt) > 0);
    const persisted = await readFile(fixture.archiveFile, 'utf8');
    assert.ok(persisted.includes(fixture.seeded.first.rawText));
    assert.ok(persisted.includes(fixture.seeded.second.rawText));
    assert.ok(persisted.includes(fixture.unrelated.rawText));
    const files = await readdir(fixture.dir);
    assert.equal(files.some((name) => name.endsWith('.tmp')), false);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test('P0-A close-out B: same-instance retry rewrites the persistent archive and only then confirms the tombstone', async () => {
  const fixture = await setup();
  try {
    fixture.archive.failNextReplacement = true;
    const failed = await fixture.core.confirmForgetRequest(fixture.request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(failed.ok, false);
    assert.ok((await readFile(fixture.archiveFile, 'utf8')).includes(fixture.seeded.first.rawText));
    const retried = await fixture.core.confirmForgetRequest(fixture.request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(retried.ok, true);
    const state = fixture.core.readState();
    assert.equal(state.deletionRequests[fixture.request.requestId]?.status, 'confirmed');
    assert.equal(state.tombstones.length, 1);
    assert.equal(state.tombstones[0]?.tombstoneId, retried.tombstoneId);
    assert.equal(state.tombstones[0]?.saltedContentHash, fixture.plan.saltedContentHash);
    assert.equal(state.deletionRequests[fixture.request.requestId]?.purgeProgress?.attempts, 2);
    assert.equal(fixture.archive.count(), 1);
    assert.equal(fixture.archive.get(fixture.seeded.first.id), undefined);
    assert.equal(fixture.archive.get(fixture.seeded.second.id), undefined);
    assert.equal(fixture.archive.get(fixture.unrelated.id)?.id, fixture.unrelated.id);
    assert.equal(fixture.archive.countResiduals(fixture.plan.purgeIds, [fixture.plan.saltedContentHash], state.salt), 0);
    const persisted = await readFile(fixture.archiveFile, 'utf8');
    assert.equal(persisted.includes(fixture.seeded.first.rawText), false);
    assert.equal(persisted.includes(fixture.seeded.second.rawText), false);
    assert.ok(persisted.includes(fixture.unrelated.rawText));
    const archiveReport = retried.purgeReports?.find((report) => report.layerName === 'conversation-archive');
    assert.equal(archiveReport?.purgedCount, 2);
    assert.equal(archiveReport?.residualMatches, 0);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test('P0-A close-out C: reopened archive after successful retry keeps unrelated records and drops raw target text', async () => {
  const fixture = await setup();
  try {
    fixture.archive.failNextReplacement = true;
    assert.equal((await fixture.core.confirmForgetRequest(fixture.request.requestId, OWNER_DELETION_ACTOR)).ok, false);
    assert.equal((await fixture.core.confirmForgetRequest(fixture.request.requestId, OWNER_DELETION_ACTOR)).ok, true);
    const reopened = new ConversationArchive(fixture.archiveFile);
    assert.equal(reopened.count(), 1);
    assert.equal(reopened.get(fixture.unrelated.id)?.rawText, fixture.unrelated.rawText);
    assert.equal(reopened.get(fixture.seeded.first.id), undefined);
    assert.equal(reopened.get(fixture.seeded.second.id), undefined);
    assert.equal(JSON.stringify(reopened.list()).includes(fixture.seeded.first.rawText), false);
    assert.equal(JSON.stringify(reopened.list()).includes(fixture.seeded.second.rawText), false);
    assert.equal((await readFile(fixture.archiveFile, 'utf8')).includes(fixture.seeded.first.rawText), false);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test('P0-A close-out: file-backed residual counters read the durable JSONL, not a stale in-memory cache', async () => {
  const fixture = await setup();
  try {
    const before = await readFile(fixture.archiveFile, 'utf8');
    const confirmed = await fixture.core.confirmForgetRequest(fixture.request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(confirmed.ok, true);
    assert.equal(fixture.archive.countResiduals(fixture.plan.purgeIds, [fixture.plan.saltedContentHash], fixture.core.readState().salt), 0);
    // Reintroduce the old bytes behind the instance: the verifier must notice them on disk.
    await writeFile(fixture.archiveFile, before, 'utf8');
    assert.ok(fixture.archive.countResiduals(fixture.plan.purgeIds, [fixture.plan.saltedContentHash], fixture.core.readState().salt) > 0);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test('P0-A close-out D: after multiple registry layers, archive replacement failure survives state/Archive reopen and retry', async () => {
  const fixture = await setup();
  try {
    fixture.archive.failNextReplacement = true;
    const failed = await fixture.core.confirmForgetRequest(fixture.request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(failed.ok, false);
    assert.equal(failed.reasonCode, 'PURGE_INCOMPLETE');
    const partial = fixture.core.readState();
    const registeredNames = createCoreStorageRegistry(fixture.core.store).list().map((layer) => layer.name).sort();
    assert.deepEqual([...(partial.deletionRequests[fixture.request.requestId]?.purgeProgress?.completedLayers ?? [])].sort(), registeredNames);
    assert.equal(partial.deletionRequests[fixture.request.requestId]?.purgeProgress?.attempts, 1);
    assert.equal(partial.items[fixture.id], undefined);
    assert.equal(partial.tombstones.length, 0);
    assert.equal(fixture.archive.count(), 3);
    const persistedState = JSON.parse(await readFile(fixture.stateFile, 'utf8')) as {
      deletionRequests: Record<string, { status: string; purgeProgress: { attempts: number; completedLayers: string[] } }>;
    };
    assert.equal(persistedState.deletionRequests[fixture.request.requestId]?.status, 'pending');
    assert.equal(persistedState.deletionRequests[fixture.request.requestId]?.purgeProgress.attempts, 1);
    assert.equal(persistedState.deletionRequests[fixture.request.requestId]?.purgeProgress.completedLayers.length, registeredNames.length);
    const reopenedArchive = new ConversationArchive(fixture.archiveFile);
    assert.equal(reopenedArchive.count(), 3);
    const reopenedCore = await openMemoryCore(fixture.stateFile, { nowUtc: () => FIXED_NOW, archive: reopenedArchive });
    assert.equal(reopenedCore.readState().items[fixture.id], undefined);
    assert.equal(reopenedCore.readState().deletionRequests[fixture.request.requestId]?.status, 'pending');
    const retried = await reopenedCore.confirmForgetRequest(fixture.request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(retried.ok, true);
    const confirmed = reopenedCore.readState();
    assert.equal(confirmed.tombstones.length, 1);
    assert.equal(confirmed.deletionRequests[fixture.request.requestId]?.status, 'confirmed');
    assert.equal(confirmed.deletionRequests[fixture.request.requestId]?.tombstoneId, retried.tombstoneId);
    assert.equal(reopenedArchive.count(), 1);
    assert.equal((await readFile(fixture.archiveFile, 'utf8')).includes(fixture.seeded.first.rawText), false);
    assert.ok((await readFile(fixture.archiveFile, 'utf8')).includes(fixture.unrelated.rawText));
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test('P0-A close-out: post-purge residual verification exception stays pending, makes no tombstone, and retry succeeds', async () => {
  const fixture = await setup();
  try {
    fixture.archive.failResidualCheckAt = fixture.archive.residualCheckCalls + 2;
    const failed = await fixture.core.confirmForgetRequest(fixture.request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(failed.ok, false);
    assert.equal(failed.reasonCode, 'PURGE_INCOMPLETE');
    assert.match(failed.reasonSummary ?? '', /simulated archive residual verification failure/);
    const state = fixture.core.readState();
    assert.equal(state.deletionRequests[fixture.request.requestId]?.status, 'pending');
    assert.equal(state.tombstones.length, 0);
    assert.equal(fixture.archive.count(), 1);
    assert.equal(state.deletionRequests[fixture.request.requestId]?.purgeProgress?.completedLayers.includes('conversation-archive'), true);
    const retried = await fixture.core.confirmForgetRequest(fixture.request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(retried.ok, true);
    assert.equal(fixture.core.readState().tombstones.length, 1);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test('P0-A close-out: final transaction that committed before rejecting is reported as success, not failure', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const request = await core.requestForget(id);
  const baseStore = core.store;
  let throwAfterConfirmation = true;
  const postCommitStore: TransactionalStore = {
    read: () => baseStore.read(),
    async transact(work) {
      const result = await baseStore.transact(work);
      if (throwAfterConfirmation && baseStore.read().deletionRequests[request.requestId]?.status === 'confirmed') {
        throwAfterConfirmation = false;
        throw new Error('simulated post-commit transaction rejection');
      }
      return result;
    },
  };
  const wrapped = new MemoryCore({ store: postCommitStore, nowUtc: () => FIXED_NOW });
  const result = await wrapped.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'confirmed');
  assert.equal(throwAfterConfirmation, false);
  const state = wrapped.readState();
  assert.equal(state.tombstones.length, 1);
  assert.equal(state.tombstones[0]?.tombstoneId, result.tombstoneId);
  assert.equal(state.deletionRequests[request.requestId]?.status, 'confirmed');
  assert.equal((await wrapped.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR)).reasonCode, 'DELETION_REQUEST_NOT_PENDING');
});
