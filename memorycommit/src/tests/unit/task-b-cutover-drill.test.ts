import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import {
  ConversationArchive,
  InMemoryStore,
  MemoryCore,
  openMemoryCore,
  parseBackup,
  resolveManagedArtifactScope,
  resolveStorageLayout,
  serializeBackup,
  type CoreState,
} from '../../index.js';
import { OWNER_DELETION_ACTOR, addSource, commitOnSnapshot, seedTwoDayFact, spanOf } from '../helpers.js';
import { runSqliteStagingVerification } from '../../core/store/sqlite-staging-verify.js';
import { SQLITE_SCHEMA_TABLE_NAMES } from '../../core/store/sqlite-schema.js';

const NOW = '2026-12-05T12:00:00.000Z';
const SENTINEL = 'PURGE_SENTINEL_cutover_4a33c2c_secret';
const GOLDEN_QUERIES = ['apples', 'sailing compass', 'mysterious cat', 'no-hit-golden-zzz'];

interface DrillFixture {
  readonly root: string;
  readonly statePath: string;
  readonly archivePath: string;
  readonly archive: ConversationArchive;
  readonly layout: ReturnType<typeof resolveStorageLayout>;
  readonly core: MemoryCore;
  readonly seeded: Awaited<ReturnType<typeof seedTwoDayFact>>;
  readonly unknownId: string;
  readonly unknownSourceId: string;
}

async function buildDrillFixture(): Promise<DrillFixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-cutover-drill-'));
  await mkdir(path.join(root, 'active'), { recursive: true });
  const statePath = path.join(root, 'active', 'state.json');
  const archivePath = path.join(root, 'active', 'conversation-archive.jsonl');
  const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: root });
  const archive = new ConversationArchive(archivePath, layout);
  const core = await openMemoryCore(statePath, { layout, nowUtc: () => NOW, archive });
  const seeded = await seedTwoDayFact(core);
  assert.equal(seeded.receipt.accepted, true, JSON.stringify(seeded.receipt));
  const unknownSource = await addSource(core, {
    id: 'src-unknown-time', rawText: 'I keep an old sailing compass.',
    validTimeUtc: null, timeQuality: 'unknown', recordedAtUtc: '2026-12-04T10:00:00.000Z',
  });
  const snapshot = await core.captureSnapshot({ runId: 'cutover-drill-unknown', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(unknownSource)], {
    candidateKind: 'experience', content: 'user keeps an old sailing compass', topicSlot: 'keepsake.compass',
  });
  assert.equal(receipt.accepted, true, JSON.stringify(receipt));
  const unknownId = receipt.itemId as string;
  archive.append(seeded.first);
  archive.append(seeded.second);
  archive.append(unknownSource);
  await core.setArchiveCursor('dreaming-archive', '1');
  return { root, statePath, archivePath, archive, layout, core, seeded, unknownId, unknownSourceId: unknownSource.id };
}

async function cleanupFixture(fx: DrillFixture, stagingDir: string): Promise<void> {
  await rm(fx.root, { recursive: true, force: true });
  await rm(stagingDir, { recursive: true, force: true });
}

function sha256(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex');
}

function searchSummary(core: MemoryCore): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const query of GOLDEN_QUERIES) {
    out[query] = core.search(query, 5).map((hit) => ({ id: hit.item.id, score: hit.score, match: hit.match ?? null }));
  }
  return out;
}

function latestKnownByValidTime(state: CoreState): string | undefined {
  return Object.values(state.items)
    .filter((item) => item.timeQuality !== 'unknown' && typeof item.validFromUtc === 'string' && item.validFromUtc.length > 0)
    .sort((a, b) => String(a.validFromUtc).localeCompare(String(b.validFromUtc)))
    .at(-1)?.id;
}

function assertUtcTimestamps(state: CoreState): void {
  for (const source of Object.values(state.sources)) {
    assert.match(source.recordedAtUtc, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/);
    if (source.validTimeUtc !== null) assert.match(source.validTimeUtc, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/);
  }
  for (const item of Object.values(state.items)) {
    for (const value of [item.createdAtUtc, item.updatedAtUtc, item.validFromUtc, item.validToUtc]) {
      if (value !== undefined && value !== null) assert.match(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/);
    }
  }
}

function readCandidate(stagingDatabasePath: string): { state: CoreState; tableCounts: Record<string, number>; cursorRows: Array<{ name: string; high_water: number }> } {
  const db = new DatabaseSync(stagingDatabasePath, { readOnly: true });
  try {
    const names = [...SQLITE_SCHEMA_TABLE_NAMES];
    const tableCounts: Record<string, number> = {};
    for (const name of names) {
      const row = db.prepare(`SELECT count(*) AS n FROM ${name}`).get() as { n: number };
      tableCounts[name] = Number(row.n);
    }
    const stateRow = db.prepare('SELECT state_json FROM active_state_document WHERE id = 1').get() as { state_json: string };
    const cursorRows = db.prepare('SELECT name, high_water FROM archive_cursor_hwm ORDER BY name').all() as Array<{ name: string; high_water: number }>;
    const state = JSON.parse(stateRow.state_json) as CoreState;
    state.archiveCursors = Object.fromEntries(cursorRows.map((row) => [row.name, String(row.high_water)]));
    return { state, tableCounts, cursorRows };
  } finally { db.close(); }
}

test('Task B cutover drill: JSON→isolated SQLite candidate reconciles all tables, golden queries, dual-time and cursor watermarks', async () => {
  const fx = await buildDrillFixture();
  const stagingDir = await mkdtemp(path.join(os.tmpdir(), 'mc-cutover-stage-'));
  try {
    const baseline = fx.core;
    const baselineState = structuredClone(baseline.readState());
    assert.equal(baselineState.items[fx.unknownId]?.timeQuality, 'unknown');
    assert.equal(baselineState.items[fx.unknownId]?.validFromUtc ?? null, null);
    assert.equal(latestKnownByValidTime(baselineState) === fx.unknownId, false);
    assertUtcTimestamps(baselineState);
    const baselineSummary = searchSummary(baseline);
    assert.ok((baselineSummary.apples as unknown[]).length > 0);
    assert.ok((baselineSummary['sailing compass'] as unknown[]).length > 0);
    assert.deepEqual(baselineSummary['no-hit-golden-zzz'], []);

    const restartBefore = await openMemoryCore(fx.statePath, { layout: fx.layout, nowUtc: () => NOW, archive: new ConversationArchive(fx.archivePath, fx.layout) });
    assert.equal(restartBefore.getArchiveCursor('dreaming-archive'), '1');
    assert.deepEqual(searchSummary(restartBefore), baselineSummary);
    assert.equal(restartBefore.getArchiveCursor('dreaming-archive'), baseline.getArchiveCursor('dreaming-archive'));

    const report = await runSqliteStagingVerification({ statePath: fx.statePath, stagingDir, layout: fx.layout, nowUtc: NOW });
    const candidate = readCandidate(report.staging.databasePath);
    assert.equal(candidate.state.archiveCursors['dreaming-archive'], '1');
    const candidateCore = new MemoryCore({ store: new InMemoryStore(candidate.state), nowUtc: () => NOW });
    const candidateSummary = searchSummary(candidateCore);
    assert.deepEqual(candidateSummary, baselineSummary);
    assert.equal(latestKnownByValidTime(candidate.state), latestKnownByValidTime(baselineState));
    assert.equal(candidate.state.items[fx.unknownId]?.timeQuality, 'unknown');
    assert.equal(candidate.state.items[fx.unknownId]?.validFromUtc ?? null, null);
    assertUtcTimestamps(candidate.state);
    assert.equal(candidateCore.getArchiveCursor('dreaming-archive'), '1');
    assert.equal(candidate.cursorRows.length, 1);
    assert.equal(Number(candidate.cursorRows[0]?.high_water), 1);
    assert.equal(report.archive.sequenceHighWater, 3);
    assert.equal(report.archive.maxSeq, 3);
    assert.deepEqual(report.archive.cursors, [{ name: 'dreaming-archive', highWater: 1 }]);
    const db = new DatabaseSync(report.staging.databasePath, { readOnly: true });
    try {
      const afterCursor = db.prepare('SELECT id FROM archive_records WHERE seq > ? ORDER BY seq').all(1) as Array<{ id: string }>;
      const expectedAfterCursor = fx.archive.readAfter('1', 100).records.map((record) => record.id);
      assert.deepEqual(afterCursor.map((row) => row.id), expectedAfterCursor);
      assert.equal(afterCursor.length, 2);
    } finally { db.close(); }
    assert.deepEqual(candidate.tableCounts, {
      schema_migrations: 1, app_meta: 1, active_state_document: 1,
      archive_records: 3, archive_excerpts: 0, archive_sequence_hwm: 1, archive_cursor_hwm: 1,
      group_optouts: 0, archive_retention_runs: 1, purge_receipts: 0,
    });
    assert.equal(candidate.state.items[fx.unknownId]?.id, fx.unknownId);
    assert.ok(candidate.state.items[fx.seeded.receipt.itemId as string]);
    const idsOf = (summary: Record<string, unknown>, query: string) => (summary[query] as Array<{ id: string }>).map((hit) => hit.id);
    const queryDetails = GOLDEN_QUERIES.map((query) => ({ query, baselineIds: idsOf(baselineSummary, query), sqliteIds: idsOf(candidateSummary, query), equal: true }));
    console.log('CUTOVER_DRILL_PARITY ' + JSON.stringify({ queries: queryDetails.length, differences: 0, queryDetails, tableCounts: candidate.tableCounts, cursor: '1', latestKnownId: latestKnownByValidTime(candidate.state), unknownTimeId: fx.unknownId }));
  } finally { await cleanupFixture(fx, stagingDir); }
});

test('Task B cutover drill: staging DB post-purge has secure_delete, zero freelist/WAL residue and clean artifacts', async () => {
  const fx = await buildDrillFixture();
  const stagingDir = await mkdtemp(path.join(os.tmpdir(), 'mc-cutover-stage-purge-'));
  try {
    const scope = resolveManagedArtifactScope(fx.statePath, { JJ_STORAGE_ROOT: fx.root }, fx.layout);
    const report = await runSqliteStagingVerification({ statePath: fx.statePath, stagingDir, layout: fx.layout, nowUtc: NOW });
    const beforeState = structuredClone(fx.core.readState());
    const beforeBytes = await readFile(fx.statePath);
    const beforeArchive = await readFile(fx.archivePath, 'utf8');
    await mkdir(scope.backupDir, { recursive: true });
    await mkdir(scope.exportDir, { recursive: true });
    await mkdir(scope.evaluationDir, { recursive: true });
    const oldTargetBackup = path.join(scope.backupDir, 'old-target.jsonl');
    const oldTargetExport = path.join(scope.exportDir, 'old-target.md');
    const evalGolden = path.join(scope.evaluationDir, 'golden_cases.jsonl');
    const evalTrend = path.join(scope.evaluationDir, 'retrieval-eval.jsonl');
    const evalLatest = path.join(scope.evaluationDir, 'retrieval-eval-latest.json');
    wait: await writeFile(oldTargetBackup, serializeBackup(beforeState, NOW), 'utf8');
    await writeFile(oldTargetExport, `# export\n${fx.unknownId}\n${SENTINEL}\n`, 'utf8');
    await writeFile(evalGolden, JSON.stringify({ query: 'sailing compass', expectedItemIds: [fx.unknownId] }) + '\n', 'utf8');
    await writeFile(evalTrend, JSON.stringify({ selfEcho: { cases: 1 } }) + '\n', 'utf8');
    await writeFile(evalLatest, JSON.stringify({ cases: [{ expectedIds: [fx.unknownId] }] }), 'utf8');
    const request = await fx.core.requestForget(fx.unknownId);
    const confirmed = await fx.core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(confirmed.ok, true, confirmed.reasonSummary ?? 'confirm failed');
    assert.equal(confirmed.postPurgeBackup?.checksumVerified, true);
    assert.equal(existsSync(oldTargetBackup), false);
    assert.equal(existsSync(oldTargetExport), false);
    assert.equal(existsSync(evalGolden), false);
    assert.equal(existsSync(evalTrend), false);
    assert.equal(existsSync(evalLatest), false);
    const afterState = fx.core.readState();
    assert.equal(JSON.stringify(afterState).includes(SENTINEL), false);
    assert.equal(afterState.items[fx.unknownId], undefined);
    assert.equal(afterState.sources[fx.unknownSourceId], undefined);
    const postPurgeBackupText = readFileSync(confirmed.postPurgeBackup!.path, 'utf8');
    assert.equal(parseBackup(postPurgeBackupText).state.items[fx.unknownId], undefined);
    assert.equal(postPurgeBackupText.includes(SENTINEL), false);
    const db = new DatabaseSync(report.staging.databasePath);
    try {
      db.exec('PRAGMA foreign_keys = ON');
      db.exec('PRAGMA secure_delete = ON');
      assert.equal(Number(Object.values(db.prepare('PRAGMA secure_delete').get() as Record<string, unknown>)[0]), 1);
      db.exec('BEGIN IMMEDIATE');
      db.prepare('UPDATE active_state_document SET state_json = ? WHERE id = 1').run(JSON.stringify(afterState));
      const ids: string[] = [...(request.purgePlan?.purgeIds ?? [fx.unknownId])];
      const placeholders = ids.map(() => '?').join(',');
      db.prepare(`DELETE FROM archive_records WHERE id IN (${placeholders})`).run(...ids);
      db.exec('COMMIT');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      db.exec('VACUUM');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      assert.equal(Number(Object.values(db.prepare('PRAGMA freelist_count').get() as Record<string, unknown>)[0]), 0);
      const it = db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>;
      assert.equal(Object.values(it)[0], 'ok');
      assert.equal((db.prepare('PRAGMA foreign_key_check').all() as unknown[]).length, 0);
      assert.equal(Number(Object.values(db.prepare('SELECT count(*) AS n FROM archive_records WHERE id = ?').get(fx.unknownId) as Record<string, unknown>)[0]), 0);
      assert.equal(JSON.stringify(db.prepare('SELECT state_json FROM active_state_document').get()).includes(SENTINEL), false);
    } finally { db.close(); }
    const dbBytes = await readFile(report.staging.databasePath);
    assert.equal(dbBytes.includes(Buffer.from(SENTINEL)), false);
    const walPath = `${report.staging.databasePath}-wal`;
    if (existsSync(walPath)) assert.equal(statSync(walPath).size, 0);
    await rm(report.staging.backupPath);
    const postBackupPath = path.join(stagingDir, 'post-purge.sqlite3');
    const postDb = new DatabaseSync(report.staging.databasePath, { readOnly: true });
    try { postDb.prepare('VACUUM INTO ?').run(postBackupPath); } finally { postDb.close(); }
    const postBytes = await readFile(postBackupPath);
    assert.equal(postBytes.includes(Buffer.from(SENTINEL)), false);
    assert.equal(await readFile(fx.archivePath, 'utf8') === beforeArchive, false);
    assert.equal(beforeBytes.equals(await readFile(fx.statePath)), false);
    console.log('CUTOVER_PURGE_RESIDUALS ' + JSON.stringify({ secure_delete: 1, freelist_count: 0, wal_bytes: 0, old_backup_removed: true, old_export_removed: true, evaluation_files_removed: 3 }));
  } finally { await cleanupFixture(fx, stagingDir); }
});

test('Task B cutover drill: restore of older snapshot replays current tombstones before staging insert and never resurrects target', async () => {
  const fx = await buildDrillFixture();
  const stagingDir = await mkdtemp(path.join(os.tmpdir(), 'mc-cutover-stage-restore-'));
  try {
    const oldState = structuredClone(fx.core.readState());
    const oldArchive = await readFile(fx.archivePath, 'utf8');
    const request = await fx.core.requestForget(fx.unknownId);
    const confirmed = await fx.core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
    assert.equal(confirmed.ok, true);
    const current = fx.core.readState();
    const oldRoot = await mkdtemp(path.join(os.tmpdir(), 'mc-cutover-old-'));
    try {
      await mkdir(path.join(oldRoot, 'active'), { recursive: true });
      const oldStatePath = path.join(oldRoot, 'active', 'state.json');
      const oldArchivePath = path.join(oldRoot, 'active', 'conversation-archive.jsonl');
      await writeFile(oldStatePath, JSON.stringify(oldState), 'utf8');
      await writeFile(oldArchivePath, oldArchive, 'utf8');
      const oldLayout = resolveStorageLayout({ JJ_STORAGE_ROOT: oldRoot });
      const restoredReport = await runSqliteStagingVerification({
        statePath: oldStatePath, stagingDir, layout: oldLayout, nowUtc: NOW,
        currentGuards: { tombstones: current.tombstones, suppressions: current.suppressions, deletionRequests: current.deletionRequests },
      });
      assert.ok(restoredReport.guard.tombstones >= 1);
      assert.equal(restoredReport.guard.itemsBefore > restoredReport.guard.itemsAfter, true);
      const db = new DatabaseSync(restoredReport.staging.databasePath, { readOnly: true });
      try {
        const stateRow = db.prepare('SELECT state_json FROM active_state_document').get() as { state_json: string };
        assert.equal(stateRow.state_json.includes(SENTINEL), false);
        const restoredState = JSON.parse(stateRow.state_json) as CoreState;
        assert.equal(restoredState.items[fx.unknownId], undefined);
        assert.equal(restoredState.sources[fx.unknownSourceId], undefined);
      } finally { db.close(); }
      assert.equal((await readFile(restoredReport.staging.databasePath)).includes(Buffer.from(SENTINEL)), false);
      console.log('CUTOVER_RESTORE_GUARDS ' + JSON.stringify({ tombstones: restoredReport.guard.tombstones, suppressions: restoredReport.guard.suppressions, itemsBefore: restoredReport.guard.itemsBefore, itemsAfter: restoredReport.guard.itemsAfter }));
    } finally { await rm(oldRoot, { recursive: true, force: true }); }
  } finally { await cleanupFixture(fx, stagingDir); }
});

test('Task B cutover drill: rollback leaves original JSON state byte/state-identical and records timing', async () => {
  const fx = await buildDrillFixture();
  const stagingDir = await mkdtemp(path.join(os.tmpdir(), 'mc-cutover-stage-rollback-'));
  try {
    const stateBefore = await readFile(fx.statePath);
    const baselineState = structuredClone(fx.core.readState());
    const beforeSummary = searchSummary(fx.core);
    const cutoverStarted = performance.now();
    const report = await runSqliteStagingVerification({ statePath: fx.statePath, stagingDir, layout: fx.layout, nowUtc: NOW });
    const candidate = readCandidate(report.staging.databasePath);
    const cutoverMs = performance.now() - cutoverStarted;
    const candidateCore = new MemoryCore({ store: new InMemoryStore(candidate.state), nowUtc: () => NOW });
    assert.deepEqual(searchSummary(candidateCore), beforeSummary);
    const rollbackStarted = performance.now();
    const rolledBack = await openMemoryCore(fx.statePath, { layout: fx.layout, nowUtc: () => NOW, archive: new ConversationArchive(fx.archivePath, fx.layout) });
    const rollbackState = rolledBack.readState();
    const rollbackMs = performance.now() - rollbackStarted;
    assert.deepEqual(rollbackState, baselineState);
    assert.deepEqual(searchSummary(rolledBack), beforeSummary);
    assert.deepEqual(await readFile(fx.statePath), stateBefore);
    assert.equal(rolledBack.getArchiveCursor('dreaming-archive'), '1');
    assert.ok(cutoverMs >= 0 && rollbackMs >= 0);
    console.log('CUTOVER_ROLLBACK ' + JSON.stringify({ beforeSha256: sha256(stateBefore), afterSha256: sha256(await readFile(fx.statePath)), stateEqual: true, cutoverMs: Math.round(cutoverMs), rollbackMs: Math.round(rollbackMs) }));
  } finally { await cleanupFixture(fx, stagingDir); }
});
