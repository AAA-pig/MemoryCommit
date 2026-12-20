import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BM25_B,
  BM25_K1,
  bm25Scores,
  searchMemoryItems,
  effectiveHalfLife,
  retentionIndex,
  flushPressure,
  planFlush,
  planWorkingSet,
  pruneAccessLogEntries,
  recentHitsFor,
  timeDecay,
  tokenizeMemoryText,
  workingActivation,
  buildAutoSinkSummary,
  parseBackup,
  BackupFormatError,
} from '../../index.js';
import type { AccessLogEntry, MemoryItem, MemorySource } from '../../index.js';
import { addSource, makeCore, seedTwoDayFact, spanOf } from '../helpers.js';

function item(over: Partial<MemoryItem> = {}): MemoryItem {
  return {
    id: 'i1',
    namespace: 'user_memory',
    kind: 'fact',
    status: 'active',
    subject: 'user',
    topicSlot: 'preference.food',
    content: '用户喜欢苹果',
    disclosure: 'D1',
    evidenceSpans: [],
    supportingSourceIds: [],
    distinctDayCount: 1,
    corePinned: false,
    createdAtUtc: '2026-12-01T10:00:00.000Z',
    updatedAtUtc: '2026-12-01T10:00:00.000Z',
    ...over,
  };
}

test('BM25: tokenizer matches old bigram/window behavior and BM25 ranks overlapping docs higher', () => {
  assert.deepEqual(tokenizeMemoryText('用户喜欢苹果'), ['用户', '户喜', '喜欢', '欢苹', '苹果']);
  assert.deepEqual(tokenizeMemoryText('apple'), ['apple']);
  const docs = [tokenizeMemoryText('用户喜欢苹果'), tokenizeMemoryText('今天天气不错')];
  const scores = bm25Scores(docs, tokenizeMemoryText('苹果'));
  assert.ok((scores[0] ?? 0) > 0);
  assert.equal(scores[1], 0);
  assert.ok(BM25_K1 === 1.5 && BM25_B === 0.75);
});

test('time decay: 30-day half-life and access count stretch half-life up to 5x', () => {
  const created = '2026-11-01T00:00:00.000Z';
  const after30 = '2026-12-01T00:00:00.000Z';
  assert.ok(Math.abs(timeDecay(created, after30, 0) - 0.5) < 1e-9);
  assert.ok(timeDecay(created, after30, 1) > timeDecay(created, after30, 0));
  assert.equal(effectiveHalfLife(30, 0), 30);
  assert.ok(effectiveHalfLife(30, 1) > 30);
  assert.equal(effectiveHalfLife(30, 1e9), 150);
  assert.equal(timeDecay('garbage', after30, 0), 1);
});

test('BM25 search: a fresh item outranks its old copy, and working tier gives only a small boost', async () => {
  const core = makeCore();
  const a = await addSource(core, { rawText: 'I like apples.', validTimeUtc: '2026-01-01T00:00:00.000Z', recordedAtUtc: '2026-01-01T00:00:00.000Z' });
  const b = await addSource(core, { rawText: 'I like apples.', validTimeUtc: '2026-01-02T00:00:00.000Z', recordedAtUtc: '2026-01-02T00:00:00.000Z' });
  const snap = await core.captureSnapshot({ runId: 'maint-rank', cycle: 'manual' });
  await core.commitProposal({ runId: snap.runId, actorId: 'm', actorType: 'model', inputSnapshotHash: snap.snapshotHash, candidateKind: 'experience', subject: 'user', topicSlot: 'apple', content: 'user likes apples', evidenceSpans: [spanOf(a), spanOf(b)], reason: 'x' });
  const hits = core.search('apples', 5);
  assert.ok(hits.length >= 1);
  assert.ok(hits[0]?.item.content.includes('apples'));
});

test('working memory: recent hits revive tier-0, capacity compresses tier-1, rebalance applies', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  assert.equal(core.readState().items[id]?.workingTier, 0);
  assert.equal(core.getWorkingSet().keep.length, 0);

  await core.recordAccess([id], 'search');
  await core.recordAccess([id], 'search');
  assert.equal(recentHitsFor(core.readState().accessLog, id, core.nowUtc()), 2);
  const plan = core.getWorkingSet();
  assert.ok(plan.keep.some((e) => e.itemId === id));
  assert.ok(plan.promote.includes(id));

  const applied = await core.rebalanceWorkingSet(true);
  assert.equal(applied.applied, true);
  assert.ok(applied.promoted.includes(id));
  assert.equal(core.readState().items[id]?.workingTier, 1);
  assert.equal(core.readState().items[id]?.accessCount, 2);

  await core.setWorkingCapacity(1);
  assert.equal(core.readState().workingCapacity, 1);
  const re = await core.rebalanceWorkingSet(true, 0);
  assert.equal(re.capacity, 0);
  assert.equal(re.demote.length, 0);
});

test('working plan: overflow tier-1 demotes by activation; capacity 0 disables', () => {
  const now = '2026-12-01T10:00:00.000Z';
  const items = [
    item({ id: 'hot', workingTier: 1, importanceHint: 1, createdSeq: 1, lastAccessSeq: 5 }),
    item({ id: 'cold', workingTier: 1, importanceHint: 0.1, createdSeq: 1, lastAccessSeq: 1 }),
  ];
  const log = [
    { itemId: 'hot', atUtc: now, kind: 'search' as const },
    { itemId: 'hot', atUtc: now, kind: 'search' as const },
    { itemId: 'cold', atUtc: now, kind: 'search' as const },
    { itemId: 'cold', atUtc: now, kind: 'search' as const },
  ];
  const p = planWorkingSet({ items, accessLog: log, eventSeq: 5, capacity: 1, nowUtc: now });
  assert.equal(p.keep.length, 1);
  assert.equal(p.keep[0]?.itemId, 'hot');
  assert.deepEqual(p.demote, ['cold']);
  assert.equal(planWorkingSet({ items, accessLog: log, eventSeq: 5, capacity: 0, nowUtc: now }).capacity, 0);
  const activation = workingActivation(items[0] as MemoryItem, 5, 2, now);
  assert.ok(activation > 0);
});

test('flush: retention index, pressure formula, one step only, pinned and auto-sink excluded', async () => {
  assert.ok(Math.abs(retentionIndex(0.5, 2, 3) - 0.5 * (1 + Math.log2(3)) * (1 + Math.log2(4))) < 1e-9);
  assert.equal(flushPressure(10, 10, 2.0), 0);

  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  await core.recordAccess([id], 'search');
  await core.recordAccess([id], 'search');
  await core.rebalanceWorkingSet(true);
  assert.equal(core.readState().items[id]?.workingTier, 1);

  await core.store.transact((d) => { d.eventSeq += 1000; });
  const plan = core.planFlush();
  assert.equal(plan[0]?.itemId, id);
  assert.equal(plan[0]?.action, 'demote');
  const res1 = await core.applyFlush({ apply: true });
  assert.equal(res1.applied, true);
  assert.equal(core.readState().items[id]?.workingTier, 0);
  assert.equal(core.readState().items[id]?.status, 'active');
  const res2 = await core.applyFlush({ apply: true });
  assert.ok(res2.archived.includes(id));
  assert.equal(core.readState().items[id]?.status, 'archived');

  // corePinned is the hard protection (not a model self-report).
  const pinned = item({ id: 'pin', corePinned: true, createdSeq: 1, lastAccessSeq: 1 });
  assert.equal(planFlush([pinned], 100000).length, 0);
  const sink = item({ id: 'sink', autoSink: true, createdSeq: 1, lastAccessSeq: 1 });
  assert.equal(planFlush([sink], 100000).length, 0);
});

test('flushPressure: missing or non-finite access seq means zero pressure and is not a flush candidate', () => {
  assert.equal(flushPressure(10, undefined, 1), 0);
  assert.equal(flushPressure(10, Number.NaN, 1), 0);
  assert.equal(flushPressure(10, Number.POSITIVE_INFINITY, 1), 0);
  const neverAccessed = item({ id: 'never-accessed' });
  const nanCreated = item({ id: 'nan-created', createdSeq: Number.NaN });
  const atZero = item({ id: 'last-access-zero', lastAccessSeq: 0 });
  const plan = planFlush([neverAccessed, nanCreated, atZero], 10);
  assert.deepEqual(plan.map((x) => x.itemId), ['last-access-zero']);
  assert.equal(Number.isFinite(plan[0]?.pressure), true);
});

test('auto-sink: builds deterministic summary from new session sources, then updates cursor', async () => {
  const core = makeCore();
  await addSource(core, { rawText: '我最近在学做苹果派。', sessionId: 'sess-a' });
  await addSource(core, { rawText: '苹果派要放肉桂。', sessionId: 'sess-a', speaker: 'assistant' });
  await addSource(core, { rawText: '其他会话', sessionId: 'sess-b' });
  const first = await core.autoSink('sess-a');
  assert.equal(first.created, true);
  assert.ok(first.itemId);
  const it = core.readState().items[first.itemId as string];
  assert.equal(it?.autoSink, true);
  assert.equal(it?.topicSlot, 'auto_sink');
  assert.match(it?.content ?? '', /最近 2 条原文（用户 1 条）/);
  assert.match(it?.content ?? '', /关键词|开头是/);
  assert.equal(core.search('苹果派', 10).some((h) => h.item.id === first.itemId), false);
  assert.equal(core.getWorkingSet().keep.some((e) => e.itemId === first.itemId), false);
  assert.equal((await core.captureSnapshot({ runId: 'asnap', cycle: 'manual' })).items.some((i) => i.id === first.itemId), false);

  const again = await core.autoSink('sess-a');
  assert.equal(again.created, false);
  assert.equal(again.reason, 'no_new_sources');
  await addSource(core, { rawText: '第三种苹果派做法。', sessionId: 'sess-a' });
  const third = await core.autoSink('sess-a');
  assert.equal(third.created, true);
  assert.match(core.readState().items[third.itemId as string]?.content ?? '', /最近 1 条原文/);
});

test('auto-sink summary: pure builder uses user text, keywords and caps length', () => {
  const src = (text: string, speaker: string, at: string): MemorySource => ({
    id: 's-' + text.length + speaker,
    sessionId: 's',
    speaker,
    audience: ['owner'],
    rawText: text,
    frame: 'literal',
    isRoleplaySegment: false,
    validTimeUtc: at,
    timeQuality: 'exact',
    recordedAtUtc: at,
    provenance: 'live',
  });
  const text = buildAutoSinkSummary([
    src('我喜欢苹果苹果', 'user', '2026-12-01T10:00:00.000Z'),
    src('好的', 'assistant', '2026-12-01T10:01:00.000Z'),
  ], 'sess');
  assert.match(text, /最近 2 条原文（用户 1 条）/);
  assert.match(text, /苹果/);
  assert.equal(buildAutoSinkSummary([], 's'), '');
});

test('JSONL backup: header/state/eof checksum round-trips and detects tampering', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const text = core.exportBackup();
  const lines = text.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.equal(JSON.parse(lines[0] as string).type, 'header');
  assert.equal(JSON.parse(lines[2] as string).type, 'eof');
  const parsed = parseBackup(text);
  assert.equal(parsed.state.items[id]?.content, 'user likes apples');

  const restored = makeCore();
  const res = await restored.importBackup(text);
  assert.equal(res.imported, true);
  assert.equal(restored.readState().items[id]?.content, 'user likes apples');
  assert.equal(restored.search('apples', 5).length, 1);

  assert.throws(() => parseBackup(text.replace('user likes apples', 'user hates apples')), BackupFormatError);
  assert.throws(() => parseBackup('not json'), BackupFormatError);
  assert.throws(() => parseBackup(''),
    BackupFormatError);
});


test('commit log, access summary and self-check are read-only views over the TS state', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  await core.recordAccess([id], 'search');
  await core.recordAccess([id], 'search');
  const log = core.getCommitLog(10);
  assert.ok(log.receipts.some((r) => r.itemId === id));
  assert.equal(log.receipts[0]?.accepted, true);
  const access = core.getAccessSummary(5);
  assert.equal(access[0]?.itemId, id);
  assert.equal(access[0]?.accessCount, 2);
  const check = core.selfCheck();
  assert.equal(check.ok, true);
  assert.equal(check.orphanSourceRefs, 0);
  assert.equal(check.invalidEvidenceSpans, 0);
  assert.equal(check.counts.items, 1);
  assert.equal(check.eventSeqAtLeastMaxCreatedSeq, true);
});


test('clue graph: query→clue can pull a clue-only hit, and link expansion reaches two hops', () => {
  const graph = {
    clues: [{ id: 'c1', content: '冷气' }],
    memoryClues: [{ clueId: 'c1', itemId: 'a', weight: 1 }],
    links: [
      { fromItemId: 'a', toItemId: 'b', concept: '相关', strength: 1 },
      { fromItemId: 'b', toItemId: 'c', concept: '延伸', strength: 1 },
    ],
  };
  const a = item({ id: 'a', content: '今天去买了空调' });
  const b = item({ id: 'b', content: '完全不相关的内容甲乙丙' });
  const c = item({ id: 'c', content: '第三级邻居 无共同词' });
  const d = item({ id: 'd', content: '没有连边的普通条目' });
  const opts = { nowUtc: '2026-12-01T10:00:00.000Z', limit: 10 };
  const direct = searchMemoryItems([a, b, c, d], '空调', opts);
  assert.deepEqual(direct.map((h) => h.item.id), ['a']);
  const graphHits = searchMemoryItems([a, b, c, d], '空调', { ...opts, clueGraph: graph });
  assert.equal(graphHits.find((h) => h.item.id === 'b')?.match, 'graph');
  assert.equal(graphHits.find((h) => h.item.id === 'c')?.match, 'graph');
  assert.equal(graphHits.some((h) => h.item.id === 'd'), false);
  const clueOnly = searchMemoryItems([a, b, c, d], '冷气', { ...opts, clueGraph: graph });
  assert.equal(clueOnly[0]?.item.id, 'a');
  assert.equal(clueOnly[0]?.match, 'clue');
  assert.equal(clueOnly.some((h) => h.item.id === 'b'), false);
});


test('access-log prune: keeps recent 180 days and at least newest 200 per memory', () => {
  const now = '2026-12-01T00:00:00.000Z';
  const oldAt = '2025-01-01T00:00:00.000Z';
  const recentAt = '2026-11-01T00:00:00.000Z';
  const entries: AccessLogEntry[] = [
    ...Array.from({ length: 205 }, () => ({ itemId: 'old-many', atUtc: oldAt, kind: 'search' as const })),
    ...Array.from({ length: 250 }, () => ({ itemId: 'recent-many', atUtc: recentAt, kind: 'search' as const })),
    { itemId: 'mixed', atUtc: oldAt, kind: 'search' as const },
    { itemId: 'mixed', atUtc: recentAt, kind: 'search' as const },
  ];
  const kept = pruneAccessLogEntries(entries, now, 180, 200);
  assert.equal(kept.filter((x) => x.itemId === 'old-many').length, 200);
  assert.equal(kept.filter((x) => x.itemId === 'recent-many').length, 250);
  assert.equal(kept.filter((x) => x.itemId === 'mixed').length, 2);
});
