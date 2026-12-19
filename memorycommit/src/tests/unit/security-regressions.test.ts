import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCoreStorageRegistry, openMemoryCore } from '../../index.js';
import { computeSaltedContentHash } from '../../core/ledger/fingerprint.js';
import { addSource, commitOnSnapshot, forgetAfterVerifiedPurge, makePurgeVerifiedCore, OWNER, seedTwoDayFact, spanOf } from '../helpers.js';

test('deletion safety: confirmed two-stage deletion retires an existing matching item', async () => {
  const core = makePurgeVerifiedCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  await forgetAfterVerifiedPurge(core, id);
  assert.equal(core.readState().items[id], undefined);
  assert.equal(core.search('apples', 5).length, 0);
  assert.equal(core.readState().tombstones.length, 1);
});

test('deletion safety: forgetItem removes all derived graph/access/recency state', async () => {
  const core = makePurgeVerifiedCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  await core.recordAccess([id], 'search');
  await core.setLegacyClueGraph({
    clues: [{ id: 'c1', content: 'apple' }],
    memoryClues: [{ clueId: 'c1', itemId: id, weight: 1 }],
    links: [],
  });
  await core.store.transact((d) => { d.injectionRecency = { [id]: core.nowUtc() }; });
  const res = await forgetAfterVerifiedPurge(core, id);
  const state = core.readState();
  assert.equal(state.items[id], undefined);
  assert.equal(state.accessLog.some((e) => e.itemId === id), false);
  assert.equal(state.injectionRecency?.[id], undefined);
  assert.equal(state.legacyClueGraph?.memoryClues.length, 0);
  assert.equal(state.legacyClueGraph?.clues.length, 0);
  assert.equal(state.tombstones.some((t) => t.tombstoneId === res.tombstoneId), true);
  assert.equal(core.search('apples', 5).length, 0);
  assert.equal(core.selfCheck().ok, true);
});

test('deletion safety: forgetting a pending confirmation prevents old approval from reviving it', async () => {
  const core = makePurgeVerifiedCore();
  const src = await addSource(core, { rawText: '我确诊了抑郁症' });
  const snapshot = await core.captureSnapshot({ runId: 'forget-confirm', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(src)], {
    content: 'user has a depression diagnosis',
    topicSlot: 'health.mental',
    candidateKind: 'fact',
  });
  assert.ok(receipt.queueId);
  const registry = createCoreStorageRegistry(core.store);
  const hash = computeSaltedContentHash('user has a depression diagnosis', core.readState().salt);
  assert.ok(await registry.countResidualHashes([hash]) > 0);
  await forgetAfterVerifiedPurge(core, receipt.itemId as string);
  assert.equal(await registry.countResidualHashes([hash]), 0);
  assert.equal(core.readState().items[receipt.itemId as string], undefined);
  const approval = await core.approveConfirmation(receipt.queueId as string, OWNER);
  assert.equal(approval.ok, false);
  assert.equal(core.readState().items[receipt.itemId as string], undefined);
});

test('backup restore cannot resurrect items deleted after the backup was taken', async () => {
  const core = makePurgeVerifiedCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const oldBackup = core.exportBackup();
  await forgetAfterVerifiedPurge(core, id);
  assert.equal(core.readState().items[id], undefined);
  const result = await core.importBackup(oldBackup);
  assert.equal(result.imported, true);
  assert.ok(result.blockedByTombstone >= 1);
  assert.equal(core.readState().items[id], undefined);
  assert.equal(core.search('apples', 5).length, 0);
  assert.ok(core.readState().tombstones.length > 0);
});

test('two JsonFileStore instances writing one state file do not lose either write', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-file-lock-'));
  try {
    const statePath = path.join(dir, 'state.json');
    const a = await openMemoryCore(statePath);
    const b = await openMemoryCore(statePath);
    await Promise.all([
      addSource(a, { rawText: 'first record' }),
      addSource(b, { rawText: 'second record' }),
    ]);
    const reopened = await openMemoryCore(statePath);
    assert.equal(Object.keys(reopened.readState().sources).length, 2);
    assert.equal(Object.keys(b.readState().sources).length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
