import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LegacyMessageHistoryReader, legacyMessageDigest, resolveStorageLayout } from '../../index.js';

async function fixture(n = 250): Promise<{ root: string; dbPath: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-legacy-message-'));
  const dir = path.join(root, 'legacy-archive', 'jingjing-memory');
  await mkdir(dir, { recursive: true });
  const dbPath = path.join(dir, 'ledger.db');
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL DEFAULT '', role TEXT NOT NULL, content TEXT NOT NULL, at TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0, prev_id TEXT NOT NULL DEFAULT '', digest TEXT NOT NULL); CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);");
  const put = db.prepare('INSERT INTO message(id,session_id,role,content,at,seq,prev_id,digest) VALUES(?,?,?,?,?,?,?,?)');
  let prevDigest = ''; let prevId = '';
  for (let i = 1; i <= n; i += 1) {
    const id = 't' + String(i).padStart(5, '0');
    const role = i % 2 === 0 ? 'assistant' : 'user';
    const at = '2026-12-01T10:00:' + String(i % 60).padStart(2, '0');
    const content = i === 1 ? '古老的宝藏 treasure marker' : i === n ? '最近 needle marker' : 'filler memory line ' + i;
    const digest = legacyMessageDigest(prevDigest, role, at, content);
    put.run(id, 's', role, content, at, i, prevId, digest);
    prevDigest = digest; prevId = id;
  }
  db.prepare('INSERT INTO meta(k,v) VALUES(?,?)').run('message_no', String(n));
  db.prepare('INSERT INTO meta(k,v) VALUES(?,?)').run('message_head', prevDigest);
  db.close();
  return { root, dbPath };
}

test('legacy message chain: verify ok with 250 messages, oldest keyword expands 200→2000, truncation is reported', async () => {
  const { root, dbPath } = await fixture();
  try {
    const reader = new LegacyMessageHistoryReader({ dbPath, layout: resolveStorageLayout({ JJ_STORAGE_ROOT: root }) });
    const verification = reader.verifyChain();
    assert.equal(verification.ok, true);
    assert.equal(verification.count, 250);
    assert.equal(verification.head.length, 32);
    const oldest = reader.search('treasure', 5);
    assert.equal(oldest.expanded, true);
    assert.equal(oldest.scanned, 250);
    assert.equal(oldest.truncated, false);
    assert.equal(oldest.records[0]?.legacySeq, 1);
    assert.equal(oldest.records[0]?.legacy, true);
    assert.equal(oldest.records[0]?.speaker, 'user');
    assert.equal(oldest.verification.ok, true);
    const recent = reader.search('needle', 5);
    assert.equal(recent.expanded, false);
    assert.equal(recent.scanned, 200);
    assert.equal(recent.truncated, true);
    assert.equal(recent.records[0]?.legacySeq, 250);
    assert.equal(reader.search('no-such-word', 5).records.length, 0);
    assert.equal(reader.search('', 2).records.length, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('legacy message chain: tampered content breaks digest verification at the changed row', async () => {
  const { root, dbPath } = await fixture(5);
  try {
    const reader = new LegacyMessageHistoryReader({ dbPath, layout: resolveStorageLayout({ JJ_STORAGE_ROOT: root }) });
    assert.equal(reader.verifyChain().ok, true);
    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE message SET content = ? WHERE seq = 2').run('tampered content');
    db.close();
    const bad = reader.verifyChain();
    assert.equal(bad.ok, false);
    assert.equal(bad.brokenAt, 't00002');
    assert.match(bad.reason, /digest chain is broken at t00002/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
