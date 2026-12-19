import test from 'node:test';
import assert from 'node:assert/strict';
import { ConversationArchive } from '../../core/archive/conversation-archive.js';
import { createCoreStorageRegistry } from '../../index.js';
import { computeSaltedContentHash } from '../../core/ledger/fingerprint.js';
import { makeCore, OWNER_DELETION_ACTOR, seedTwoDayFact } from '../helpers.js';

class LeakyArchive extends ConversationArchive {
  override purgeByIds(_ids: readonly string[], _saltedHashes: readonly string[], _salt: string): number {
    return 0;
  }
}

test('Task B verified purge: confirmation purges all state layers and the conversation archive with zero residuals', async () => {
  const archive = new ConversationArchive();
  const core = makeCore({ archive });
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const before = core.readState();
  const item = before.items[id]!;
  archive.append(seeded.first);
  archive.append(seeded.second);
  const contentHash = computeSaltedContentHash(item.content, before.salt);
  const sourceHashes = [seeded.first, seeded.second].map((source) => computeSaltedContentHash(source.rawText, before.salt));
  assert.equal(archive.countResidualHashes(sourceHashes, before.salt), 2);
  const request = await core.requestForget(id);
  assert.equal(archive.count(), 2);
  const confirmed = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
  assert.equal(confirmed.ok, true);
  const reports = confirmed.purgeReports ?? [];
  assert.equal(reports.every((report) => report.residualMatches === 0), true);
  assert.equal(reports.some((report) => report.layerName === 'conversation-archive' && report.purgedCount === 2), true);
  assert.equal(reports.some((report) => report.layerName === 'primary-state'), true);
  assert.equal(archive.count(), 0);
  assert.equal(archive.countResidualHashes(sourceHashes, before.salt), 0);
  const state = core.readState();
  assert.equal(state.items[id], undefined);
  assert.equal(state.sources[seeded.first.id], undefined);
  assert.equal(state.deletionRequests[request.requestId]?.status, 'confirmed');
  assert.equal(state.tombstones.length, 1);
  assert.equal(state.tombstones[0]?.saltedContentHash, contentHash);
  assert.equal(JSON.stringify(state).includes(item.content), false);
  assert.equal(JSON.stringify(state).includes(seeded.first.rawText), false);
  assert.equal(JSON.stringify(state).includes(seeded.second.rawText), false);
  assert.equal(await createCoreStorageRegistry(core.store).countResidualHashes([contentHash]), 0);
  assert.equal(core.search('apples', 5).length, 0);
  assert.equal(core.searchForInjection('apples', 5).length, 0);
  const snapshot = await core.captureSnapshot({ runId: 'task-b-after-purge', cycle: 'manual' });
  assert.equal(snapshot.items.some((snapshotItem) => snapshotItem.id === id), false);
  assert.equal(snapshot.sources.some((source) => source.id === seeded.first.id), false);
  assert.equal(core.exportBackup().includes(item.content), false);
});

test('Task B verified purge: an archive residual makes confirmation fail closed without a tombstone or success receipt', async () => {
  const archive = new LeakyArchive();
  const core = makeCore({ archive });
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  archive.append(seeded.first);
  archive.append(seeded.second);
  const request = await core.requestForget(id);
  const failed = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
  assert.equal(failed.ok, false);
  assert.equal(failed.reasonCode, 'PURGE_INCOMPLETE');
  assert.match(failed.reasonSummary ?? '', /residual/i);
  const state = core.readState();
  assert.equal(state.deletionRequests[request.requestId]?.status, 'pending');
  assert.equal(state.tombstones.length, 0);
  assert.equal(core.search('apples', 5).length, 0);
  assert.ok(state.suppressions.some((s) => s.requestId === request.requestId && s.active));
  assert.equal(archive.count(), 2);
});
