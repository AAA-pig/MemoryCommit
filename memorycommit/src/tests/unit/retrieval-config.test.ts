import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BM25_B, BM25_K1, effectiveHalfLife, searchMemoryItems, timeDecay } from '../../core/search.js';
import {
  DEFAULT_RETRIEVAL_CONFIG_PATH,
  RETRIEVAL_CONFIG_SCHEMA,
  RETRIEVAL_CONFIG_VERSION,
  RETRIEVAL_INJECTION_DEFAULTS,
  RetrievalConfigError,
  parseRetrievalConfig,
  resolveRetrievalConfig,
  validateRetrievalConfig,
} from '../../core/retrieval-config.js';
import type { MemoryItem } from '../../core/types/source-item.js';
import type { EgressPipelineResult } from '../../core/gate-egress/egress-pipeline.js';
import { makeCore, seedTwoDayFact } from '../helpers.js';

const NOW = '2026-12-05T12:00:00.000Z';

function item(id: string, content: string): MemoryItem {
  return {
    id, namespace: 'user_memory', kind: 'fact', status: 'active', subject: 'user', topicSlot: 't:' + id,
    content, disclosure: 'D1', evidenceSpans: [], supportingSourceIds: [], distinctDayCount: 2,
    corePinned: false, createdAtUtc: '2026-12-01T10:00:00.000Z', updatedAtUtc: '2026-12-01T10:00:00.000Z',
  };
}

function egress(items: MemoryItem[]): EgressPipelineResult {
  return { allowedItems: items, maxAllowedDisclosure: 'D3', memoryInjectionActive: true, blockedCount: 0, rewrittenCount: 0, candidateAllowed: true };
}

test('retrieval config v1: frozen file equals defaults, keeps BM25 untouched, and min_score_threshold defaults to 0', () => {
  const fileConfig = JSON.parse(readFileSync(DEFAULT_RETRIEVAL_CONFIG_PATH, 'utf8')) as unknown;
  assert.deepEqual(fileConfig, RETRIEVAL_INJECTION_DEFAULTS);
  assert.equal(RETRIEVAL_INJECTION_DEFAULTS.schema, RETRIEVAL_CONFIG_SCHEMA);
  assert.equal(RETRIEVAL_INJECTION_DEFAULTS.version, RETRIEVAL_CONFIG_VERSION);
  assert.equal(RETRIEVAL_INJECTION_DEFAULTS.status, 'frozen');
  assert.equal(RETRIEVAL_INJECTION_DEFAULTS.retrieval.min_score_threshold, 0);
  assert.equal(RETRIEVAL_INJECTION_DEFAULTS.retrieval.half_life_days, 30);
  assert.equal(RETRIEVAL_INJECTION_DEFAULTS.injection.slots, 4);
  assert.equal(RETRIEVAL_INJECTION_DEFAULTS.injection.max_chars, 420);
  assert.equal(RETRIEVAL_INJECTION_DEFAULTS.injection.max_item_chars, 80);
  assert.equal(RETRIEVAL_INJECTION_DEFAULTS.injection.cooldown_minutes, 25);
  assert.equal(BM25_K1, 1.5);
  assert.equal(BM25_B, 0.75);
  assert.equal(Object.hasOwn(RETRIEVAL_INJECTION_DEFAULTS.retrieval, 'bm25_k1'), false);
  assert.equal(Object.hasOwn(RETRIEVAL_INJECTION_DEFAULTS.retrieval, 'bm25_b'), false);
  assert.deepEqual(resolveRetrievalConfig({ env: {} }), RETRIEVAL_INJECTION_DEFAULTS);
});

test('retrieval config v1: file/env/code override precedence and invalid config fail closed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mc-retrieval-config-'));
  try {
    const custom = {
      ...RETRIEVAL_INJECTION_DEFAULTS,
      retrieval: { ...RETRIEVAL_INJECTION_DEFAULTS.retrieval, min_score_threshold: 0.125 },
      injection: { ...RETRIEVAL_INJECTION_DEFAULTS.injection, slots: 5 },
    };
    const fileConfig = path.join(dir, 'retrieval.json');
    await writeFile(fileConfig, JSON.stringify(custom), 'utf8');
    const fromFile = resolveRetrievalConfig({ env: { JJ_MEMORY_RETRIEVAL_CONFIG: fileConfig } });
    assert.equal(fromFile.retrieval.min_score_threshold, 0.125);
    assert.equal(fromFile.injection.slots, 5);
    const fromEnv = resolveRetrievalConfig({
      env: { JJ_MEMORY_RETRIEVAL_CONFIG: fileConfig, JJ_MEMORY_MIN_SCORE_THRESHOLD: '0.25', JJ_MEMORY_INJECT_SLOTS: '2', JJ_MEMORY_INJECT_COOLDOWN_MINUTES: '7.5' },
    });
    assert.equal(fromEnv.retrieval.min_score_threshold, 0.25);
    assert.equal(fromEnv.injection.slots, 2);
    assert.equal(fromEnv.injection.cooldown_minutes, 7.5);
    assert.equal(fromEnv.injection.max_chars, 420);
    const fromCode = resolveRetrievalConfig({ env: {}, overrides: { retrieval: { min_score_threshold: 0.5 }, injection: { max_item_chars: 60 } } });
    assert.equal(fromCode.retrieval.min_score_threshold, 0.5);
    assert.equal(fromCode.injection.max_item_chars, 60);
    assert.equal(fromCode.injection.slots, 4);
    assert.throws(() => resolveRetrievalConfig({ env: { JJ_MEMORY_MIN_SCORE_THRESHOLD: 'not-number' } }), RetrievalConfigError);
    assert.throws(() => resolveRetrievalConfig({ env: { JJ_MEMORY_RETRIEVAL_CONFIG: path.join(dir, 'missing.json') } }), RetrievalConfigError);
    assert.throws(() => parseRetrievalConfig(JSON.stringify({ ...RETRIEVAL_INJECTION_DEFAULTS, version: 2 })), /version/i);
    assert.throws(() => parseRetrievalConfig(JSON.stringify({ ...RETRIEVAL_INJECTION_DEFAULTS, schema: 'wrong' })), /schema/i);
    assert.throws(() => validateRetrievalConfig({ ...RETRIEVAL_INJECTION_DEFAULTS, status: 'tunable' }), /status/i);
    assert.throws(() => validateRetrievalConfig({ ...RETRIEVAL_INJECTION_DEFAULTS, retrieval: { ...RETRIEVAL_INJECTION_DEFAULTS.retrieval, min_score_threshold: -1 } }), /min_score_threshold/);
    assert.throws(() => validateRetrievalConfig({ ...RETRIEVAL_INJECTION_DEFAULTS, injection: { ...RETRIEVAL_INJECTION_DEFAULTS.injection, slots: 0 } }), /slots/);
    assert.throws(() => validateRetrievalConfig({ ...RETRIEVAL_INJECTION_DEFAULTS, extra: 1 }), /unknown|missing/i);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('retrieval config v1: minScoreThreshold defaults to old behavior and filters only when configured above 0', () => {
  const one = item('i1', 'apples are my favorite fruit');
  const baseline = searchMemoryItems([one], 'apples', { nowUtc: NOW });
  const zero = searchMemoryItems([one], 'apples', { nowUtc: NOW, minScoreThreshold: 0 });
  assert.deepEqual(zero, baseline);
  assert.ok((baseline[0]?.score ?? 0) > 0);
  assert.deepEqual(searchMemoryItems([one], 'apples', { nowUtc: NOW, minScoreThreshold: baseline[0]!.score + 0.000001 }), []);
  assert.equal(searchMemoryItems([one], 'apples', { nowUtc: NOW, minScoreThreshold: baseline[0]!.score }).length, 1);
  assert.equal(timeDecay('2026-11-05T12:00:00.000Z', NOW, 0), 0.5);
  assert.equal(effectiveHalfLife(30, 0), 30);
  assert.ok(timeDecay('2026-11-05T12:00:00.000Z', NOW, 0, { halfLifeDays: 30 }) === 0.5);
});

test('retrieval config v1: MemoryCore.search and applyInjectionBudget use supplied versioned config while defaults stay unchanged', async () => {
  const defaultCore = makeCore({ nowUtc: () => NOW });
  await seedTwoDayFact(defaultCore);
  assert.ok(defaultCore.search('apples', 5).length > 0);
  const blockedConfig = validateRetrievalConfig({ ...RETRIEVAL_INJECTION_DEFAULTS, retrieval: { ...RETRIEVAL_INJECTION_DEFAULTS.retrieval, min_score_threshold: 999999 } });
  const blockedCore = makeCore({ nowUtc: () => NOW, retrievalConfig: blockedConfig });
  await seedTwoDayFact(blockedCore);
  assert.equal(blockedCore.search('apples', 5).length, 0);
  const budgetConfig = validateRetrievalConfig({ ...RETRIEVAL_INJECTION_DEFAULTS, injection: { ...RETRIEVAL_INJECTION_DEFAULTS.injection, slots: 1, cooldown_minutes: 0 } });
  const budgetCore = makeCore({ nowUtc: () => NOW, retrievalConfig: budgetConfig });
  const out = await budgetCore.applyInjectionBudget(egress([item('a', 'memory a'), item('b', 'memory b')]), {}, false);
  assert.equal(out.selectedIds.length, 1);
  assert.equal(out.stats.slots, 1);
  assert.equal(out.stats.selected, 1);
  const defaultBudget = await defaultCore.applyInjectionBudget(egress([item('c', 'memory c'), item('d', 'memory d')]), {}, false);
  assert.equal(defaultBudget.stats.slots, 4);
  assert.equal(defaultBudget.stats.selected, 2);
});
