import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LEGACY_HISTORY_NOTICE, LegacyHistoryReader } from '../../core/legacy-history/legacy-history-reader.js';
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
