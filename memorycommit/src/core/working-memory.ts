import type { MemoryItem } from './types/source-item.js';
import { timeDecay } from './search.js';

export type AccessLogKind = 'search' | 'manual' | 'associate' | 'recall' | 'activate' | 'fallback';

export interface AccessLogEntry {
  readonly itemId: string;
  readonly atUtc: string;
  readonly kind: AccessLogKind;
}

export const DEFAULT_WORKING_CAPACITY = 3;
export const REVIVE_HITS = 2;
export const REVIVE_WINDOW_DAYS = 3;
export const WORKING_ACCESS_HORIZON = 12;
export const WORKING_DEMOTE_LIMIT = 20;

const ACCESS_KINDS: ReadonlySet<string> = new Set(['search', 'manual', 'associate', 'recall']);

/** Automatic activation/fallback are observations, not remembered hits for revives. */
export function isHitAccessKind(kind: AccessLogKind): boolean {
  return ACCESS_KINDS.has(kind);
}

/** Daily access-log prune: recent 180 days plus at least latest 200 per memory. */
export function pruneAccessLogEntries(
  entries: readonly AccessLogEntry[],
  nowUtc: string,
  keepDays = 180,
  keepPerMemory = 200,
): AccessLogEntry[] {
  const nowMs = Date.parse(nowUtc);
  if (Number.isNaN(nowMs)) return [...entries];
  const cutoff = nowMs - Math.max(1, keepDays) * 86_400_000;
  const byItem = new Map<string, number[]>();
  entries.forEach((entry, index) => {
    const list = byItem.get(entry.itemId) ?? [];
    list.push(index); byItem.set(entry.itemId, list);
  });
  const keep = new Set<number>();
  for (const indices of byItem.values()) {
    for (const index of indices) {
      const at = Date.parse(entries[index]!.atUtc);
      if (!Number.isNaN(at) && at >= cutoff) keep.add(index);
    }
    indices.sort((a, b) => {
      const left = Date.parse(entries[a]!.atUtc); const right = Date.parse(entries[b]!.atUtc);
      return (Number.isNaN(right) ? -Infinity : right) - (Number.isNaN(left) ? -Infinity : left);
    }).slice(0, Math.max(1, keepPerMemory)).forEach((index) => keep.add(index));
  }
  return entries.filter((_, index) => keep.has(index));
}

export function recentHitsFor(
  accessLog: readonly AccessLogEntry[],
  itemId: string,
  nowUtc: string,
  windowDays: number = REVIVE_WINDOW_DAYS,
): number {
  const nowMs = Date.parse(nowUtc);
  if (Number.isNaN(nowMs)) return 0;
  const since = nowMs - Math.max(0, windowDays) * 86_400_000;
  let count = 0;
  for (const entry of accessLog) {
    if (entry.itemId !== itemId) continue;
    if (!ACCESS_KINDS.has(entry.kind)) continue;
    const at = Date.parse(entry.atUtc);
    if (!Number.isNaN(at) && at >= since) count += 1;
  }
  return count;
}

/** Port of the old "how clear is this memory right now" activation formula. */
export function workingActivation(
  item: MemoryItem,
  eventSeq: number,
  recentHits: number,
  nowUtc: string,
): number {
  const createdSeq = item.createdSeq ?? 0;
  const lastAccess = item.lastAccessSeq ?? createdSeq;
  const anchor = Math.max(createdSeq, lastAccess);
  const gap = Math.max(0, eventSeq - anchor);
  const fresh = Math.exp(-gap / WORKING_ACCESS_HORIZON);
  const importance = Math.max(0, Math.min(1, item.importanceHint ?? 0.5));
  const base = timeDecay(item.createdAtUtc, nowUtc, item.accessCount ?? 0);
  const recall = 1 + 0.2 * Math.log2(1 + Math.max(0, recentHits));
  return (0.4 + importance) * base * (0.25 + 0.75 * fresh) * recall;
}

export interface WorkingSetEntry {
  readonly itemId: string;
  readonly activation: number;
  readonly recentHits: number;
  readonly workingTier: 0 | 1;
  readonly content: string;
}

export interface WorkingSetPlan {
  readonly capacity: number;
  readonly occupied: number;
  readonly keep: WorkingSetEntry[];
  readonly overflow: number;
  readonly demote: string[];
  readonly promote: string[];
}

function searchableWorkingItem(item: MemoryItem): boolean {
  if (item.autoSink === true) return false;
  return item.status === 'active' || item.status === 'candidate' || item.status === 'contested';
}

/**
 * Working-memory rebalance plan: tier-1 seats plus recently re-hit tier-0
 * candidates compete for capacity slots by activation. Pure calculation.
 */
export function planWorkingSet(input: {
  readonly items: readonly MemoryItem[];
  readonly accessLog: readonly AccessLogEntry[];
  readonly eventSeq: number;
  readonly capacity: number;
  readonly nowUtc: string;
}): WorkingSetPlan {
  const cap = Math.max(0, Math.trunc(input.capacity));
  const entries: WorkingSetEntry[] = [];
  for (const item of input.items) {
    if (!searchableWorkingItem(item)) continue;
    const recentHits = recentHitsFor(input.accessLog, item.id, input.nowUtc);
    entries.push({
      itemId: item.id,
      activation: workingActivation(item, input.eventSeq, recentHits, input.nowUtc),
      recentHits,
      workingTier: item.workingTier === 1 ? 1 : 0,
      content: item.content,
    });
  }

  const seated = entries.filter((entry) => entry.workingTier === 1 || entry.recentHits >= REVIVE_HITS);
  seated.sort((a, b) => b.activation - a.activation);
  const occupied = seated.filter((entry) => entry.workingTier === 1).length;
  if (cap <= 0) {
    return { capacity: cap, occupied, keep: seated, overflow: 0, demote: [], promote: [] };
  }
  const keep = seated.slice(0, cap);
  const overflow = seated.slice(cap);
  const keepIds = new Set(keep.map((entry) => entry.itemId));
  const demote = overflow
    .filter((entry) => entry.workingTier === 1 && !keepIds.has(entry.itemId))
    .slice(0, Math.max(1, WORKING_DEMOTE_LIMIT))
    .map((entry) => entry.itemId);
  const promote = keep
    .filter((entry) => entry.workingTier === 0)
    .map((entry) => entry.itemId);
  return { capacity: cap, occupied, keep, overflow: overflow.length, demote, promote };
}
