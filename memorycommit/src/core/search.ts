import type { SuppressionRecord } from './types/ledger-egress.js';
import type { MemoryItem } from './types/source-item.js';
import { normalizeForFingerprint } from './ledger/fingerprint.js';
import { isItemSuppressedByRules } from './ledger/tombstone.js';
import { isValidityInForce } from './dual-time.js';
import {
  buildClueAdjacency,
  computeClueHits,
  type ClueHitInfo,
  type LegacyClueGraph,
} from './clue-graph.js';

export interface MemorySearchHit {
  readonly item: MemoryItem;
  readonly score: number;
  readonly match?: 'direct' | 'direct+clue' | 'clue' | 'graph' | 'activate' | 'fallback';
  readonly clue?: string;
}

export interface SearchMemoryOptions {
  readonly nowUtc: string;
  readonly limit?: number;
  readonly suppressions?: readonly SuppressionRecord[];
  readonly salt?: string;
  readonly clueGraph?: LegacyClueGraph;
  /** Tuned retrieval knobs; omitted values retain the frozen v1 defaults. */
  readonly minScoreThreshold?: number;
  readonly halfLifeDays?: number;
  readonly halfLifeAccessBoost?: number;
  readonly maxHalfLifeFactor?: number;
}

export const HALF_LIFE_DAYS = 30;
export const HALF_LIFE_ACCESS_BOOST = 0.5;
export const MAX_HALF_LIFE_FACTOR = 5;
export const BM25_K1 = 1.5;
export const BM25_B = 0.75;

export const SEARCH_STOPWORDS: ReadonlySet<string> = new Set([
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '和', '就', '也',
  '都', '又', '还', '这', '那', '有', '没', '不', '很', '吗', '呢', '吧',
  '啊', '呀', '哦', '嗯', '把', '被', '给', '让', '对', '从', '到', '会',
]);

/**
 * Legacy-compatible tokenizer: ASCII words / numeric runs + Chinese bigram
 * sliding windows (single-character runs are kept only when not a stopword).
 */
export function tokenizeMemoryText(text: string): string[] {
  const lower = (text ?? '').toLowerCase();
  const tokens: string[] = [];
  for (const m of lower.matchAll(/[a-z][a-z0-9_-]+/g)) tokens.push(m[0]);
  for (const m of lower.matchAll(/\d{2,}/g)) tokens.push(m[0]);
  for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0];
    if (run.length === 1) {
      if (!SEARCH_STOPWORDS.has(run)) tokens.push(run);
      continue;
    }
    for (let i = 0; i + 1 < run.length; i += 1) {
      const gram = run.slice(i, i + 2);
      if (SEARCH_STOPWORDS.has(gram[0] as string) && SEARCH_STOPWORDS.has(gram[1] as string)) continue;
      tokens.push(gram);
    }
  }
  return tokens;
}

/** Classic BM25 (Lucene-style IDF). k1=1.5, b=0.75. */
export function bm25Scores(
  docs: readonly (readonly string[])[],
  query: readonly string[],
  k1: number = BM25_K1,
  b: number = BM25_B,
): number[] {
  const n = docs.length;
  if (n === 0 || query.length === 0) return new Array<number>(n).fill(0);
  const avgdl = docs.reduce((sum, d) => sum + d.length, 0) / Math.max(1, n) || 1;
  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const term of new Set(doc)) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const qTerms = new Set(query);
  const scores = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i += 1) {
    const doc = docs[i] as readonly string[];
    if (doc.length === 0) continue;
    const tf = new Map<string, number>();
    for (const term of doc) tf.set(term, (tf.get(term) ?? 0) + 1);
    let score = 0;
    for (const term of qTerms) {
      const f = tf.get(term) ?? 0;
      if (f === 0) continue;
      const d = df.get(term) ?? 0;
      const idf = Math.log(1 + (n - d + 0.5) / (d + 0.5));
      const denom = f + k1 * (1 - b + (b * doc.length) / avgdl);
      score += (idf * (f * (k1 + 1))) / denom;
    }
    scores[i] = score;
  }
  return scores;
}

export function effectiveHalfLife(
  baseHalfLife: number = HALF_LIFE_DAYS,
  accessCount = 0,
  accessBoost: number = HALF_LIFE_ACCESS_BOOST,
  maxFactor: number = MAX_HALF_LIFE_FACTOR,
): number {
  const base = Math.max(1e-6, Number.isFinite(baseHalfLife) ? baseHalfLife : HALF_LIFE_DAYS);
  const n = Math.max(0, Math.trunc(Number.isFinite(accessCount) ? accessCount : 0));
  const boost = Number.isFinite(accessBoost) ? Math.max(0, accessBoost) : HALF_LIFE_ACCESS_BOOST;
  const cap = Number.isFinite(maxFactor) ? Math.max(1, maxFactor) : MAX_HALF_LIFE_FACTOR;
  const factor = 1 + Math.log2(1 + n) * boost;
  return Math.min(base * factor, base * cap);
}

/** 30-day half-life; access count stretches the half-life logarithmically (capped 5x). */
export function timeDecay(
  createdAtUtc: string,
  nowUtc: string,
  accessCount = 0,
  tuning: { readonly halfLifeDays?: number; readonly halfLifeAccessBoost?: number; readonly maxHalfLifeFactor?: number } = {},
): number {
  const created = Date.parse(createdAtUtc);
  const now = Date.parse(nowUtc);
  if (Number.isNaN(created) || Number.isNaN(now)) return 1;
  const ageDays = Math.max(0, (now - created) / 86_400_000);
  const halfLife = effectiveHalfLife(
    tuning.halfLifeDays ?? HALF_LIFE_DAYS,
    accessCount,
    tuning.halfLifeAccessBoost ?? HALF_LIFE_ACCESS_BOOST,
    tuning.maxHalfLifeFactor ?? MAX_HALF_LIFE_FACTOR,
  );
  return Math.pow(0.5, ageDays / Math.max(1e-6, halfLife));
}

const SEARCHABLE_STATUSES: ReadonlySet<string> = new Set(['active', 'candidate', 'contested']);

function eligibleSearchItems(items: readonly MemoryItem[], options: SearchMemoryOptions): MemoryItem[] {
  return items.filter((item) => {
    if (item.migrationRunId !== undefined) return false;
    if (!SEARCHABLE_STATUSES.has(item.status)) return false;
    if (item.autoSink === true) return false;
    if (!isValidityInForce(item, options.nowUtc)) return false;
    if (item.expiresAtUtc !== undefined && item.expiresAtUtc <= options.nowUtc) return false;
    if (options.suppressions !== undefined && options.salt !== undefined && isItemSuppressedByRules(item, options.suppressions, options.salt)) return false;
    return true;
  });
}

/**
 * BM25 + 30-day time decay, ranking-hint only. Working-memory tier gets a
 * small ranking boost; importanceHint is a hint (0.02 weight), never a gate.
 * Deterministic substring fallback covers single-character CJK queries.
 */
export function searchMemoryItems(
  items: readonly MemoryItem[],
  query: string,
  options: SearchMemoryOptions,
): MemorySearchHit[] {
  const qTokens = tokenizeMemoryText(query);
  if (qTokens.length === 0 && !normalizeForFingerprint(query)) return [];
  const eligible = eligibleSearchItems(items, options);
  if (eligible.length === 0) return [];

  const eligibleById = new Map(eligible.map((item) => [item.id, item]));
  const eligibleIds = new Set(eligibleById.keys());
  const docs = eligible.map((item) =>
    tokenizeMemoryText([item.content, ...(item.legacyTags ?? [])].join(' ')),
  );
  const rawScores = bm25Scores(docs, qTokens);
  const qNorm = normalizeForFingerprint(query);
  const clueHits: Map<string, ClueHitInfo> =
    options.clueGraph !== undefined && qTokens.length > 0
      ? computeClueHits(options.clueGraph, qTokens, eligibleIds, eligible.length, tokenizeMemoryText)
      : new Map();
  const byId = new Map<string, MemorySearchHit & { bm25: number; decay: number }>();

  for (let i = 0; i < eligible.length; i += 1) {
    const item = eligible[i] as MemoryItem;
    let s = rawScores[i] ?? 0;
    if (s === 0 && qNorm && normalizeForFingerprint(item.content).includes(qNorm)) {
      // Single-character CJK / punctuation-normalized substring fallback.
      s = 0.15;
    }
    const clueHit = clueHits.get(item.id);
    if (s <= 0 && clueHit === undefined) continue;
    const decay = timeDecay(item.createdAtUtc, options.nowUtc, item.accessCount ?? 0, options);
    const workingBoost = item.workingTier === 1 ? 1 : 0;
    const importance = Math.max(0, Math.min(1, item.importanceHint ?? 0.5));
    let score = s * decay + decay * 0.05 * (1 + workingBoost) + importance * 0.02;
    let match: MemorySearchHit['match'] = s > 0 ? 'direct' : undefined;
    let clue: string | undefined;
    if (clueHit !== undefined) {
      if (s > 0) {
        score += s * decay * 0.6 * clueHit.boost;
        match = 'direct+clue';
      } else {
        score = Math.max(score, 0.35 * clueHit.boost * decay);
        match = 'clue';
      }
      clue = clueHit.clue;
    }
    if (item.status === 'contested') score *= 0.3;
    if (score <= 0) continue;
    byId.set(item.id, { item, score, bm25: s, decay, ...(match !== undefined ? { match } : {}), ...(clue !== undefined ? { clue } : {}) });
  }

  // Old memory_link expansion: at most two hops. One hop has factor 0.35,
  // the second hop is halved; direct BM25 hits are never overwritten.
  if (options.clueGraph !== undefined && qTokens.length > 0 && byId.size > 0) {
    const adjacency = buildClueAdjacency(options.clueGraph);
    let frontier = [...byId.values()]
      .filter((h) => h.bm25 > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, options.limit ?? 10));
    for (let depth = 1; depth <= 2; depth += 1) {
      const next = new Map<string, MemorySearchHit & { bm25: number; decay: number }>();
      for (const seed of frontier) {
        for (const link of adjacency.get(seed.item.id) ?? []) {
          const neighbor = eligibleById.get(link.to);
          if (neighbor === undefined) continue;
          const decay = timeDecay(neighbor.createdAtUtc, options.nowUtc, neighbor.accessCount ?? 0, options);
          const candidateScore = seed.score * 0.35 * link.strength * decay * (depth === 1 ? 1 : 0.5)
            * (neighbor.status === 'contested' ? 0.3 : 1);
          if (!Number.isFinite(candidateScore) || candidateScore <= 0) continue;
          const current = byId.get(neighbor.id);
          if (current !== undefined && current.bm25 > 0) continue;
          if (current !== undefined && current.score >= candidateScore) continue;
          const entry: MemorySearchHit & { bm25: number; decay: number } = {
            item: neighbor, score: candidateScore, bm25: 0, decay, match: 'graph', clue: link.concept,
          };
          byId.set(neighbor.id, entry);
          next.set(neighbor.id, entry);
        }
      }
      frontier = [...next.values()].sort((a, b) => b.score - a.score).slice(0, 20);
      if (frontier.length === 0) break;
    }
  }

  const threshold = options.minScoreThreshold ?? 0;
  const hits = [...byId.values()]
    .map(({ item, score, match, clue }): MemorySearchHit => ({
      item, score, ...(match !== undefined ? { match } : {}), ...(clue !== undefined ? { clue } : {}),
    }));
  return (threshold > 0 ? hits.filter((hit) => hit.score >= threshold) : hits)
    .sort((a, b) => b.score - a.score || b.item.updatedAtUtc.localeCompare(a.item.updatedAtUtc))
    .slice(0, options.limit ?? 10);
}

/** Old `_fresh_candidates` score: fresh × important × consolidated. No lexical query. */
const ZERO_TIER_ACTIVATION_WEIGHT = 0.45;

export function activationMemoryItems(
  items: readonly MemoryItem[],
  options: SearchMemoryOptions,
): MemorySearchHit[] {
  const eligible = eligibleSearchItems(items, options);
  const scored: MemorySearchHit[] = [];
  for (const item of eligible) {
    const decay = timeDecay(item.createdAtUtc, options.nowUtc, item.accessCount ?? 0, options);
    const importance = Math.max(0, Math.min(1, item.importanceHint ?? 0.5));
    const tier = item.workingTier === 1 ? 1 : 0;
    let score = decay * (0.4 + importance) * (1 + 0.2 * tier);
    if (tier === 0) score *= ZERO_TIER_ACTIVATION_WEIGHT;
    if (score > 0) scored.push({ item, score, match: 'activate' });
  }
  return scored
    .sort((a, b) => b.score - a.score || b.item.updatedAtUtc.localeCompare(a.item.updatedAtUtc))
    .slice(0, Math.max(1, options.limit ?? 10));
}
