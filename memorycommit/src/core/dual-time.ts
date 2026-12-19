import type { ItemKind, TimeQuality } from './types/constitution.js';
import type { MemoryItem, MemorySource } from './types/source-item.js';

export type DualTimeKindClass = 'durable' | 'event' | 'current' | 'reflective';

/** Deterministic, non-fabricating interpretation class for item kinds. */
export function dualTimeKindClass(kind: ItemKind): DualTimeKindClass {
  if (kind === 'fact' || kind === 'profile') return 'durable';
  if (kind === 'experience' || kind === 'observation' || kind === 'investigation') return 'event';
  if (kind === 'state') return 'current';
  return 'reflective';
}

export interface DualTimeResolution {
  readonly validFromUtc: string | null;
  readonly validToUtc: string | null;
  readonly timeQuality: TimeQuality;
}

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

/** Parse an instant numerically so offset-qualified ISO values compare correctly. */
function instantMs(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Earliest known valid-time start from the supporting sources. */
export function earliestValidFrom(sources: readonly MemorySource[]): string | null {
  const times = sources
    .filter((source) => source.timeQuality !== 'unknown' && typeof source.validTimeUtc === 'string')
    .map((value) => ({ value: value.validTimeUtc as string, ms: instantMs(value.validTimeUtc) }))
    .filter((entry): entry is { value: string; ms: number } => entry.ms !== null)
    .sort((a, b) => a.ms - b.ms);
  return times[0]?.value ?? null;
}

/** Whether the item's valid-time interval has ended at nowUtc. Unknown (null) is open-ended. */
export function isValidityExpired(item: Pick<MemoryItem, 'validToUtc'>, nowUtc: string): boolean {
  const to = instantMs(item.validToUtc);
  const now = instantMs(nowUtc);
  if (to === null || now === null) return false;
  return to <= now;
}

/** A known validFromUtc in the future does not make a record valid yet. Unknown is not a fabricated date. */
export function isValidityNotYetStarted(item: Pick<MemoryItem, 'validFromUtc'>, nowUtc: string): boolean {
  const from = instantMs(item.validFromUtc);
  const now = instantMs(nowUtc);
  return from !== null && now !== null && from > now;
}

export function isValidityInForce(item: Pick<MemoryItem, 'validFromUtc' | 'validToUtc'>, nowUtc: string): boolean {
  return !isValidityExpired(item, nowUtc) && !isValidityNotYetStarted(item, nowUtc);
}

/**
 * Resolve proposal-bound time against source truth without inventing dates.
 * An unknown boundary wins over a claimed quality; a real boundary with no
 * source quality is at most approximate (never upgraded to exact).
 */
export function resolveDualTime(fields: DualTimeFields, sources: readonly MemorySource[]): DualTimeResolution {
  const validFromUtc = fields.validFromUtc !== undefined ? fields.validFromUtc : earliestValidFrom(sources);
  const validToUtc = fields.validToUtc !== undefined ? fields.validToUtc : null;
  let timeQuality: TimeQuality = fields.timeQuality ?? aggregateTimeQuality(sources);
  if (timeQuality !== 'unknown' && validFromUtc === null && validToUtc === null) timeQuality = 'unknown';
  if (timeQuality === 'unknown' && validFromUtc !== null) timeQuality = 'approximate';
  return { validFromUtc, validToUtc, timeQuality };
}
