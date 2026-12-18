import type { ItemStatus, TimeQuality } from './types/constitution.js';
import type { MemoryItem, MemorySource } from './types/source-item.js';

export type ReliabilityDimension = 'low' | 'medium' | 'high';
export type SourceQualityDimension = 'weak' | 'moderate' | 'strong';
export type MaturityDimension = 'initial' | 'developing' | 'established';

/** Independent quality dimensions; no single opaque confidence score. */
export interface MemoryQualityProfile {
  readonly reliability: ReliabilityDimension;
  readonly sourceQuality: SourceQualityDimension;
  readonly maturity: MaturityDimension;
  readonly timeQuality: TimeQuality;
  readonly lifecycleStatus: ItemStatus;
}

export function assessMemoryQuality(
  item: MemoryItem,
  sources: readonly MemorySource[] = [],
): MemoryQualityProfile {
  const distinctDays = Math.max(0, item.distinctDayCount);
  const reliability: ReliabilityDimension =
    distinctDays >= 3 || (distinctDays >= 2 && item.supportingSourceIds.length >= 3)
      ? 'high'
      : distinctDays >= 2
        ? 'medium'
        : 'low';
  const strongSource = sources.some((source) => source.provenance === 'user_confirmation');
  const weakOnly = sources.length > 0 && sources.every(
    (source) => source.provenance === 'tool_output' || source.provenance === 'legacy_import',
  );
  const sourceQuality: SourceQualityDimension = strongSource
    ? 'strong'
    : weakOnly || sources.length === 0
      ? 'weak'
      : 'moderate';
  const maturity: MaturityDimension =
    item.status === 'active' && distinctDays >= 3
      ? 'established'
      : item.status === 'active' || distinctDays >= 2
        ? 'developing'
        : 'initial';
  return {
    reliability,
    sourceQuality,
    maturity,
    timeQuality: item.timeQuality ?? 'unknown',
    lifecycleStatus: item.status,
  };
}
