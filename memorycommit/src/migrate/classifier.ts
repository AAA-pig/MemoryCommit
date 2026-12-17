import type { ItemKind, ItemStatus, ReasonCode } from '../core/types/constitution.js';

export type LegacyClass = 'L-A' | 'L-B' | 'L-C' | 'L-D' | 'L-E' | 'L-F' | 'L-G' | 'L-H';

export interface LegacyRecord {
  readonly legacyId: string;
  readonly legacyTable: string;
  readonly content: string;
  readonly origin?: string | null;
  readonly speaker?: string | null;
  readonly subject?: string | null;
  readonly frame?: string | null;
  readonly validTimeUtc?: string | null;
  readonly timeQuality?: 'exact' | 'approximate' | 'unknown' | null;
  readonly hasSourceAnchor?: boolean;
  readonly evidenceSpanValid?: boolean;
  readonly highImpact?: boolean;
  readonly conflict?: boolean;
  readonly legacyDisputed?: boolean;
  readonly legacyCoexist?: boolean;
  readonly isMachineSummary?: boolean;
  readonly raw?: Readonly<Record<string, unknown>>;
}

export interface LegacyClassification {
  readonly legacyId: string;
  readonly assignedClass: LegacyClass;
  readonly matchedClasses: readonly LegacyClass[];
  readonly isMemoryItem: boolean;
  readonly representation: 'memory_item' | 'source_summary_view';
  readonly targetStatus: ItemStatus | null;
  readonly kindOverride?: ItemKind;
  readonly reasonCode?: ReasonCode;
  readonly reasonSummary: string;
  readonly flags: {
    readonly legacyUnanchored: boolean;
    readonly unknownOrigin: boolean;
    readonly timeUnknown: boolean;
    readonly unknownAttribution: boolean;
    readonly contested: boolean;
    readonly quarantined: boolean;
    readonly machineSummary: boolean;
  };
  readonly constraints: readonly string[];
}

/**
 * Severity order: when a record matches multiple classes the most restrictive
 * wins. A machine summary is not a MemoryItem at all, so it is strongest.
 */
export const LEGACY_CLASS_SEVERITY: readonly LegacyClass[] = [
  'L-H',
  'L-F',
  'L-E',
  'L-D',
  'L-G',
  'L-C',
  'L-B',
  'L-A',
];

export const LEGACY_CLASS_REASON: Readonly<Record<LegacyClass, ReasonCode | null>> = {
  'L-A': null,
  'L-B': 'LEGACY_UNANCHORED',
  'L-C': 'LEGACY_TIME_UNKNOWN',
  'L-D': 'LEGACY_UNKNOWN_ATTRIBUTION',
  'L-E': 'LEGACY_CONFLICT',
  'L-F': 'LEGACY_FRAME_QUARANTINED',
  'L-G': 'LEGACY_UNKNOWN_ORIGIN',
  'L-H': 'LEGACY_MACHINE_SUMMARY',
};

function hasUnknownOrigin(record: LegacyRecord): boolean {
  const origin = record.origin;
  return origin === undefined || origin === null || origin.trim() === '' || origin.trim().toLowerCase() === 'unknown';
}

function hasUnknownAttribution(record: LegacyRecord): boolean {
  const unknown = (v: string | null | undefined): boolean =>
    v === undefined || v === null || v.trim() === '' || v.trim().toLowerCase() === 'unknown';
  return unknown(record.speaker) || unknown(record.subject);
}

function hasNonLiteralFrame(record: LegacyRecord): boolean {
  const frame = (record.frame ?? 'unknown').toLowerCase();
  if (['joke', 'roleplay', 'fiction', 'quote'].includes(frame)) return true;
  return frame === 'unknown' && record.highImpact === true;
}

function isMissingTime(record: LegacyRecord): boolean {
  if (record.timeQuality === 'unknown') return true;
  if (record.validTimeUtc === undefined || record.validTimeUtc === null || record.validTimeUtc.trim() === '') return true;
  return Number.isNaN(Date.parse(record.validTimeUtc));
}

function isUnanchored(record: LegacyRecord): boolean {
  return record.hasSourceAnchor !== true || record.evidenceSpanValid !== true;
}

function matchesClasses(record: LegacyRecord): LegacyClass[] {
  const matched: LegacyClass[] = [];
  if (record.isMachineSummary === true) matched.push('L-H');
  if (hasNonLiteralFrame(record)) matched.push('L-F');
  if (record.conflict === true || record.legacyDisputed === true || record.legacyCoexist === true) matched.push('L-E');
  if (hasUnknownAttribution(record)) matched.push('L-D');
  if (hasUnknownOrigin(record)) matched.push('L-G');
  if (isMissingTime(record)) matched.push('L-C');
  if (isUnanchored(record)) matched.push('L-B');
  if (matched.length === 0) matched.push('L-A');
  return matched.sort((a, b) => LEGACY_CLASS_SEVERITY.indexOf(a) - LEGACY_CLASS_SEVERITY.indexOf(b));
}

const REASON_SUMMARY: Record<LegacyClass, string> = {
  'L-A': 'Anchored legacy record; evaluated under normal admission rules.',
  'L-B': 'No verifiable source anchor; kept as a tentative legacy candidate, never used to support new items.',
  'L-C': 'Valid time is missing or unparseable; labelled time unknown and excluded from temporal ordering.',
  'L-D': 'Speaker or subject is unknown; restricted to experience with subject unknown.',
  'L-E': 'Conflicting or legacy-disputed record; kept contested, never auto-resolved.',
  'L-F': 'Non-literal frame (or ambiguous high impact); quarantined from retrieval and injection.',
  'L-G': 'Unknown origin; treated as a tentative legacy candidate, quarantined if high impact.',
  'L-H': 'Machine-generated legacy summary/index entry; represented as a Source summary view, not a MemoryItem.',
};

/**
 * Deterministic L-A..L-H classification. No model confidence or importance is
 * consulted; all evidence comes from structural fields.
 */
export function classifyLegacyRecord(record: LegacyRecord): LegacyClassification {
  const matched = matchesClasses(record);
  const assignedClass = matched[0] as LegacyClass;
  const highImpact = record.highImpact === true;

  let targetStatus: ItemStatus | null = 'candidate';
  let isMemoryItem = true;
  let representation: LegacyClassification['representation'] = 'memory_item';
  let kindOverride: ItemKind | undefined;

  if (assignedClass === 'L-H') {
    targetStatus = null;
    isMemoryItem = false;
    representation = 'source_summary_view';
  } else if (assignedClass === 'L-F') {
    targetStatus = 'quarantined';
  } else if (assignedClass === 'L-E') {
    targetStatus = 'contested';
  } else if (assignedClass === 'L-D') {
    targetStatus = 'candidate';
    kindOverride = 'experience';
  } else if (assignedClass === 'L-G') {
    targetStatus = highImpact ? 'quarantined' : 'candidate';
  }

  const reasonCode = LEGACY_CLASS_REASON[assignedClass];
  const constraints: string[] = [];
  if (assignedClass === 'L-B' || assignedClass === 'L-G') {
    constraints.push('tentative_phrasing_only', 'cannot_support_new_items', 'not_auto_profile');
  }
  if (assignedClass === 'L-C') constraints.push('time_unknown', 'excluded_from_latest');
  if (assignedClass === 'L-D') constraints.push('experience_only', 'subject_unknown');
  if (assignedClass === 'L-E') constraints.push('contested_no_auto_resolution');
  if (assignedClass === 'L-F') constraints.push('quarantined_no_retrieval', 'no_auto_expiry');
  if (assignedClass === 'L-G') constraints.push('unknown_origin');
  if (assignedClass === 'L-H') constraints.push('not_a_memory_item', 'excluded_from_primary_retrieval');

  return {
    legacyId: record.legacyId,
    assignedClass,
    matchedClasses: matched,
    isMemoryItem,
    representation,
    targetStatus,
    ...(kindOverride !== undefined ? { kindOverride } : {}),
    ...(reasonCode !== null ? { reasonCode } : {}),
    reasonSummary: REASON_SUMMARY[assignedClass],
    flags: {
      legacyUnanchored: isUnanchored(record) || assignedClass === 'L-B' || assignedClass === 'L-G',
      unknownOrigin: hasUnknownOrigin(record),
      timeUnknown: isMissingTime(record),
      unknownAttribution: hasUnknownAttribution(record),
      contested: assignedClass === 'L-E',
      quarantined: targetStatus === 'quarantined',
      machineSummary: assignedClass === 'L-H',
    },
    constraints,
  };
}
