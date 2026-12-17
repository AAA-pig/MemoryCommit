import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readLegacyLedger } from '../../migrate/legacy-ledger.js';
import { prepareLegacyImport } from '../../migrate/importer.js';
import { resolveStorageLayout } from '../../core/storage/layout-resolver.js';
import { runLegacyLedgerMigration } from '../../migrate/legacy-ledger-runner.js';
import { makeCore } from '../helpers.js';

function tempLedger(): { root: string; dbPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-legacy-ledger-'));
  const dir = path.join(root, 'legacy-archive', 'jingjing-memory');
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'ledger.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    create table memory (id text primary key, level text, grade integer, importance real, summary text, tags text,
      scope_key text, start_time text, end_time text, created_seq integer, last_access_seq integer,
      access_count integer, created_at text, updated_at text);
    create table message (id text, session_id text, role text, content text, at text, seq integer primary key);
    create table memory_source_anchor (memory_id text, message_seq integer, digest text, at text);
    create table memory_status (id integer primary key, memory_id text, status text, reason text, evidence_ref text, at text);
    create table user_denial (id integer primary key, memory_id text, said text, message_seq integer, at text);
    create table core_rule (id text primary key, content text, priority integer, created_at text, kind text, source text, updated_at text);
    create table profile (id text primary key, user_id text, fact text, category text, weight real, updated_at text);
    create table profile_visibility (profile_id text, visibility text, updated_at text);
    create table commit_row (commit_id text, seq integer, tbl text, op text, row_key text, before_json text, after_json text);
    create table clue (id text primary key, content text);
    create table memory_clue (memory_id text, clue_id text, weight real, note text);
    create table memory_link (id integer primary key, from_id text, to_id text, concept text, strength real, created_at text);
  `);
  const insMem = db.prepare('insert into memory values (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  insMem.run('m1', 'topic', 1, 0.9, '用户喜欢苹果派', '苹果,食物', '', '2026-12-01T10:00:00', '2026-12-01T10:00:00', 10, 12, 3, '2026-12-01T10:00:00', '2026-12-02T10:00:00');
  insMem.run('m2', 'day', 0, 0.4, '自动沉淀：最近两条原文', '自动沉淀,type:auto_sink', '', '2026-12-02T10:00:00', '2026-12-02T10:00:00', 11, 11, 0, '2026-12-02T10:00:00', '2026-12-02T10:00:00');
  db.prepare('insert into message values (?,?,?,?,?,?)').run('t10', 'sess-1', 'user', '我很喜欢吃苹果派', '2026-12-01T10:00:00', 10);
  db.prepare('insert into memory_source_anchor values (?,?,?,?)').run('m1', 10, '', '2026-12-01T10:00:00');
  db.prepare('insert into memory_status values (?,?,?,?,?,?)').run(1, 'm9', 'disputed', '用户否认', '', '2026-12-05T10:00:00');
  db.prepare('insert into user_denial values (?,?,?,?,?)').run(1, 'm9', '那件事是错的', 20, '2026-12-05T10:00:00');
  db.prepare('insert into commit_row values (?,?,?,?,?,?,?)').run('C1', 1, 'memory', 'insert', 'id=m9', null, JSON.stringify({ summary: '被否认的旧内容' }));
  db.prepare('insert into core_rule values (?,?,?,?,?,?,?)').run('p1', '记忆必须真实', 850, '2026-11-01T10:00:00', 'self', 'self', '2026-11-01T10:00:00');
  db.prepare('insert into clue values (?,?)').run('c1', '苹果');
  db.prepare('insert into memory_clue values (?,?,?,?)').run('m1', 'c1', 1, '');
  db.prepare('insert into memory_link values (?,?,?,?,?,?)').run(1, 'm1', 'm2', '相关', 1, '2026-12-01T10:00:00');
  db.prepare('insert into profile values (?,?,?,?,?,?)').run('p1', 'master', '老大要求自建聊天只做私域', 'preference', 1, '2026-11-12T23:55:03');
  db.prepare('insert into profile_visibility values (?,?,?)').run('p1', 'private', '2026-11-12T23:55:03');
  db.close();
  return { root, dbPath };
}

test('legacy ledger extractor: anchors, metadata, denial, profile, persona map to LegacyImportRow', () => {
  const { root, dbPath } = tempLedger();
  const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: root });
  const ex = readLegacyLedger(dbPath, { tzAssumption: 'Asia/Shanghai', layout });
  assert.equal(ex.stats.memoryRows, 2);
  assert.equal(ex.stats.anchoredMemories, 1);
  assert.equal(ex.stats.autoSinkMemories, 1);
  assert.deepEqual(ex.stats.disputedIds, ['m9']);
  assert.equal(ex.warnings.length, 0);
  assert.equal(ex.personaSelf.length, 1);
  assert.equal(ex.personaSelf[0]?.priority, 850);

  const m1 = ex.records.find((r) => r.legacyId === 'm1');
  assert.equal(m1?.hasSourceAnchor, true);
  assert.equal(m1?.evidenceSpan?.quotedText, '我很喜欢吃苹果派');
  assert.equal(m1?.legacyTags?.includes('苹果'), true);
  assert.equal(m1?.createdSeq, 10);
  assert.equal(m1?.workingTier, 1);
  assert.equal(m1?.corePinned, true);
  assert.equal(m1?.importanceHint, 0.9);
  assert.equal(m1?.createdAtUtc, '2026-12-01T02:00:00.000Z');

  const m2 = ex.records.find((r) => r.legacyId === 'm2');
  assert.equal(m2?.autoSink, true);
  assert.equal(m2?.hasSourceAnchor, false);

  const denial = ex.records.find((r) => r.denial === true);
  assert.equal(denial?.content, '被否认的旧内容');
  assert.equal(denial?.legacyTable, 'user_denial');

  const prof = ex.records.find((r) => r.legacyId === 'profile:p1');
  assert.equal(prof?.candidateKind, 'profile');
  assert.equal(prof?.disclosure, 'D0');

  const plan = prepareLegacyImport(ex.records, {
    migrationRunId: 'fixture-run', tzAssumption: 'Asia/Shanghai',
    startedAtUtc: '2026-12-17T00:00:00.000Z', completedAtUtc: '2026-12-17T00:00:00.000Z',
    salt: '0123456789abcdef0123456789abcdef',
  });
  assert.equal(plan.report.unaccountedCount, 0);
  assert.equal(plan.tombstones.length, 1);
  assert.equal(plan.tombstones[0]?.originReason, 'legacy_denial');
  assert.equal(plan.items.length, 2); // one memory + one profile; autoSink is L-H summary view
  assert.equal(plan.items.every((i) => i.status === 'candidate'), true);
  assert.equal(plan.items.find((i) => i.content === '用户喜欢苹果派')?.workingTier, 1);
  assert.equal(plan.summaryViews.length, 1);
  assert.equal(plan.summaryViews[0]?.content.includes('自动沉淀'), true);
  assert.equal(plan.items.some((i) => i.autoSink === true), false);
  assert.equal(plan.sources.length, 1);
  assert.equal(plan.sources[0]?.provenance, 'legacy_import');
});


test('legacy ledger migration runner: applies once, imports persona, fixes eventSeq, is idempotent', async () => {
  const { root, dbPath } = tempLedger();
  const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: root });
  const core = makeCore();
  const opts = {
    migrationRunId: 'runner-fixture-run', tzAssumption: 'Asia/Shanghai', layout,
    startedAtUtc: '2026-12-17T00:00:00.000Z', completedAtUtc: '2026-12-17T00:00:00.000Z',
  };
  const first = await runLegacyLedgerMigration(core, dbPath, opts);
  assert.equal(first.applied, true);
  assert.equal(first.itemCount, 2);
  assert.equal(first.tombstoneCount, 1);
  assert.equal(first.personaAdded, 1);
  assert.deepEqual(first.warnings, []);
  const state = core.readState();
  assert.equal(state.eventSeq, 10);
  assert.equal(state.personaEntries.filter((e) => e.partition === 'self').length, 1);
  assert.equal(state.tombstones[0]?.originReason, 'legacy_denial');

  const again = await runLegacyLedgerMigration(core, dbPath, opts);
  assert.equal(again.applied, false);
  assert.equal(again.itemCount, 2);
  assert.equal(core.readState().personaEntries.filter((e) => e.partition === 'self').length, 1);
  assert.equal(Object.keys(core.readState().items).length, 2);
});
