import type { SourceState } from '../types/constitution.js';
import type { SuppressionRecord } from '../types/ledger-egress.js';
import { isItemSuppressedByRules } from '../ledger/tombstone.js';
import type { MemoryItem, MemorySource } from '../types/source-item.js';
import { computeSnapshotDigest, computeSourceStateDigest } from '../ledger/cas.js';
import type { StoredSnapshot } from '../store/db.js';
import { isValidityInForce } from '../dual-time.js';

export type DreamingCycle = 'small' | 'large' | 'manual';

export interface DreamingSnapshotInput {
  readonly sources: Readonly<Record<string, MemorySource>>;
  readonly sourceStates: Readonly<Record<string, SourceState>>;
  readonly items: Readonly<Record<string, MemoryItem>>;
  readonly suppressions?: readonly SuppressionRecord[];
  readonly salt?: string;
}

export interface BuildSnapshotOptions {
  readonly runId: string;
  readonly cycle: DreamingCycle;
  readonly nowUtc: string;
  readonly maxItems?: number;
  readonly salt?: string;
  readonly suppressions?: readonly SuppressionRecord[];
}

export interface DreamingSnapshot {
  readonly runId: string;
  readonly cycle: DreamingCycle;
  readonly generatedAtUtc: string;
  readonly sources: readonly MemorySource[];
  readonly items: readonly MemoryItem[];
  readonly snapshotHash: string;
  readonly sourceStateDigest: string;
}

const DREAMING_ITEM_STATUSES: ReadonlySet<string> = new Set(['active', 'candidate', 'contested']);

export function isItemEligibleForDreaming(item: MemoryItem, nowUtc: string): boolean {
  if (item.migrationRunId !== undefined) return false;
  if (item.autoSink === true) return false;
  if (!DREAMING_ITEM_STATUSES.has(item.status)) return false;
  // N5 anti-reinforcement lock: a hypothesis never re-enters Dreaming.
  if (item.kind === 'hypothesis') return false;
  if (item.expiresAtUtc !== undefined && item.expiresAtUtc <= nowUtc) return false;
  if (!isValidityInForce(item, nowUtc)) return false;
  return true;
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/**
 * Build the L0 read-only snapshot handed to Dreaming. Suppressed, purged,
 * retracted, quarantined, pending-confirm, expired and hypothesis items are
 * excluded. The hash commits the proposal to exactly this input.
 */
export function buildDreamingSnapshot(
  input: DreamingSnapshotInput,
  options: BuildSnapshotOptions,
): DreamingSnapshot {
  const sources = Object.values(input.sources)
    .filter((source) => input.sourceStates[source.id] === 'active' && source.provenance !== 'legacy_import')
    .sort((a, b) => a.id.localeCompare(b.id));
  const sourceIds = new Set(sources.map((source) => source.id));

  const suppressions = options.suppressions ?? input.suppressions;
  const salt = options.salt ?? input.salt;
  let items = Object.values(input.items)
    .filter((item) => {
      if (!isItemEligibleForDreaming(item, options.nowUtc)) return false;
      if (item.supportingSourceIds.some((id) => !sourceIds.has(id))) return false;
      if (suppressions !== undefined && salt !== undefined && isItemSuppressedByRules(item, suppressions, salt)) {
        return false;
      }
      return true;
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  if (options.maxItems !== undefined) items = items.slice(0, options.maxItems);

  const snapshotHash = computeSnapshotDigest({
    runId: options.runId,
    cycle: options.cycle,
    sources,
    items,
  });
  const subsetStates: Record<string, SourceState> = {};
  for (const source of sources) subsetStates[source.id] = 'active';
  const sourceStateDigest = computeSourceStateDigest(subsetStates);

  return deepFreeze({
    runId: options.runId,
    cycle: options.cycle,
    generatedAtUtc: options.nowUtc,
    sources,
    items,
    snapshotHash,
    sourceStateDigest,
  });
}

export function verifySnapshotHash(snapshot: DreamingSnapshot): boolean {
  const expected = computeSnapshotDigest({
    runId: snapshot.runId,
    cycle: snapshot.cycle,
    sources: snapshot.sources,
    items: snapshot.items,
  });
  return expected === snapshot.snapshotHash;
}

export function toStoredSnapshot(snapshot: DreamingSnapshot): StoredSnapshot {
  return {
    runId: snapshot.runId,
    cycle: snapshot.cycle,
    createdAtUtc: snapshot.generatedAtUtc,
    snapshotHash: snapshot.snapshotHash,
    sourceIds: snapshot.sources.map((s) => s.id),
    itemIds: snapshot.items.map((i) => i.id),
    sourceStateDigest: snapshot.sourceStateDigest,
  };
}
