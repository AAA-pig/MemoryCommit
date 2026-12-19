import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCore, OWNER_DELETION_ACTOR, seedTwoDayFact } from '../helpers.js';

test('Task D: old backup restore after confirmed purge cannot restore blocked item sources or derived state', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const backup = core.exportBackup();
  const request = await core.requestForget(id);
  const confirmed = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
  assert.equal(confirmed.ok, true);
  assert.equal(core.readState().sources[seeded.first.id], undefined);
  const restored = await core.importBackup(backup);
  assert.equal(restored.imported, true);
  assert.ok(restored.blockedByTombstone >= 1);
  const state = core.readState();
  assert.equal(state.items[id], undefined);
  for (const source of [seeded.first, seeded.second]) {
    assert.equal(state.sources[source.id], undefined);
    assert.equal(state.sourceStates[source.id], undefined);
  }
  assert.equal(core.search('apples', 5).length, 0);
  assert.equal(core.searchForInjection('apples', 5).length, 0);
  assert.equal(Object.keys(state.snapshots).length, 0);
  const snapshot = await core.captureSnapshot({ runId: 'task-d-after-restore', cycle: 'manual' });
  assert.equal(snapshot.sources.some((source) => source.id === seeded.first.id), false);
  assert.equal(snapshot.items.some((item) => item.id === id), false);
  assert.equal(JSON.stringify(state).includes(seeded.first.rawText), false);
  assert.equal(core.exportBackup().includes(seeded.first.rawText), false);
});
