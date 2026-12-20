import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEmptyCoreState, type CoreState } from '../../core/store/db.js';
import { removeDirectoryLink, symlinkDirectory } from '../helpers.js';
import { resolveStorageLayout } from '../../core/storage/layout-resolver.js';
import { GroupRetentionPlanError } from '../../core/store/sqlite-group-retention-plan.js';
import {
  SqliteMigrationDryRunError,
  assertSqliteDryRunSourcesUnchanged,
  loadSqliteDryRunSources,
  runSqliteMigrationDryRun,
} from '../../core/store/sqlite-migration-dry-run.js';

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

interface Fixture {
  readonly root: string;
  readonly statePath: string;
  readonly archivePath: string;
  readonly layout: ReturnType<typeof resolveStorageLayout>;
  readonly clueDigest?: string;
}

async function fixture(
  state: CoreState,
  archiveText: string,
  options: { readonly withClue?: boolean } = {},
): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-stage2-dryrun-'));
  await mkdir(path.join(root, 'active'), { recursive: true });
  const statePath = path.join(root, 'active', 'state.json');
  const archivePath = path.join(root, 'active', 'conversation-archive.jsonl');
  const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: root });
  let clueDigest: string | undefined;
  if (options.withClue === true) {
    const graph = { clues: {}, memoryClues: {}, links: [] };
    const graphText = JSON.stringify(graph);
    clueDigest = sha256Hex(graphText);
    await writeFile(statePath, JSON.stringify({ ...state, legacyClueGraphRef: clueDigest }), 'utf8');
    await writeFile(`${statePath}.clue-${clueDigest}.json`, graphText, 'utf8');
  } else {
    await writeFile(statePath, JSON.stringify(state), 'utf8');
  }
  await writeFile(archivePath, archiveText, 'utf8');
  return { root, statePath, archivePath, layout, ...(clueDigest !== undefined ? { clueDigest } : {}) };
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

function retentionState(): CoreState {
  const state = createEmptyCoreState('stage2-salt');
  state.archiveCursors = { 'dreaming-archive': '10', 'other-reader': '2' };
  state.conversationSessions = {
    [GROUP_ID]: {
      sessionId: GROUP_ID,
      updatedAtUtc: NOW,
      lastUserText: 'hello world',
      summary: { sessionId: GROUP_ID, content: 'group summary raw', updatedAtUtc: NOW, writtenBy: 'model' },
    },
    [OWNER_DM]: {
      sessionId: OWNER_DM,
      updatedAtUtc: NOW,
      summary: { sessionId: OWNER_DM, content: 'owner summary', updatedAtUtc: NOW, writtenBy: 'owner' },
    },
  };
  (state.items as Record<string, unknown>)['item-a'] = {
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

test('Task B Stage 2 dry-run: allowlisted state + clue + archive migrate in-memory, return content-free report and write no files', async () => {
  const fx = await fixture(retentionState(), archiveText(retentionArchive()), { withClue: true });
  try {
    const before = await snapshotTree(fx.root);
    const stateBytes = await readFile(fx.statePath);
    const archiveBytes = await readFile(fx.archivePath);
    const report = runSqliteMigrationDryRun({
      statePath: fx.statePath, layout: fx.layout, nowUtc: NOW,
      groupOptouts: [{ sessionId: GROUP_ID, participantId: 'bob' }],
    });
    assert.equal(report.mode, 'in-memory-dry-run');
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.source.stateSha256, sha256Hex(stateBytes));
    assert.equal(report.source.archiveSha256, sha256Hex(archiveBytes));
    assert.equal(report.source.clueGraphSha256, fx.clueDigest);
    assert.equal(report.source.stateBytes, stateBytes.byteLength);
    assert.equal(report.source.archiveBytes, archiveBytes.byteLength);
    assert.equal(report.source.checksumVerified, true);
    assert.deepEqual(report.archive, {
      maxSeq: 6, sequenceHighWater: 10,
      cursors: [{ name: 'dreaming-archive', highWater: 10 }, { name: 'other-reader', highWater: 2 }],
    });
    assert.deepEqual(report.groupRetention, {
      consideredArchiveRecords: 6, nonGroupArchiveRecords: 1, groupArchiveRecords: 5,
      activeGroupArchiveRecords: 1, expiredGroupArchiveRecords: 3, optedOutArchiveRecords: 1,
      excerptOnlyArchiveRecords: 2, expiredUnreferencedArchiveRecords: 1, retainedExcerpts: 3,
    });
    assert.deepEqual(report.groupConversationSessions, { groupSessionsSeen: 1, groupSummariesDropped: 1 });
    assert.deepEqual(report.counts, {
      items: 1, sources: 0, tombstones: 0, deletionRequests: 0, conversationSessions: 2,
      evidenceSpans: 4, archiveRecords: 6, groupArchiveRecords: 5, retainedArchiveRecords: 4,
      archivedExcerpts: 3, groupOptouts: 1,
    });
    assert.equal(report.validation.inMemory, true);
    assert.equal(report.validation.integrityCheck, 'ok');
    assert.equal(report.validation.foreignKeyViolations, 0);
    assert.equal(report.validation.activeStateRows, 1);
    assert.equal(report.validation.archiveRows, 4);
    assert.equal(report.validation.excerptRows, 3);
    assert.equal(report.validation.sequenceHighWater, 10);
    const reportJson = JSON.stringify(report);
    for (const sensitive of ['hello world', 'unreferenced secret', 'group summary raw', 'g1', 'g6', GROUP_ID]) {
      assert.equal(reportJson.includes(sensitive), false);
    }
    assert.deepEqual(await snapshotTree(fx.root), before);
    assert.equal(Object.keys(before).some((name) => name.includes('.sqlite')), false);
    assert.equal(existsSync(path.join(path.dirname(fx.statePath), 'memory.sqlite3')), false);
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('Task B Stage 2 dry-run: minimal state without clue or records produces a zero aggregate report', async () => {
  const state = createEmptyCoreState('empty-salt');
  const fx = await fixture(state, '');
  try {
    const before = await snapshotTree(fx.root);
    const report = runSqliteMigrationDryRun({ statePath: fx.statePath, layout: fx.layout, nowUtc: NOW });
    assert.equal(Object.hasOwn(report.source, 'clueGraphSha256'), false);
    assert.deepEqual(report.archive, { maxSeq: 0, sequenceHighWater: 0, cursors: [] });
    assert.deepEqual(report.groupConversationSessions, { groupSessionsSeen: 0, groupSummariesDropped: 0 });
    assert.equal(report.validation.activeStateRows, 1);
    assert.equal(report.validation.archiveRows, 0);
    assert.equal(report.validation.excerptRows, 0);
    assert.deepEqual(await snapshotTree(fx.root), before);
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('Task B Stage 2 dry-run: invalid evidence spans on an expired group record fail closed before migration', async () => {
  const state = createEmptyCoreState('stage2-salt');
  (state.items as Record<string, unknown>)['item-bad'] = {
    evidenceSpans: [{ sourceId: 'g1', startOffset: 0, endOffset: 99, quotedText: 'hello' }],
  };
  const fx = await fixture(state, archiveText([archiveRecord(1, 'g1', GROUP_ID, 'alice', '2026-12-12T00:00:00.000Z', 'hello world')]));
  try {
    const before = await snapshotTree(fx.root);
    assert.throws(
      () => runSqliteMigrationDryRun({ statePath: fx.statePath, layout: fx.layout, nowUtc: NOW }),
      (error: unknown) => error instanceof GroupRetentionPlanError && error.code === 'EXCERPT_OUT_OF_RANGE',
    );
    assert.deepEqual(await snapshotTree(fx.root), before);
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('Task B Stage 2 dry-run: missing/unreadable inputs and invalid cursors fail closed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-stage2-dryrun-'));
  try {
    await mkdir(path.join(root, 'active'));
    const statePath = path.join(root, 'active', 'state.json');
    const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: root });
    assert.throws(() => runSqliteMigrationDryRun({ statePath, layout, nowUtc: NOW }), (e: unknown) => e instanceof SqliteMigrationDryRunError && e.code === 'INPUT_MISSING');
    assert.throws(() => runSqliteMigrationDryRun({ statePath: path.join(root, 'active'), layout, nowUtc: NOW }), (e: unknown) => e instanceof SqliteMigrationDryRunError && e.code === 'INPUT_NOT_REGULAR_FILE');
    await writeFile(path.join(root, 'active', 'state.json'), '{', 'utf8');
    assert.throws(() => runSqliteMigrationDryRun({ statePath, layout, nowUtc: NOW }), (e: unknown) => e instanceof SqliteMigrationDryRunError && e.code === 'INVALID_STATE_JSON');
    const state = createEmptyCoreState('salt');
    await writeFile(statePath, JSON.stringify(state), 'utf8');
    assert.throws(() => runSqliteMigrationDryRun({ statePath, layout, nowUtc: NOW }), (e: unknown) => e instanceof SqliteMigrationDryRunError && e.code === 'INPUT_MISSING');
    state.archiveCursors = { 'dreaming-archive': 'abc' };
    await writeFile(statePath, JSON.stringify(state), 'utf8');
    await writeFile(path.join(root, 'active', 'conversation-archive.jsonl'), '', 'utf8');
    assert.throws(() => runSqliteMigrationDryRun({ statePath, layout, nowUtc: NOW }), (e: unknown) => e instanceof SqliteMigrationDryRunError && e.code === 'INVALID_ARCHIVE_CURSOR');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Task B Stage 2 dry-run: clue sidecar missing, checksum-bad or invalid JSON rejects; correct digest succeeds', async () => {
  const state = createEmptyCoreState('salt');
  const good = await fixture(state, '', { withClue: true });
  try {
    const sidecar = `${good.statePath}.clue-${good.clueDigest}.json`;
    const goodText = await readFile(sidecar);
    await writeFile(sidecar, 'not-json', 'utf8');
    assert.throws(() => runSqliteMigrationDryRun({ statePath: good.statePath, layout: good.layout, nowUtc: NOW }), /CLUE_GRAPH_CHECKSUM_MISMATCH/);
    await writeFile(sidecar, goodText);
    assert.ok(runSqliteMigrationDryRun({ statePath: good.statePath, layout: good.layout, nowUtc: NOW }).source.clueGraphSha256);
    await rm(sidecar);
    assert.throws(() => runSqliteMigrationDryRun({ statePath: good.statePath, layout: good.layout, nowUtc: NOW }), /CLUE_GRAPH_MISSING/);
    const invalidText = 'not-json';
    const invalidDigest = sha256Hex(invalidText);
    await writeFile(`${good.statePath}.clue-${invalidDigest}.json`, invalidText, 'utf8');
    await writeFile(good.statePath, JSON.stringify({ ...state, legacyClueGraphRef: invalidDigest }), 'utf8');
    assert.throws(() => runSqliteMigrationDryRun({ statePath: good.statePath, layout: good.layout, nowUtc: NOW }), /CLUE_GRAPH_INVALID_JSON/);
    await writeFile(good.statePath, JSON.stringify({ ...state, legacyClueGraphRef: 'not-a-digest' }), 'utf8');
    assert.throws(() => runSqliteMigrationDryRun({ statePath: good.statePath, layout: good.layout, nowUtc: NOW }), /INVALID_CLUE_GRAPH_REF/);
  } finally { await rm(good.root, { recursive: true, force: true }); }
});

test('Task B Stage 2 dry-run: a Junction alias to the input directory is rejected, and a path inside configured legacy archive is rejected', async () => {
  const fx = await fixture(createEmptyCoreState('salt'), archiveText([]));
  try {
    const alias = path.join(fx.root, 'state-alias');
    await symlinkDirectory(path.join(fx.root, 'active'), alias);
    try {
      assert.throws(() => runSqliteMigrationDryRun({ statePath: path.join(alias, 'state.json'), layout: fx.layout, nowUtc: NOW }), (e: unknown) => e instanceof SqliteMigrationDryRunError && e.code === 'INPUT_SYMLINK_OR_ALIAS');
    } finally { await removeDirectoryLink(alias); }
    const legacyDir = path.join(fx.root, 'legacy-archive');
    await mkdir(legacyDir);
    await writeFile(path.join(legacyDir, 'state.json'), JSON.stringify(createEmptyCoreState('salt')), 'utf8');
    await writeFile(path.join(legacyDir, 'conversation-archive.jsonl'), '', 'utf8');
    assert.throws(() => runSqliteMigrationDryRun({ statePath: path.join(legacyDir, 'state.json'), layout: fx.layout, nowUtc: NOW }), (e: unknown) => e instanceof SqliteMigrationDryRunError && e.code === 'INPUT_LEGACY_RESOLVED');
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('Task B Stage 2 dry-run: malformed archive sequence and checksum drift are rejected', async () => {
  const fx = await fixture(createEmptyCoreState('salt'), '{"seq":1}');
  try {
    assert.throws(() => runSqliteMigrationDryRun({ statePath: fx.statePath, layout: fx.layout, nowUtc: NOW }), (e: unknown) => e instanceof SqliteMigrationDryRunError && e.code === 'INVALID_ARCHIVE_RECORD');
    await writeFile(fx.archivePath, archiveText([retentionArchive()[0] as Record<string, unknown>, retentionArchive()[0] as Record<string, unknown>]), 'utf8');
    assert.throws(() => runSqliteMigrationDryRun({ statePath: fx.statePath, layout: fx.layout, nowUtc: NOW }), (e: unknown) => e instanceof SqliteMigrationDryRunError && e.code === 'INVALID_ARCHIVE_SEQUENCE');
    await writeFile(fx.archivePath, '', 'utf8');
    const sources = loadSqliteDryRunSources(fx.statePath, fx.layout);
    await writeFile(fx.archivePath, 'drift', 'utf8');
    assert.throws(() => assertSqliteDryRunSourcesUnchanged(sources), (e: unknown) => e instanceof SqliteMigrationDryRunError && e.code === 'SOURCE_CHANGED');
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});
