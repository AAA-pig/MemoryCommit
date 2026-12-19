import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConversationArchive } from '../../core/archive/conversation-archive.js';
import { computeSaltedContentHash } from '../../core/ledger/fingerprint.js';
import type { MemorySource } from '../../core/types/source-item.js';
import { ConversationRuntime } from '../../application/conversation/conversation-runtime.js';
import { FIXED_NOW, forgetAfterVerifiedPurge, makePurgeVerifiedCore } from '../helpers.js';

function src(id: string, text: string, speaker = 'owner'): MemorySource {
  return {
    id, sessionId: 's', speaker, audience: ['owner'], rawText: text, frame: 'literal',
    isRoleplaySegment: false, validTimeUtc: FIXED_NOW, timeQuality: 'exact', recordedAtUtc: FIXED_NOW,
    provenance: 'live',
  };
}

test('conversation archive: append is idempotent, collision-safe and cursor reads are bounded', () => {
  const archive = new ConversationArchive();
  assert.equal(archive.count(), 0);
  assert.deepEqual(archive.readAfter(undefined, 10), { records: [], nextCursor: '0', hasMore: false });
  const first = archive.append(src('s1', 'first message'));
  assert.equal(first.appended, true);
  assert.equal(first.record.seq, 1);
  assert.equal(first.record.role, 'user');
  assert.equal(archive.append(src('s1', 'first message')).appended, false);
  assert.throws(() => archive.append(src('s1', 'different message')), /different text/);
  assert.throws(() => archive.append(src('empty', '')), /non-empty/);
  const second = archive.append(src('s2', 'assistant reply', 'assistant'), 'm2');
  assert.equal(second.record.role, 'assistant');
  assert.equal(second.record.messageId, 'm2');
  assert.equal(archive.count(), 2);
  assert.equal(archive.get('s1')?.rawText, 'first message');
  assert.equal(archive.list().length, 2);
  assert.deepEqual(archive.list(1).map((r) => r.id), ['s2']);
  const page = archive.readAfter(undefined, 1);
  assert.deepEqual(page.records.map((r) => r.id), ['s1']);
  assert.equal(page.nextCursor, '1');
  assert.equal(page.hasMore, true);
  const next = archive.readAfter(page.nextCursor, 10);
  assert.deepEqual(next.records.map((r) => r.id), ['s2']);
  assert.equal(next.hasMore, false);
  assert.throws(() => archive.readAfter('nope', 10), /Invalid conversation archive cursor/);
});

test('conversation archive: purge by id or salted content hash is the only rewrite path', () => {
  const archive = new ConversationArchive();
  archive.append(src('a', 'alpha'));
  archive.append(src('b', 'beta'));
  archive.append(src('c', 'gamma'));
  assert.equal(archive.purgeByIds(['a'], [], 'salt'), 1);
  assert.equal(archive.count(), 2);
  assert.equal(archive.get('a'), undefined);
  const hash = computeSaltedContentHash('gamma', 'salt');
  assert.equal(archive.purgeByIds([], [hash], 'salt'), 1);
  assert.deepEqual(archive.list().map((r) => r.id), ['b']);
  assert.equal(archive.purgeByIds(['missing'], [], 'salt'), 0);
  const appended = archive.append(src('d', 'delta'));
  assert.equal(appended.record.seq, 4);
});

test('conversation archive: file-backed archive reloads persistent records and cursor reads survive reopen', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mc-archive-'));
  const file = path.join(dir, 'conversation-archive.jsonl');
  try {
    const archive = new ConversationArchive(file);
    archive.append(src('f1', 'first file message'));
    archive.append(src('f2', 'second file message'));
    const lines = (await readFile(file, 'utf8')).trim().split(/\r?\n/);
    assert.equal(lines.length, 2);
    const reloaded = new ConversationArchive(file);
    assert.equal(reloaded.count(), 2);
    assert.equal(reloaded.readAfter('1', 10).records[0]?.id, 'f2');
    reloaded.append(src('f3', 'third file message'));
    assert.equal(reloaded.count(), 3);
    assert.equal(reloaded.purgeByIds(['f2'], [], 'salt'), 1);
    const after = new ConversationArchive(file);
    assert.deepEqual(after.list().map((r) => r.id), ['f1', 'f3']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('conversation archive: corrupt JSON and duplicate ids fail loudly on load', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mc-archive-bad-'));
  const file = path.join(dir, 'conversation-archive.jsonl');
  try {
    await writeFile(file, '{not json}\n', 'utf8');
    assert.throws(() => new ConversationArchive(file), /invalid JSON/);
    await writeFile(file, JSON.stringify({ seq: 1, id: 'a' }) + '\n' + JSON.stringify({ seq: 2, id: 'a' }) + '\n', 'utf8');
    assert.throws(() => new ConversationArchive(file), /duplicate id/);
    await writeFile(file, JSON.stringify({ seq: 0, id: 'a' }) + '\n', 'utf8');
    assert.throws(() => new ConversationArchive(file), /invalid record/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('conversation archive: Core cursor state persists and purge cascades through archived sources', async () => {
  const archive = new ConversationArchive();
  const core = makePurgeVerifiedCore({ archive });
  const runtime = new ConversationRuntime(core, archive);
  const text = 'I like apples.';
  const source = {
    id: 'archive-cursor-src', sessionId: 's', speaker: 'owner', audience: ['owner'], rawText: text,
    frame: 'literal' as const, isRoleplaySegment: false, validTimeUtc: FIXED_NOW, timeQuality: 'exact' as const,
    recordedAtUtc: FIXED_NOW, provenance: 'live' as const,
  };
  const ctx = { sessionId: 's', channelType: 'owner_dm' as const, presentParticipants: ['owner'], allowedAudience: ['owner'], leakCheckerHealthy: false, modelTrust: 'trusted_local' as const };
  await runtime.prepareRequest({ sessionId: 's', text, source, egressContext: ctx, messageId: 'm1' });
  assert.equal(core.getArchiveCursor('dreaming'), undefined);
  await core.setArchiveCursor('dreaming', '0');
  const read = archive.readAfter(core.getArchiveCursor('dreaming'), 10);
  assert.deepEqual(read.records.map((r) => r.id), ['archive-cursor-src']);
  await core.setArchiveCursor('dreaming', read.nextCursor);
  assert.equal(core.getArchiveCursor('dreaming'), '1');
  await assert.rejects(() => core.setArchiveCursor('x', 'not-a-number'), /cursor/);
  const proposed = await runtime.proposeFromUserMessage({
    sessionId: 's', text, messageId: 'm1', quote: 'like apples', content: 'user likes apples',
    candidateKind: 'fact', topicSlot: 'food',
  });
  assert.equal(proposed.ok, true);
  if (!proposed.ok) return;
  assert.equal(proposed.receipt.accepted, true);
  assert.equal(core.readState().sources['archive-cursor-src']?.rawText, text);
  await forgetAfterVerifiedPurge(core, proposed.receipt.itemId as string);
  assert.equal(archive.get('archive-cursor-src'), undefined);
  assert.equal(core.readState().sources['archive-cursor-src'], undefined);
});
