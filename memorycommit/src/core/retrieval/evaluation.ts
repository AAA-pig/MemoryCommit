import { createHash } from 'node:crypto';
import type { MemoryItem } from '../types/source-item.js';
import { isValidityExpired } from '../dual-time.js';

export interface SelfEvalCase {
  readonly caseId: string;
  readonly kind: 'self';
  readonly query: string;
  readonly expectedIds: readonly string[];
}

const SEARCHABLE_STATUSES: ReadonlySet<string> = new Set(['active', 'candidate', 'contested']);

/** Deterministic self-recall sample used only as a regression signal, never as quality evidence. */
export function selectSelfEvalCases(
  items: readonly MemoryItem[],
  options: { readonly sample: number; readonly nowUtc: string },
): SelfEvalCase[] {
  const candidates = items.filter((item) => {
    if (!SEARCHABLE_STATUSES.has(item.status)) return false;
    if (item.autoSink === true || item.migrationRunId !== undefined) return false;
    if (isValidityExpired(item, options.nowUtc)) return false;
    if (item.expiresAtUtc !== undefined && item.expiresAtUtc <= options.nowUtc) return false;
    return item.content.trim().length > 0;
  });
  candidates.sort((a, b) => selfSortKey(a.id).localeCompare(selfSortKey(b.id)));
  const n = Number.isFinite(options.sample) ? Math.max(0, Math.trunc(options.sample)) : 0;
  return candidates.slice(0, n).map((item) => ({
    caseId: `self:${item.id}`,
    kind: 'self',
    query: item.content.slice(0, 300),
    expectedIds: [item.id],
  }));
}

function selfSortKey(id: string): string {
  return createHash('sha256').update(`retrieval-eval-v1:${id}`, 'utf8').digest('hex');
}
