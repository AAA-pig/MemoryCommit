import type { MemoryItem } from './types/source-item.js';

export const FLUSH_K = 6.0;

export interface FlushCandidate {
  readonly itemId: string;
  readonly action: 'demote' | 'archive';
  readonly workingTier: 0 | 1;
  readonly flushAmount: number;
  readonly retention: number;
  readonly pressure: number;
  readonly contentPreview: string;
}

export function retentionIndex(importance: number, clueCount: number, accessCount: number): number {
  const imp = Math.max(0.01, Math.min(1, Number.isFinite(importance) ? importance : 0));
  const clueTerm = 1 + Math.log2(1 + Math.max(0, clueCount));
  const accessTerm = 1 + Math.log2(1 + Math.max(0, accessCount));
  return imp * clueTerm * accessTerm;
}

export function flushPressure(eventSeq: number, lastAccessSeq: number | undefined, retention: number): number {
  const last = typeof lastAccessSeq === 'number' && Number.isFinite(lastAccessSeq)
    ? Math.trunc(lastAccessSeq)
    : Math.trunc(eventSeq);
  const delta = Math.max(0, Math.trunc(eventSeq) - last);
  if (delta === 0) return 0;
  return delta / Math.max(1e-6, retention * FLUSH_K);
}

/**
 * Port of the old information-flush plan: pressure = unused event distance ÷
 * (retention × FLUSH_K). Only corePinned items are protected; importanceHint
 * is a ranking hint, never a hard retention rule. One step per run: tier-1 →
 * tier-0; tier-0 → archived. Auto-sink indexes never enter flush.
 */
export function planFlush(items: readonly MemoryItem[], eventSeq: number): FlushCandidate[] {
  const out: FlushCandidate[] = [];
  for (const item of items) {
    if (item.autoSink === true) continue;
    if (item.corePinned) continue;
    if (!(item.status === 'active' || item.status === 'candidate' || item.status === 'contested')) continue;
    const lastAccessSeq = item.lastAccessSeq ?? item.createdSeq;
    const importance = item.importanceHint ?? 0.5;
    const clueCount = item.supportingSourceIds.length;
    const accessCount = item.accessCount ?? 0;
    const retention = retentionIndex(importance, clueCount, accessCount);
    const rawPressure = flushPressure(eventSeq, lastAccessSeq, retention);
    if (rawPressure < 1) continue;
    const workingTier: 0 | 1 = item.workingTier === 1 ? 1 : 0;
    out.push({
      itemId: item.id,
      action: workingTier === 1 ? 'demote' : 'archive',
      workingTier,
      flushAmount: Math.max(0, eventSeq - (lastAccessSeq ?? eventSeq)),
      retention: Math.round(retention * 1000) / 1000,
      pressure: Math.round(rawPressure * 1000) / 1000,
      contentPreview: item.content.slice(0, 60),
    });
  }
  out.sort((a, b) => b.pressure - a.pressure || a.itemId.localeCompare(b.itemId));
  return out;
}
