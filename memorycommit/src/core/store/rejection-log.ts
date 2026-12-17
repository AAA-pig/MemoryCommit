import type { ReasonCode } from '../types/constitution.js';
import type { LeakBlockLogEntry } from '../types/ledger-egress.js';
import type { RejectionLogEntry } from '../types/proposal-receipt.js';
import type { CoreState } from './db.js';

export interface RejectionLogQuery {
  readonly reasonCode?: ReasonCode;
  readonly runId?: string;
  readonly actorType?: string;
  readonly subject?: string;
  readonly topicSlot?: string;
}

export interface LeakBlockLogQuery {
  readonly action?: LeakBlockLogEntry['action'];
  readonly passageKey?: string;
}

/** Append-only inspection helpers over the durable rejection log. */
export function listRejectionLog(
  state: CoreState,
  query: RejectionLogQuery = {},
): readonly RejectionLogEntry[] {
  return state.rejections.filter((entry) => {
    if (query.reasonCode !== undefined && entry.reasonCode !== query.reasonCode) return false;
    if (query.runId !== undefined && entry.runId !== query.runId) return false;
    if (query.actorType !== undefined && entry.actorType !== query.actorType) return false;
    if (query.subject !== undefined && entry.subject !== query.subject) return false;
    if (query.topicSlot !== undefined && entry.topicSlot !== query.topicSlot) return false;
    return true;
  });
}

export function getRejectionLogEntry(state: CoreState, logId: string): RejectionLogEntry | undefined {
  return state.rejections.find((entry) => entry.logId === logId);
}

export function rejectionCountsByReason(state: CoreState): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of state.rejections) counts[entry.reasonCode] = (counts[entry.reasonCode] ?? 0) + 1;
  return counts;
}

export function listLeakBlockLog(state: CoreState, query: LeakBlockLogQuery = {}): readonly LeakBlockLogEntry[] {
  return state.leakBlockLog.filter((entry) => {
    if (query.action !== undefined && entry.action !== query.action) return false;
    if (query.passageKey !== undefined && entry.passageKey !== query.passageKey) return false;
    return true;
  });
}

export function leakBlockCountForPassage(state: CoreState, passageKey: string): number {
  return state.leakBlockCounts[passageKey] ?? 0;
}

/** Used by the pipeline's deps to persist a rejection without any other write. */
export function appendRejectionEntry(state: CoreState, entry: RejectionLogEntry): void {
  state.rejections.push(entry);
}

export function appendLeakBlockEntry(state: CoreState, entry: LeakBlockLogEntry): void {
  state.leakBlockLog.push(entry);
  state.leakBlockCounts[entry.passageKey] = (state.leakBlockCounts[entry.passageKey] ?? 0) + 1;
}
