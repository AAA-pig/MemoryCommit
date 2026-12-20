import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ConversationArchive,
  createEmptyCoreState,
  openMemoryCore,
  parseBackup,
  resolveManagedArtifactScope,
  serializeBackup,
} from '../../index.js';
import { FIXED_NOW, makeCore, OWNER_DELETION_ACTOR, removeDirectoryLink, seedTwoDayFact, symlinkDirectory } from '../helpers.js';

async function setupFiles() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mc-p0b-'));
  const stateFile = path.join(dir, 'state.json');
  const archiveFile = path.join(dir, 'conversation-archive.jsonl');
  const archive = new ConversationArchive(archiveFile);
  const scope = resolveManagedArtifactScope(stateFile, {});
  const core = await openMemoryCore(stateFile, { nowUtc: () => FIXED_NOW, archive, managedArtifactScope: scope });
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  return { dir, stateFile, archiveFile, archive, scope, core, seeded, id };
}

test('P0-B: purge scrubs linked conversation sessions, source-linked legacy summary views and target-keyed meta', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  await core.store.transact((draft) => {
    draft.conversationSessions[seeded.first.sessionId] = {
      sessionId: seeded.first.sessionId, updatedAtUtc: FIXED_NOW,
      lastUserText: seeded.first.rawText, lastUserSourceId: seeded.first.id, lastUserMessageId: 'm-1',
    };
    draft.conversationSessions['unrelated-session'] = {
      sessionId: 'unrelated-session', updatedAtUtc: FIXED_NOW, lastUserText: 'unrelated message',
      summary: { sessionId: 'unrelated-session', content: 'unrelated summary', updatedAtUtc: FIXED_NOW, writtenBy: 'owner' },
    };
    draft.conversationSessions['hash-session'] = {
      sessionId: 'hash-session', updatedAtUtc: FIXED_NOW, lastUserText: 'user likes apples',
    };
    draft.conversationSessions['guard-session'] = {
      sessionId: 'guard-session', updatedAtUtc: FIXED_NOW,
      pendingEgressGuard: {
        context: { sessionId: 'guard-session', channelType: 'group', presentParticipants: ['owner'], allowedAudience: ['owner'], leakCheckerHealthy: false },
        withheldItemIds: [id, 'keep-me'],
      },
    };
    draft.legacySummaryViews['legacy-summary:target'] = {
      legacyId: 'legacy-old-target', legacyTable: 'message', summaryViewId: 'legacy-summary:target', sourceId: seeded.first.id, content: 'summary text about apples',
    };
    draft.legacySummaryViews['legacy-summary:keep'] = {
      legacyId: 'legacy-old-keep', legacyTable: 'message', summaryViewId: 'legacy-summary:keep', content: 'unrelated summary view',
    };
    draft.meta[`deny_reason:${id}`] = 'sensitive free-text denial reason';
  });
  const request = await core.requestForget(id);
  const confirmed = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
  assert.equal(confirmed.ok, true);
  const state = core.readState();
  assert.equal(state.conversationSessions[seeded.first.sessionId], undefined);
  assert.equal(state.conversationSessions['hash-session'], undefined);
  assert.equal(state.conversationSessions['unrelated-session']?.lastUserText, 'unrelated message');
  assert.deepEqual(state.conversationSessions['guard-session']?.pendingEgressGuard?.withheldItemIds, ['keep-me']);
  assert.equal(state.legacySummaryViews['legacy-summary:target'], undefined);
  assert.ok(state.legacySummaryViews['legacy-summary:keep']);
  assert.equal(state.meta[`deny_reason:${id}`], undefined);
  assert.equal(JSON.stringify(state).includes(seeded.first.rawText), false);
  assert.equal(JSON.stringify(state).includes('sensitive free-text denial reason'), false);
});

test('P0-B: purge removes managed backups, exports, evaluation/log artifacts, stale sidecars and temp files; writes a verified clean backup', async () => {
  const fixture = await setupFiles();
  try {
    const { core, scope, id, seeded, dir } = fixture;
    const item = core.readState().items[id]!;
    const originalBackup = core.exportBackup();
    await mkdir(scope.backupDir, { recursive: true });
    const oldTargetBackup = path.join(scope.backupDir, 'old-target.jsonl');
    const oldUnrelatedBackup = path.join(scope.backupDir, 'old-unrelated.jsonl');
    await writeFile(oldTargetBackup, originalBackup, 'utf8');
    await writeFile(oldUnrelatedBackup, serializeBackup(createEmptyCoreState('other-salt'), FIXED_NOW), 'utf8');
    await mkdir(scope.exportDir, { recursive: true });
    const targetExport = path.join(scope.exportDir, 'old-target.md');
    const keepExport = path.join(scope.exportDir, 'keep.md');
    await writeFile(targetExport, `# MemoryCommit export\n- id: ${id}\n\n${item.content}\n`, 'utf8');
    await writeFile(keepExport, '# unrelated export\n', 'utf8');
    await mkdir(scope.evaluationDir, { recursive: true });
    const evaluationLatest = path.join(scope.evaluationDir, 'retrieval-eval-latest.json');
    const evaluationGolden = path.join(scope.evaluationDir, 'golden_cases.jsonl');
    const evaluationTrend = path.join(scope.evaluationDir, 'retrieval-eval.jsonl');
    await writeFile(evaluationLatest, JSON.stringify({ cases: [{ expectedIds: [id], topKIds: [id], querySha256: 'deadbeef' }] }), 'utf8');
    await writeFile(evaluationGolden, JSON.stringify({ query: item.content, expectedItemIds: [id] }) + '\n', 'utf8');
    await writeFile(evaluationTrend, JSON.stringify({ selfEcho: { cases: 1 } }) + '\n', 'utf8');
    await mkdir(scope.logDir, { recursive: true });
    const targetLog = path.join(scope.logDir, 'state-before.json');
    const keepLog = path.join(scope.logDir, 'ordinary.log');
    await writeFile(targetLog, JSON.stringify({ items: { [id]: item } }), 'utf8');
    await writeFile(keepLog, 'ordinary log without target', 'utf8');
    const stateTemp = path.join(dir, 'state.json.123.456.tmp');
    await writeFile(stateTemp, originalBackup, 'utf8');
    const oldSidecar = path.join(dir, 'state.json.clue-old.json');
    await writeFile(oldSidecar, JSON.stringify({ clues: [{ id: 'c1', content: 'apple clue' }], memoryClues: [{ clueId: 'c1', itemId: id, weight: 1 }], links: [] }), 'utf8');
    const request = await core.requestForget(id);
    const confirmed = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(confirmed.ok, true, confirmed.reasonSummary ?? 'confirm failed');
    for (const deleted of [oldTargetBackup, targetExport, evaluationLatest, evaluationGolden, evaluationTrend, targetLog, stateTemp, oldSidecar]) assert.equal(existsSync(deleted), false, deleted);
    for (const kept of [oldUnrelatedBackup, keepExport, keepLog]) assert.equal(existsSync(kept), true, kept);
    assert.equal(fixture.core.readState().tombstones.length, 1);
    assert.equal(confirmed.excludedLocations?.length, 4);
    assert.ok(confirmed.excludedLocations?.some((entry) => entry.code === 'sealed_legacy_archive'));
    assert.equal(confirmed.excludedLocations?.some((entry) => /legacy|external|AstrBot/.test(entry.description)), true);
    assert.equal(confirmed.purgeReports?.every((report) => report.residualMatches === 0), true);
    const names = confirmed.purgeReports?.map((report) => report.layerName) ?? [];
    for (const layer of ['managed-backups', 'managed-exports', 'retrieval-evaluation-artifacts', 'managed-logs', 'state-auxiliary-and-temp']) assert.ok(names.includes(layer), layer);
    const backupReceipt = confirmed.postPurgeBackup;
    assert.ok(backupReceipt);
    assert.equal(backupReceipt.checksumVerified, true);
    assert.equal(existsSync(backupReceipt.path), true);
    assert.ok(backupReceipt.path.startsWith(scope.backupDir));
    const backupText = await readFile(backupReceipt.path, 'utf8');
    assert.equal(backupText.includes(item.content), false);
    assert.equal(backupText.includes(seeded.first.rawText), false);
    assert.equal(backupText.includes(seeded.second.rawText), false);
    const parsed = parseBackup(backupText);
    assert.equal(parsed.state.items[id], undefined);
    assert.equal(parsed.state.sources[seeded.first.id], undefined);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test('P0-B: an unreadable managed layer leaves the request pending across reopen and retry succeeds after repair', async () => {
  const fixture = await setupFiles();
  try {
    const { core, scope, id, stateFile, archiveFile } = fixture;
    await mkdir(scope.backupDir, { recursive: true });
    const broken = path.join(scope.backupDir, 'broken.jsonl');
    await writeFile(broken, 'this is not a valid MemoryCommit backup', 'utf8');
    const request = await core.requestForget(id);
    const failed = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(failed.ok, false);
    assert.equal(failed.reasonCode, 'PURGE_INCOMPLETE');
    assert.match(failed.reasonSummary ?? '', /Managed backup is unreadable/);
    assert.equal(failed.excludedLocations?.length, 4);
    const pending = core.readState();
    assert.equal(pending.deletionRequests[request.requestId]?.status, 'pending');
    assert.equal(pending.tombstones.length, 0);
    assert.equal(pending.items[id], undefined);
    assert.equal((await readFile(broken, 'utf8')).includes('not a valid'), true);
    const reopenedArchive = new ConversationArchive(archiveFile);
    const reopened = await openMemoryCore(stateFile, { nowUtc: () => FIXED_NOW, archive: reopenedArchive, managedArtifactScope: scope });
    assert.equal(reopened.readState().deletionRequests[request.requestId]?.status, 'pending');
    await unlink(broken);
    const retried = await reopened.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(retried.ok, true, retried.reasonSummary ?? 'retry failed');
    assert.equal(reopened.readState().tombstones.length, 1);
    assert.equal(existsSync(retried.postPurgeBackup?.path ?? ''), true);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test('P0-B: purge leaves a disposable sealed-legacy fixture (db, wal, shm, journal and backup) byte-identical and discloses exclusions', async () => {
  const fixture = await setupFiles();
  try {
    const legacyDir = path.join(fixture.dir, 'legacy-archive');
    await mkdir(legacyDir, { recursive: true });
    const legacyFiles = ['ledger.db', 'ledger.db-wal', 'ledger.db-shm', 'ledger.db-journal', 'ledger.backup.db'];
    const before = new Map<string, Buffer>();
    for (const name of legacyFiles) {
      const bytes = Buffer.from(`sealed legacy bytes ${name} ${fixture.id} user likes apples`, 'utf8');
      before.set(name, bytes);
      await writeFile(path.join(legacyDir, name), bytes);
    }
    const request = await fixture.core.requestForget(fixture.id);
    const confirmed = await fixture.core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(confirmed.ok, true, confirmed.reasonSummary ?? 'confirm failed');
    for (const name of legacyFiles) assert.deepEqual(await readFile(path.join(legacyDir, name)), before.get(name));
    assert.deepEqual((await readdir(legacyDir)).sort(), [...legacyFiles].sort());
    assert.ok(confirmed.excludedLocations?.some((entry) => entry.code === 'sealed_legacy_archive'));
    assert.match(confirmed.excludedLocations?.find((entry) => entry.code === 'sealed_legacy_archive')?.description ?? '', /-wal\/-shm|wal|shm/i);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test('P0-B: a directory junction inside an artifact root cannot redirect deletion outside that root', async () => {
  const fixture = await setupFiles();
  try {
    const { core, scope, id } = fixture;
    const outside = path.join(fixture.dir, 'outside');
    await mkdir(outside, { recursive: true });
    const outsideFile = path.join(outside, 'outside-secret.txt');
    const outsideText = `outside secret user likes apples ${id}`;
    await writeFile(outsideFile, outsideText, 'utf8');
    await mkdir(scope.exportDir, { recursive: true });
    const junction = path.join(scope.exportDir, 'linked-outside');
    await symlinkDirectory(outside, junction);
    const request = await core.requestForget(id);
    const failed = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(failed.ok, false);
    assert.equal(failed.reasonCode, 'PURGE_INCOMPLETE');
    assert.match(failed.reasonSummary ?? '', /symlink/i);
    assert.equal(await readFile(outsideFile, 'utf8'), outsideText);
    assert.equal(core.readState().deletionRequests[request.requestId]?.status, 'pending');
    assert.equal(core.readState().tombstones.length, 0);
    await removeDirectoryLink(junction);
    const retried = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(retried.ok, true);
    assert.equal(await readFile(outsideFile, 'utf8'), outsideText);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test('P0-B: managed artifact scope follows configured new-system root and refuses legacy-root overlap', () => {
  const root = path.join(os.tmpdir(), 'mc-p0b-scope');
  const fromEnv = resolveManagedArtifactScope(path.join(root, 'active', 'state.json'), { JJ_STORAGE_ROOT: root });
  assert.equal(fromEnv.backupDir, path.join(root, 'backup'));
  assert.equal(fromEnv.exportDir, path.join(root, 'exports'));
  assert.equal(fromEnv.evaluationDir, path.join(root, 'active', 'evaluation'));
  assert.equal(fromEnv.logDir, path.join(root, 'active', 'logs'));
  const derived = resolveManagedArtifactScope(path.join(root, 'active', 'state.json'), {});
  assert.equal(derived.backupDir, path.join(root, 'backup'));
  assert.throws(
    () => resolveManagedArtifactScope(path.join(root, 'active', 'state.json'), { JJ_STORAGE_ROOT: root, JJ_MEMORY_DIR: path.join(root, 'legacy-archive') }),
    /legacy archive/,
  );
});
