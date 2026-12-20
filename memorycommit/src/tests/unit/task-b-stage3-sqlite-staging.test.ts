import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createEmptyCoreState, type CoreState } from '../../core/store/db.js';
import { removeDirectoryLink, symlinkDirectory } from '../helpers.js';
import { computeSaltedContentHash } from '../../core/ledger/fingerprint.js';
import type { SuppressionRecord } from '../../core/types/ledger-egress.js';
import { resolveStorageLayout } from '../../core/storage/layout-resolver.js';
import {
  STAGING_BACKUP_FILE,
  STAGING_DATABASE_FILE,
  SqliteStagingVerificationError,
  runSqliteStagingVerification,
  type SqliteStagingVerificationReport,
} from '../../core/store/sqlite-staging-verify.js';

const NOW = '2026-12-20T00:00:00.000Z';
const GROUP_ID = 'aiocqhttp:GroupMessage:99';
const OWNER_DM = 'aiocqhttp:FriendMessage:owner';

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

async function snapshotTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string, prefix: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, rel);
      else out[rel] = (await readFile(full)).toString('base64');
    }
  }
  await walk(root, '');
  return out;
}

function archiveRecord(seq: number, id: string, sessionId: string, speaker: string, recordedAtUtc: string, rawText: string): Record<string, unknown> {
  return {
    seq, id, sessionId, speaker, audience: [speaker], rawText, frame: 'literal', isRoleplaySegment: false,
    validTimeUtc: null, timeQuality: 'unknown', recordedAtUtc, provenance: 'live', role: 'user',
  };
}

function archiveText(records: readonly Record<string, unknown>[]): string {
  return records.length === 0 ? '' : records.map((record) => JSON.stringify(record)).join('\n') + '\n';
}

interface Fixture {
  readonly root: string;
  readonly statePath: string;
  readonly archivePath: string;
  readonly stagingDir: string;
  readonly layout: ReturnType<typeof resolveStorageLayout>;
}

async function fixture(state: CoreState, archive: string): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-stage3-source-'));
  const stagingDir = await mkdtemp(path.join(os.tmpdir(), 'mc-stage3-staging-'));
  await mkdir(path.join(root, 'active'), { recursive: true });
  const statePath = path.join(root, 'active', 'state.json');
  const archivePath = path.join(root, 'active', 'conversation-archive.jsonl');
  const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: root });
  await writeFile(statePath, JSON.stringify(state), 'utf8');
  await writeFile(archivePath, archive, 'utf8');
  return { root, statePath, archivePath, stagingDir, layout };
}

function retentionState(): CoreState {
  const state = createEmptyCoreState('stage3-salt');
  state.archiveCursors = { 'dreaming-archive': '10', 'other-reader': '2' };
  state.conversationSessions = {
    [GROUP_ID]: {
      sessionId: GROUP_ID, updatedAtUtc: NOW, lastUserText: 'hello world',
      summary: { sessionId: GROUP_ID, content: 'group summary raw', updatedAtUtc: NOW, writtenBy: 'model' },
    },
    [OWNER_DM]: {
      sessionId: OWNER_DM, updatedAtUtc: NOW,
      summary: { sessionId: OWNER_DM, content: 'owner summary', updatedAtUtc: NOW, writtenBy: 'owner' },
    },
  };
  (state.items as Record<string, unknown>)['item-a'] = {
    subject: 'user', topicSlot: 'topic.stage3', content: 'stage3 item content', supportingSourceIds: [],
    evidenceSpans: [
      { sourceId: 'g1', startOffset: 0, endOffset: 5, quotedText: 'hello' },
      { sourceId: 'g6', startOffset: 0, endOffset: 2, quotedText: 'ab' },
      { sourceId: 'g6', startOffset: 3, endOffset: 5, quotedText: 'de' },
      { sourceId: 'g5', startOffset: 0, endOffset: 3, quotedText: 'opt' },
    ],
  };
  return state;
}

function retentionArchive(): Record<string, unknown>[] {
  return [
    archiveRecord(1, 'g1', GROUP_ID, 'alice', '2026-12-12T00:00:00.000Z', 'hello world'),
    archiveRecord(2, 'g2', GROUP_ID, 'alice', '2026-12-12T00:00:00.000Z', 'unreferenced secret'),
    archiveRecord(3, 'g3', GROUP_ID, 'alice', '2026-12-14T00:00:00.000Z', 'recent group text'),
    archiveRecord(4, 'dm1', OWNER_DM, 'owner', '2026-12-12T00:00:00.000Z', 'old owner dm text'),
    archiveRecord(5, 'g5', GROUP_ID, 'bob', '2026-12-12T00:00:00.000Z', 'optout'),
    archiveRecord(6, 'g6', GROUP_ID, 'alice', '2026-12-12T00:00:00.000Z', 'abcdef'),
  ];
}

function assertReportExpected(report: SqliteStagingVerificationReport): void {
  assert.equal(report.mode, 'isolated-staging-verification');
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.validation.inMemory, false);
  assert.equal(report.validation.integrityCheck, 'ok');
  assert.equal(report.validation.foreignKeyViolations, 0);
  assert.equal(report.validation.walCheckpoint, 'truncated');
  assert.equal(report.validation.backupIntegrityCheck, 'ok');
  assert.equal(report.validation.backupForeignKeyViolations, 0);
  assert.equal(report.validation.sqliteSchemaVersion, 1);
  assert.equal(report.comparisons.length, 11);
  for (const comparison of report.comparisons) assert.equal(comparison.expected, comparison.actual);
  assert.equal(report.archive.sequenceHighWater, 10);
  assert.deepEqual(report.archive.cursors.map((c) => [c.name, c.highWater]), [['dreaming-archive', 10], ['other-reader', 2]]);
}

test('Task B Stage 3 staging: in isolated directory writes DB, truncates WAL, VACUUM INTO backup matches expected rows/HWMs/values', async () => {
  const fx = await fixture(retentionState(), archiveText(retentionArchive()));
  try {
    const before = await snapshotTree(fx.root);
    const report = await runSqliteStagingVerification({
      statePath: fx.statePath, stagingDir: fx.stagingDir, layout: fx.layout, nowUtc: NOW,
      currentGuards: { groupOptouts: [{ sessionId: GROUP_ID, participantId: 'bob' }, { sessionId: GROUP_ID, participantId: 'carol' }] },
      restoredGroupOptouts: [{ sessionId: GROUP_ID, participantId: 'bob' }],
    });
    assertReportExpected(report);
    assert.equal(report.staging.databasePath, path.join(fx.stagingDir, STAGING_DATABASE_FILE));
    assert.equal(report.staging.backupPath, path.join(fx.stagingDir, STAGING_BACKUP_FILE));
    assert.equal(report.staging.walBytes, 0);
    assert.equal((await stat(report.staging.databasePath)).isFile(), true);
    assert.equal((await stat(report.staging.backupPath)).isFile(), true);
    assert.equal(report.staging.backupSha256, sha256Hex(await readFile(report.staging.backupPath)));
    assert.equal(report.staging.backupBytes, (await stat(report.staging.backupPath)).size);
    assert.deepEqual(report.groupRetention, {
      consideredArchiveRecords: 6, nonGroupArchiveRecords: 1, groupArchiveRecords: 5,
      activeGroupArchiveRecords: 1, expiredGroupArchiveRecords: 3, optedOutArchiveRecords: 1,
      excerptOnlyArchiveRecords: 2, expiredUnreferencedArchiveRecords: 1, retainedExcerpts: 3,
    });
    assert.deepEqual(report.groupConversationSessions, { groupSessionsSeen: 1, groupSummariesDropped: 1 });
    assert.deepEqual(report.counts, {
      items: 1, sources: 0, tombstones: 0, conversationSessions: 2, evidenceSpans: 4, archiveRecords: 6,
      groupArchiveRecords: 5, retainedArchiveRecords: 4, archivedExcerpts: 3, groupOptouts: 2, cursorRows: 2, retentionRuns: 1,
    });
    assert.equal(report.guard.tombstones, 0);
    assert.equal(report.guard.suppressions, 0);
    assert.equal(report.guard.deletionRequests, 0);
    assert.equal(report.guard.groupOptouts, 2);
    assert.equal(report.guard.itemsBefore, 1);
    assert.equal(report.guard.itemsAfter, 1);
    assert.equal(report.guard.archiveRecordsAfterGuard, 6);
    assert.equal(report.guard.archiveRecordsAfterRetention, 4);
    assert.equal(report.guard.groupSummariesDropped, 1);
    assert.equal(report.guard.sourcesBefore, 0);
    assert.equal(report.guard.sourcesAfter, 0);
    assert.deepEqual(await snapshotTree(fx.root), before);
    assert.deepEqual((await readdir(fx.stagingDir)).sort(), [STAGING_BACKUP_FILE, STAGING_DATABASE_FILE].sort());
    const db = new DatabaseSync(report.staging.databasePath, { readOnly: true });
    try {
      assert.equal((db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>).integrity_check, 'ok');
      assert.equal((db.prepare('SELECT high_water FROM archive_sequence_hwm').get() as { high_water: number }).high_water, 10);
      const stateRow = db.prepare('SELECT state_json FROM active_state_document').get() as { state_json: string };
      const active = JSON.parse(stateRow.state_json) as CoreState;
      assert.equal(Object.hasOwn(active.conversationSessions[GROUP_ID] ?? {}, 'summary'), false);
      assert.ok(active.conversationSessions[OWNER_DM]?.summary);
      assert.deepEqual(active.archiveCursors, {});
      const rows = db.prepare('SELECT seq, retention_state, raw_text FROM archive_records ORDER BY seq').all() as Array<{ seq: number; retention_state: string; raw_text: string | null }>;
      assert.deepEqual(rows.map((row) => [row.seq, row.retention_state]), [[1, 'excerpt_only'], [3, 'full'], [4, 'full'], [6, 'excerpt_only']]);
      assert.equal(rows.find((row) => row.seq === 1)?.raw_text, null);
      assert.deepEqual(db.prepare('SELECT quoted_text FROM archive_excerpts ORDER BY archive_seq, start_offset').all().map((row) => (row as { quoted_text: string }).quoted_text), ['hello', 'ab', 'de']);
      assert.deepEqual(db.prepare('SELECT name, high_water FROM archive_cursor_hwm ORDER BY name').all().map((row) => [ (row as { name: string }).name, (row as { high_water: number }).high_water ]), [['dreaming-archive', 10], ['other-reader', 2]]);
      assert.equal(db.prepare('SELECT count(*) AS n FROM group_optouts').get()!.n, 2);
    } finally { db.close(); }
    const backup = new DatabaseSync(report.staging.backupPath, { readOnly: true });
    try { assert.equal((backup.prepare('PRAGMA integrity_check').get() as Record<string, unknown>).integrity_check, 'ok'); } finally { backup.close(); }
    const walAfterInspection = `${report.staging.databasePath}-wal`;
    if (existsSync(walAfterInspection)) assert.equal((await stat(walAfterInspection)).size, 0);
  } finally { await rm(fx.root, { recursive: true, force: true }); await rm(fx.stagingDir, { recursive: true, force: true }); }
});

function guardRecord(seq: number, id: string, sessionId: string, speaker: string, recordedAtUtc: string, rawText: string): Record<string, unknown> {
  return archiveRecord(seq, id, sessionId, speaker, recordedAtUtc, rawText);
}

function guardState(): CoreState {
  const state = createEmptyCoreState('guard-stage3-salt');
  const makeItem = (id: string, content: string, sourceId: string, spans: unknown[] = []) => ({
    id, subject: 'user', topicSlot: `topic.${id}`, content, supportingSourceIds: [sourceId], evidenceSpans: spans,
  }) as unknown as CoreState['items'][string];
  const makeSource = (id: string, rawText: string) => ({
    id, sessionId: GROUP_ID, speaker: 'alice', audience: ['alice'], rawText, frame: 'literal', isRoleplaySegment: false,
    validTimeUtc: null, timeQuality: 'unknown', recordedAtUtc: NOW, provenance: 'live',
  }) as unknown as CoreState['sources'][string];
  state.items['itemTomb'] = makeItem('itemTomb', 'tombstone secret', 'srcTomb');
  state.items['itemSupp'] = makeItem('itemSupp', 'suppression secret', 'srcSupp');
  state.items['itemKeep'] = makeItem('itemKeep', 'kept content', 'srcKeep', [
    { sourceId: 'gexpired', startOffset: 0, endOffset: 8, quotedText: 'evidence' },
  ]);
  state.sources['srcTomb'] = makeSource('srcTomb', 'tombstone secret');
  state.sources['srcSupp'] = makeSource('srcSupp', 'suppression secret');
  state.sources['srcKeep'] = makeSource('srcKeep', 'kept content');
  state.tombstones = [{
    tombstoneId: 'tomb1', scope: 'item', saltedContentHash: computeSaltedContentHash('tombstone secret', state.salt),
    createdAtUtc: NOW, retainUntilUtc: '9999-12-31T23:59:59.999Z',
  }];
  state.archiveCursors = { 'dreaming-archive': '11' };
  state.conversationSessions[GROUP_ID] = {
    sessionId: GROUP_ID, updatedAtUtc: NOW,
    summary: { sessionId: GROUP_ID, content: 'group summary secret', updatedAtUtc: NOW, writtenBy: 'model' },
  };
  state.conversationSessions[OWNER_DM] = {
    sessionId: OWNER_DM, updatedAtUtc: NOW,
    summary: { sessionId: OWNER_DM, content: 'owner summary ok', updatedAtUtc: NOW, writtenBy: 'owner' },
  };
  state.conversationSessions['aiocqhttp:GroupMessage:77'] = {
    sessionId: 'aiocqhttp:GroupMessage:77', updatedAtUtc: NOW,
    summary: { sessionId: 'aiocqhttp:GroupMessage:77', content: 'independent group summary', updatedAtUtc: NOW, writtenBy: 'model' },
  };
  return state;
}

function guardArchive(): Record<string, unknown>[] {
  return [
    guardRecord(1, 'srcTomb', GROUP_ID, 'alice', '2026-12-18T00:00:00.000Z', 'tombstone secret'),
    guardRecord(2, 'srcSupp', GROUP_ID, 'alice', '2026-12-18T00:00:00.000Z', 'suppression secret'),
    guardRecord(3, 'gexpired', GROUP_ID, 'alice', '2026-12-12T00:00:00.000Z', 'evidence exact words'),
    guardRecord(4, 'gkeep', GROUP_ID, 'alice', '2026-12-18T00:00:00.000Z', 'recent group content'),
    guardRecord(5, 'gopt', GROUP_ID, 'bob', '2026-12-18T00:00:00.000Z', 'opted out content'),
    guardRecord(6, 'dm1', OWNER_DM, 'owner', '2026-12-10T00:00:00.000Z', 'old owner dm'),
  ];
}

test('Task B Stage 3 staging: tombstone and suppression guards filter items/sources/archive before retention and summary drop', async () => {
  const state = guardState();
  const suppression: SuppressionRecord = {
    suppressionId: 'supp1', scope: 'content_hash', saltedContentHash: computeSaltedContentHash('suppression secret', state.salt),
    originReason: 'user_denial', createdAtUtc: NOW, active: true,
  };
  const fx = await fixture(state, archiveText(guardArchive()));
  try {
    const sourceBefore = await snapshotTree(fx.root);
    const report = await runSqliteStagingVerification({
      statePath: fx.statePath, stagingDir: fx.stagingDir, layout: fx.layout, nowUtc: NOW,
      currentGuards: { suppressions: [suppression], groupOptouts: [{ sessionId: GROUP_ID, participantId: 'bob' }] },
    });
    assert.equal(report.guard.tombstones, 1);
    assert.equal(report.guard.suppressions, 1);
    assert.equal(report.guard.groupOptouts, 1);
    assert.equal(report.guard.itemsBefore, 3);
    assert.equal(report.guard.itemsAfter, 1);
    assert.equal(report.guard.sourcesBefore, 3);
    assert.equal(report.guard.sourcesAfter, 1);
    assert.equal(report.guard.archiveRecordsBefore, 6);
    assert.equal(report.guard.archiveRecordsAfterGuard, 4);
    assert.equal(report.guard.archiveRecordsAfterRetention, 3);
    assert.equal(report.guard.groupSummariesDropped, 1);
    assert.deepEqual(report.groupRetention, {
      consideredArchiveRecords: 4, nonGroupArchiveRecords: 1, groupArchiveRecords: 3,
      activeGroupArchiveRecords: 1, expiredGroupArchiveRecords: 1, optedOutArchiveRecords: 1,
      excerptOnlyArchiveRecords: 1, expiredUnreferencedArchiveRecords: 0, retainedExcerpts: 1,
    });
    assert.equal(report.counts.items, 1);
    assert.equal(report.counts.sources, 1);
    assert.equal(report.counts.tombstones, 1);
    assert.equal(report.counts.evidenceSpans, 1);
    assert.equal(report.counts.archiveRecords, 6);
    assert.equal(report.counts.retainedArchiveRecords, 3);
    assert.equal(report.counts.archivedExcerpts, 1);
    assert.equal(report.counts.groupOptouts, 1);
    const db = new DatabaseSync(report.staging.databasePath, { readOnly: true });
    try {
      const stateRow = db.prepare('SELECT state_json FROM active_state_document').get() as { state_json: string };
      assert.equal(stateRow.state_json.includes('tombstone secret'), false);
      assert.equal(stateRow.state_json.includes('suppression secret'), false);
      const active = JSON.parse(stateRow.state_json) as CoreState;
      assert.deepEqual(Object.keys(active.items), ['itemKeep']);
      assert.deepEqual(Object.keys(active.sources), ['srcKeep']);
      assert.equal(Object.hasOwn(active.conversationSessions[GROUP_ID] ?? {}, 'summary'), false);
      assert.deepEqual(db.prepare('SELECT id FROM archive_records ORDER BY seq').all().map((row) => (row as { id: string }).id), ['gexpired', 'gkeep', 'dm1']);
      assert.deepEqual(db.prepare('SELECT quoted_text FROM archive_excerpts').all().map((row) => (row as { quoted_text: string }).quoted_text), ['evidence']);
    } finally { db.close(); }
    assert.deepEqual(await snapshotTree(fx.root), sourceBefore);
  } finally { await rm(fx.root, { recursive: true, force: true }); await rm(fx.stagingDir, { recursive: true, force: true }); }
});

test('Task B Stage 3 staging: non-empty, overlapping, alias, invalid and legacy staging directories fail closed before writes', async () => {
  const fx = await fixture(retentionState(), archiveText(retentionArchive()));
  try {
    await writeFile(path.join(fx.stagingDir, 'marker.txt'), 'marker', 'utf8');
    await assert.rejects(runSqliteStagingVerification({ statePath: fx.statePath, stagingDir: fx.stagingDir, layout: fx.layout, nowUtc: NOW }), (e: unknown) => e instanceof SqliteStagingVerificationError && e.code === 'STAGING_DIR_NOT_EMPTY');
    assert.equal(await readFile(path.join(fx.stagingDir, 'marker.txt'), 'utf8'), 'marker');
    await rm(path.join(fx.stagingDir, 'marker.txt'));
    const overlap = path.join(fx.root, 'staging-here');
    await mkdir(overlap);
    let overlapErr: unknown;
    try {
      await runSqliteStagingVerification({ statePath: fx.statePath, stagingDir: overlap, layout: fx.layout, nowUtc: NOW });
      assert.fail('Expected STAGING_DIR_OVERLAPS_STORAGE');
    } catch (e: unknown) {
      overlapErr = e;
    }
    assert.equal((overlapErr as { name?: string }).name, 'SqliteStagingVerificationError');
    assert.equal((overlapErr as { code?: string }).code, 'STAGING_DIR_OVERLAPS_STORAGE');
    assert.match(String((overlapErr as { message?: string }).message ?? ''), /STAGING_DIR_OVERLAPS_STORAGE/);
    const legacyStage = path.join(fx.root, 'legacy-archive', 'staging-here');
    await mkdir(legacyStage, { recursive: true });
    await assert.rejects(runSqliteStagingVerification({ statePath: fx.statePath, stagingDir: legacyStage, layout: fx.layout, nowUtc: NOW }), (e: unknown) => e instanceof SqliteStagingVerificationError && e.code === 'STAGING_DIR_LEGACY');
    const alias = await mkdtemp(path.join(os.tmpdir(), 'mc-stage3-alias-'));
    try {
      await rmdir(alias);
      await symlinkDirectory(fx.stagingDir, alias);
      await assert.rejects(runSqliteStagingVerification({ statePath: fx.statePath, stagingDir: alias, layout: fx.layout, nowUtc: NOW }), (e: unknown) => e instanceof SqliteStagingVerificationError && (e.code === 'STAGING_DIR_ALIAS' || e.code === 'STAGING_DIR_INVALID'));
    } finally { await removeDirectoryLink(alias).catch(() => undefined); }
    let missingErr: unknown;
    try {
      await runSqliteStagingVerification({ statePath: fx.statePath, stagingDir: path.join(os.tmpdir(), 'my-missing-stage3-dir'), layout: fx.layout, nowUtc: NOW });
      assert.fail('Expected STAGING_DIR_INVALID');
    } catch (e: unknown) {
      missingErr = e;
    }
    assert.equal((missingErr as { code?: string }).code, 'STAGING_DIR_INVALID');
    assert.match(String((missingErr as { message?: string }).message ?? ''), /STAGING_DIR_INVALID/);
  } finally { await rm(fx.root, { recursive: true, force: true }); await rm(fx.stagingDir, { recursive: true, force: true }); }
});

test('Task B Stage 3 staging: corrupt VACUUM INTO backup fails validation, rolls back staging artifacts and refuses report', async () => {
  const fx = await fixture(retentionState(), archiveText(retentionArchive()));
  try {
    assert.equal((await readdir(fx.stagingDir)).length, 0);
    await assert.rejects(
      runSqliteStagingVerification({
        statePath: fx.statePath, stagingDir: fx.stagingDir, layout: fx.layout, nowUtc: NOW,
        testHooks: { afterBackupWritten: async () => { await writeFile(path.join(fx.stagingDir, STAGING_BACKUP_FILE), 'corrupted backup', 'utf8'); } },
      }),
      (e: unknown) => e instanceof SqliteStagingVerificationError && e.code === 'BACKUP_VALIDATION_FAILED',
    );
    assert.deepEqual(await readdir(fx.stagingDir), []);
  } finally { await rm(fx.root, { recursive: true, force: true }); await rm(fx.stagingDir, { recursive: true, force: true }); }
});

test('Task B Stage 3 staging: source hash drift after import rolls back and refuses output', async () => {
  const fx = await fixture(retentionState(), archiveText(retentionArchive()));
  try {
    const original = await readFile(fx.archivePath);
    await assert.rejects(
      runSqliteStagingVerification({
        statePath: fx.statePath, stagingDir: fx.stagingDir, layout: fx.layout, nowUtc: NOW,
        testHooks: { afterImportWritten: async () => { await writeFile(fx.archivePath, Buffer.concat([original, Buffer.from('\n')])); } },
      }),
      (e: unknown) => e instanceof SqliteStagingVerificationError && e.code === 'SOURCE_CHANGED',
    );
    assert.deepEqual(await readdir(fx.stagingDir), []);
  } finally { await rm(fx.root, { recursive: true, force: true }); await rm(fx.stagingDir, { recursive: true, force: true }); }
});
