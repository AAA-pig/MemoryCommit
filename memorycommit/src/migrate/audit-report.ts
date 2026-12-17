import { createHash } from 'node:crypto';
import type { ReasonCode } from '../core/types/constitution.js';
import type { LegacyClass } from './classifier.js';

export interface LegacyTableCount {
  readonly table: string;
  readonly legacyCount: number;
  readonly accountedCount: number;
  readonly migratedCount: number;
  readonly excludedOrDowngradedCount: number;
  readonly unaccountedCount: number;
  readonly convertedToTombstoneCount?: number;
}

export interface ExcludedOrDowngradedEntry {
  readonly legacyId: string;
  readonly assignedClass: LegacyClass;
  readonly reasonCode: ReasonCode;
  readonly reasonSummary: string;
}

export interface TombstoneReplaySummary {
  readonly replayedAtUtc: string;
  readonly tombstonesApplied: number;
  readonly suppressionsApplied: number;
  readonly appliedBeforeImport: boolean;
}

export interface MigrationAuditReport {
  readonly migrationRunId: string;
  readonly tzAssumption: string;
  readonly startedAtUtc: string;
  readonly completedAtUtc: string;
  readonly tableCounts: readonly LegacyTableCount[];
  readonly totalLegacyCount: number;
  readonly totalAccountedCount: number;
  readonly unaccountedCount: number;
  readonly primaryKeyMap: Record<string, string>;
  readonly contentChecksumMap: Record<string, string>;
  readonly excludedOrDowngraded: readonly ExcludedOrDowngradedEntry[];
  readonly tombstoneReplaySummary: TombstoneReplaySummary;
}

export function contentChecksum(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export interface MigrationReportInput {
  readonly migrationRunId: string;
  readonly tzAssumption: string;
  readonly startedAtUtc: string;
  readonly completedAtUtc: string;
  readonly tableCounts: readonly LegacyTableCount[];
  readonly primaryKeyMap: Record<string, string>;
  readonly contentChecksumMap: Record<string, string>;
  readonly excludedOrDowngraded: readonly ExcludedOrDowngradedEntry[];
  readonly tombstoneReplaySummary: TombstoneReplaySummary;
}

export function buildMigrationAuditReport(input: MigrationReportInput): MigrationAuditReport {
  const totalLegacyCount = input.tableCounts.reduce((sum, row) => sum + row.legacyCount, 0);
  const totalAccountedCount = input.tableCounts.reduce((sum, row) => sum + row.accountedCount, 0);
  const unaccountedCount = totalLegacyCount - totalAccountedCount;
  if (unaccountedCount !== 0) {
    throw new Error(`Migration audit incomplete: ${unaccountedCount} legacy records are unaccounted for.`);
  }
  return {
    ...input,
    totalLegacyCount,
    totalAccountedCount,
    unaccountedCount,
  };
}

export function verifyAuditReport(report: MigrationAuditReport): string[] {
  const problems: string[] = [];
  if (report.unaccountedCount !== 0) problems.push('unaccountedCount is not 0');
  const sumLegacy = report.tableCounts.reduce((n, row) => n + row.legacyCount, 0);
  const sumAccounted = report.tableCounts.reduce((n, row) => n + row.accountedCount, 0);
  if (sumLegacy !== report.totalLegacyCount) problems.push('totalLegacyCount does not match tableCounts');
  if (sumAccounted !== report.totalAccountedCount) problems.push('totalAccountedCount does not match tableCounts');
  for (const row of report.tableCounts) {
    // excludedOrDowngraded is a disposition annotation and may overlap with
    // migratedCount (a downgraded record is still migrated as a candidate).
    if (row.accountedCount !== row.legacyCount) {
      problems.push(`table ${row.table}: accounted != legacy`);
    }
    if (row.unaccountedCount !== row.legacyCount - row.accountedCount) {
      problems.push(`table ${row.table}: unaccountedCount mismatch`);
    }
    if (row.migratedCount + row.excludedOrDowngradedCount + (row.convertedToTombstoneCount ?? 0) > row.accountedCount + row.excludedOrDowngradedCount) {
      problems.push(`table ${row.table}: migration counts exceed accounted records`);
    }
  }
  if (!report.tombstoneReplaySummary.appliedBeforeImport) {
    problems.push('tombstone replay was not recorded as applied before import');
  }
  return problems;
}
