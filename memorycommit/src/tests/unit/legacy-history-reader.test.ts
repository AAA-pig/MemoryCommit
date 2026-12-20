import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LEGACY_HISTORY_NOTICE, LegacyHistoryReader } from '../../core/legacy-history/legacy-history-reader.js';
import { LEGACY_MEMORY_CORE_NOTICE, LegacyMemoryCoreHistoryReader } from '../../core/legacy-history/memory-core-history-reader.js';
import { BridgeDispatcher } from '../../bridge/bridge.js';
import { makeCore } from '../helpers.js';
import { resolveStorageLayout } from '../../core/storage/layout-resolver.js';

async function makeArchive(): Promise<{ root: string; dbPath: string; layout: ReturnType<typeof resolveStorageLayout> }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-legacy-reader-'));
  const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: root });
  const dir = path.join(root, 'legacy-archive', 'jingjing-memory');
  await mkdir(dir, { recursive: true });
  const dbPath = path.join(dir, 'ledger.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    create table memory (id text primary key, summary text, created_at text, start_time text);
    create table profile (id text primary key, fact text, updated_at text);
  `);
  db.prepare('insert into memory values (?,?,?,?)').run('m1', '用户喜欢苹果派', '2026-12-01T10:00:00', '2026-12-01T10:00:00');
  db.prepare('insert into memory values (?,?,?,?)').run('m2', 'unknown-time memory', null, null);
  db.prepare('insert into profile values (?,?,?)').run('p1', '用户怕冷', '2026-12-02T10:00:00');
  db.close();
  return { root, dbPath, layout };
}

test('legacy history reader: explicit recall returns archive-tagged records and leaves the database byte-identical', async () => {
  const { root, dbPath, layout } = await makeArchive();
  try {
    const before = createHash('sha256').update(await readFile(dbPath)).digest('hex');
    const reader = new LegacyHistoryReader({ layout });
    assert.equal(reader.isAvailable(), true);
    const found = reader.search('苹果', 5);
    assert.equal(found.available, true);
    assert.equal(found.readOnly, true);
    assert.equal(found.notice, LEGACY_HISTORY_NOTICE);
    assert.equal(found.total, 1);
    assert.equal(found.records[0]?.legacyId, 'm1');
    assert.equal(found.records[0]?.legacyTable, 'memory');
    assert.equal(found.records[0]?.archive, true);
    assert.equal(found.records[0]?.notice, LEGACY_HISTORY_NOTICE);
    assert.ok(found.records[0]?.createdAtUtc);
    assert.ok(found.records[0]?.timeQuality === 'exact' || found.records[0]?.timeQuality === 'approximate');
    const unknown = reader.search('unknown-time', 5);
    assert.equal(unknown.records[0]?.timeQuality, 'unknown');
    assert.equal(unknown.records[0]?.validTimeUtc, null);
    const prof = reader.search('怕冷', 5);
    assert.equal(prof.records[0]?.legacyId, 'profile:p1');
    assert.equal(prof.records[0]?.legacyTable, 'profile');
    assert.equal(reader.search('苹果', 0).records.length, 1);
    assert.equal(reader.search('', 5).total, 0);
    assert.equal(reader.search('nomatch', 5).total, 0);
    const after = createHash('sha256').update(await readFile(dbPath)).digest('hex');
    assert.equal(after, before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy history reader: missing or invalid archive is a soft, optional failure', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-legacy-reader-miss-'));
  try {
    const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: root });
    const reader = new LegacyHistoryReader({ layout });
    assert.equal(reader.isAvailable(), false);
    const res = reader.search('anything', 5);
    assert.equal(res.available, false);
    assert.equal(res.total, 0);
    assert.deepEqual(res.records, []);
    const dir = path.join(root, 'legacy-archive', 'jingjing-memory');
    await mkdir(dir, { recursive: true });
    const dbPath = path.join(dir, 'ledger.db');
    await writeFile(dbPath, 'not a sqlite database', 'utf8');
    const bad = new LegacyHistoryReader({ layout });
    assert.equal(bad.isAvailable(), true);
    const badRes = bad.search('anything', 5);
    assert.equal(badRes.available, true);
    assert.equal(badRes.total, 0);
    assert.ok(typeof badRes.error === 'string' && badRes.error.length > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function makeMemoryCoreDb(dir: string): Promise<string> {
  const dbPath = path.join(dir, 'memory_core.db');
  const db = new DatabaseSync(dbPath);
  db.exec('create table mc_item (id text primary key, type text, content text, created_at text);');
  db.prepare('insert into mc_item values (?,?,?,?)').run('it1', 'experience', '用户喜欢苹果派', '2026-12-18T10:00:00');
  db.prepare('insert into mc_item values (?,?,?,?)').run('it2', 'experience', 'Old APPLE note', '2026-12-19T10:00:00');
  db.prepare('insert into mc_item values (?,?,?,?)').run('it3', 'experience', '无匹配的历史内容', '2026-12-20T10:00:00');
  db.close();
  return dbPath;
}

test('legacy memory_core reader: searches archived mc_item read-only and labels archive provenance', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-memory-core-reader-'));
  try {
    const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: root });
    const dir = path.join(root, 'legacy-archive', 'jingjing-memory');
    await mkdir(dir, { recursive: true });
    const dbPath = await makeMemoryCoreDb(dir);
    const before = createHash('sha256').update(await readFile(dbPath)).digest('hex');
    const reader = new LegacyMemoryCoreHistoryReader({ layout });
    assert.equal(reader.isAvailable(), true);
    const found = reader.search('苹果', 5);
    assert.equal(found.available, true);
    assert.equal(found.readOnly, true);
    assert.equal(found.notice, LEGACY_MEMORY_CORE_NOTICE);
    assert.equal(found.total, 1);
    assert.equal(found.records[0]?.legacyId, 'memory-core:it1');
    assert.equal(found.records[0]?.legacyTable, 'memory_core');
    assert.equal(found.records[0]?.legacyKind, 'experience');
    assert.equal(found.records[0]?.archive, true);
    assert.equal(found.records[0]?.notice, LEGACY_MEMORY_CORE_NOTICE);
    const ascii = reader.search('apple', 5);
    assert.equal(ascii.total, 1);
    assert.equal(ascii.records[0]?.legacyId, 'memory-core:it2');
    assert.equal(reader.search('苹果', 0).records.length, 1);
    assert.equal(reader.search('', 5).total, 0);
    assert.equal(reader.search('nomatch', 5).total, 0);
    const after = createHash('sha256').update(await readFile(dbPath)).digest('hex');
    assert.equal(after, before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy memory_core reader: missing or invalid archive is a soft optional failure', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-memory-core-reader-miss-'));
  try {
    const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: root });
    const missing = new LegacyMemoryCoreHistoryReader({ layout });
    assert.equal(missing.isAvailable(), false);
    const res = missing.search('anything', 5);
    assert.equal(res.available, false);
    assert.equal(res.total, 0);
    assert.deepEqual(res.records, []);
    const dir = path.join(root, 'legacy-archive', 'jingjing-memory');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'memory_core.db'), 'not a sqlite database', 'utf8');
    const bad = new LegacyMemoryCoreHistoryReader({ layout });
    assert.equal(bad.isAvailable(), true);
    const badRes = bad.search('anything', 5);
    assert.equal(badRes.available, true);
    assert.equal(badRes.total, 0);
    assert.ok(typeof badRes.error === 'string' && badRes.error.length > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_search bridge: returns ledger and memory_core archive records together without changing either DB', async () => {
  const { root, dbPath: ledgerPath, layout } = await makeArchive();
  try {
    const dir = path.dirname(ledgerPath);
    const mcPath = await makeMemoryCoreDb(dir);
    const ledgerBefore = createHash('sha256').update(await readFile(ledgerPath)).digest('hex');
    const mcBefore = createHash('sha256').update(await readFile(mcPath)).digest('hex');
    const prevRoot = process.env.JJ_STORAGE_ROOT;
    const prevLegacy = process.env.JJ_LEGACY_JINGJING_DIR;
    process.env.JJ_STORAGE_ROOT = root;
    delete process.env.JJ_LEGACY_JINGJING_DIR;
    try {
      const dispatcher = new BridgeDispatcher(makeCore(), 'state.json');
      const response = await dispatcher.handle({ id: 1, op: 'legacy_search', args: { query: '苹果', limit: 5 } });
      assert.equal(response.ok, true);
      const result = response.result as {
        available: boolean; readOnly: boolean; total: number;
        records: Array<{ legacyId: string; legacyTable: string; content: string }>;
        memoryCore: { available: boolean; readOnly: boolean; total: number };
      };
      assert.equal(result.available, true);
      assert.equal(result.readOnly, true);
      assert.equal(result.total, 2);
      assert.deepEqual(result.records.map((r) => r.legacyTable), ['memory', 'memory_core']);
      assert.deepEqual(result.records.map((r) => r.legacyId), ['m1', 'memory-core:it1']);
      assert.equal(result.memoryCore.total, 1);
      assert.equal(result.memoryCore.readOnly, true);
    } finally {
      if (prevRoot === undefined) delete process.env.JJ_STORAGE_ROOT; else process.env.JJ_STORAGE_ROOT = prevRoot;
      if (prevLegacy === undefined) delete process.env.JJ_LEGACY_JINGJING_DIR; else process.env.JJ_LEGACY_JINGJING_DIR = prevLegacy;
    }
    assert.equal(createHash('sha256').update(await readFile(ledgerPath)).digest('hex'), ledgerBefore);
    assert.equal(createHash('sha256').update(await readFile(mcPath)).digest('hex'), mcBefore);
    void layout;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
