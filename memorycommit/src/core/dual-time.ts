import type { TimeQuality } from './types/constitution.js';
import type { MemoryItem, MemorySource } from './types/source-item.js';

export interface DualTimeFields {
  readonly validFromUtc?: string | null;
  readonly validToUtc?: string | null;
  readonly recordedAtUtc?: string;
  readonly revisedAtUtc?: string;
  readonly timeQuality?: TimeQuality;
}

/** Aggregate source-level time quality without turning an unknown into exact time. */
export function aggregateTimeQuality(sources: readonly MemorySource[]): TimeQuality {
  if (sources.length === 0) return 'unknown';
  if (sources.every((source) => source.timeQuality === 'exact')) return 'exact';
  if (sources.every((source) => source.timeQuality === 'unknown')) return 'unknown';
  return 'approximate';
}

/** Earliest known valid-time start from the supporting sources. */
export function earliestValidFrom(sources: readonly MemorySource[]): string | null {
  const times = sources
    .filter((source) => source.timeQuality !== 'unknown' && typeof source.validTimeUtc === 'string')
    .map((source) => source.validTimeUtc as string)
    .filter((value) => Number.isFinite(Date.parse(value)))
    .sort();
  return times[0] ?? null;
}

/** Whether the item's valid-time interval has ended at nowUtc. Unknown (null) is open-ended. */
export function isValidityExpired(item: Pick<MemoryItem, 'validToUtc'>, nowUtc: string): boolean {
  return typeof item.validToUtc === 'string' && item.validToUtc <= nowUtc;
}
