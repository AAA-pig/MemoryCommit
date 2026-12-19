import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { ConversationArchiveRecord } from '../archive/conversation-archive.js';
import { checkTombstones } from '../ledger/tombstone.js';
import { computeSaltedContentHash } from '../ledger/fingerprint.js';
import type { TombstoneRecord, SuppressionRecord } from '../types/ledger-egress.js';
import type { DeletionRequestRecord } from '../types/forget-request.js';
import type { EvidenceSpan } from '../types/source-item.js';
import { classifyStorageRole, resolvePhysicalPath, resolveStorageLayout } from '../storage/layout-resolver.js';
import type { StorageLayoutConfig } from '../types/storage-layout.js';
import { MemoryCore } from '../memory-core.js';
import { InMemoryStore, type CoreState } from './db.js';
import {
  assertSqliteDryRunSourcesUnchanged,
  loadSqliteDryRunSources,
  SqliteMigrationDryRunError,
} from './sqlite-migration-dry-run.js';
import { assertSqliteSchemaReady, bootstrapSqliteSchema, SQLITE_SCHEMA_VERSION } from './sqlite-schema.js';
import {
  classifyGroupRetentionChannel,
  groupRawExpiresAtUtc,
  planGroupConversationSessions,
  planGroupRetention,
  unionGroupOptOuts,
  type GroupConversationSessionAudit,
  type GroupOptOutKey,
  type GroupRetentionAudit,
  type GroupRetentionArchiveRecord,
} from './sqlite-group-retention-plan.js';

export const STAGING_DATABASE_FILE = 'staging.sqlite3';
export const STAGING_BACKUP_FILE = 'staging-backup.sqlite3';

export type SqliteStagingVerificationErrorCode =
  | 'STAGING_DIR_INVALID'
  | 'STAGING_DIR_NOT_EMPTY'
  | 'STAGING_DIR_ALIAS'
  | 'STAGING_DIR_OVERLAPS_STORAGE'
  | 'STAGING_DIR_LEGACY'
  | 'GUARD_FILTER_FAILED'
  | 'STAGING_VALIDATION_FAILED'
  | 'WAL_NOT_TRUNCATED'
  | 'BACKUP_VALIDATION_FAILED'
  | 'SOURCE_CHANGED';

export class SqliteStagingVerificationError extends Error {
  constructor(readonly code: SqliteStagingVerificationErrorCode) {
    super(`SQLite staging verification rejected: ${code}`);
    this.name = 'SqliteStagingVerificationError';
  }
}

export interface SqliteStagingGuardOverlay {
  readonly tombstones?: readonly TombstoneRecord[];
  readonly suppressions?: readonly SuppressionRecord[];
  readonly deletionRequests?: Readonly<Record<string, DeletionRequestRecord>>;
  readonly groupOptouts?: readonly GroupOptOutKey[];
}

export interface SqliteStagingTestHooks {
  readonly afterImportWritten?: () => void | Promise<void>;
  readonly afterBackupWritten?: () => void | Promise<void>;
}

export interface SqliteStagingVerificationOptions {
  readonly statePath: string;
  readonly stagingDir: string;
  readonly layout?: StorageLayoutConfig;
  readonly nowUtc?: string;
  /** Current/live guards are unioned over the snapshot before any staging insert. */
  readonly currentGuards?: SqliteStagingGuardOverlay;
  /** Opt-outs from the snapshot/restore candidate, unioned monotonically. */
  readonly restoredGroupOptouts?: readonly GroupOptOutKey[];
  /** Test-only callbacks used to inject failures at exact staging boundaries. */
  readonly testHooks?: SqliteStagingTestHooks;
}

export interface SqliteStagingComparison {
  readonly name: string;
  readonly expected: number | string | boolean;
  readonly actual: number | string | boolean;
}

export interface SqliteStagingVerificationReport {
  readonly mode: 'isolated-staging-verification';
  readonly schemaVersion: number;
  readonly evaluatedAtUtc: string;
  readonly staging: {
    readonly databasePath: string;
    readonly backupPath: string;
    readonly backupSha256: string;
    readonly backupBytes: number;
    readonly walBytes: number;
  };
  readonly source: {
    readonly stateSha256: string;
    readonly archiveSha256: string;
    readonly clueGraphSha256?: string;
    readonly checksumVerified: true;
  };
  readonly guard: {
    readonly tombstones: number;
    readonly suppressions: number;
    readonly deletionRequests: number;
    readonly groupOptouts: number;
    readonly itemsBefore: number;
    readonly itemsAfter: number;
    readonly sourcesBefore: number;
    readonly sourcesAfter: number;
    readonly archiveRecordsBefore: number;
    readonly archiveRecordsAfterGuard: number;
    readonly archiveRecordsAfterRetention: number;
    readonly groupSummariesDropped: number;
  };
  readonly counts: {
    readonly items: number;
    readonly sources: number;
    readonly tombstones: number;
    readonly conversationSessions: number;
    readonly evidenceSpans: number;
    readonly archiveRecords: number;
    readonly groupArchiveRecords: number;
    readonly retainedArchiveRecords: number;
    readonly archivedExcerpts: number;
    readonly groupOptouts: number;
    readonly cursorRows: number;
    readonly retentionRuns: number;
  };
  readonly archive: {
    readonly maxSeq: number;
    readonly sequenceHighWater: number;
    readonly cursors: readonly { readonly name: string; readonly highWater: number }[];
  };
  readonly groupRetention: GroupRetentionAudit;
  readonly groupConversationSessions: GroupConversationSessionAudit;
  readonly comparisons: readonly SqliteStagingComparison[];
  readonly validation: {
    readonly inMemory: false;
    readonly sqliteSchemaVersion: number;
    readonly integrityCheck: 'ok';
    readonly foreignKeyViolations: 0;
    readonly walCheckpoint: 'truncated';
    readonly backupIntegrityCheck: 'ok';
    readonly backupForeignKeyViolations: 0;
  };
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function pathKey(target: string): string {
  const resolved = path.resolve(target).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithin(target: string, base: string): boolean {
  const relative = path.relative(pathKey(base), pathKey(target));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}


async function assertIsolatedStagingDir(stagingDir: string, statePath: string, layout: StorageLayoutConfig): Promise<void> {
  let info;
  try { info = lstatSync(stagingDir); }
  catch { throw new SqliteStagingVerificationError('STAGING_DIR_INVALID'); }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new SqliteStagingVerificationError('STAGING_DIR_INVALID');
  let physical: string;
  try { physical = resolvePhysicalPath(stagingDir); }
  catch { throw new SqliteStagingVerificationError('STAGING_DIR_INVALID'); }
  if (pathKey(physical) !== pathKey(stagingDir)) throw new SqliteStagingVerificationError('STAGING_DIR_ALIAS');
  try {
    if (classifyStorageRole(stagingDir, layout) === 'legacy-archive') throw new SqliteStagingVerificationError('STAGING_DIR_LEGACY');
  } catch (error) {
    if (error instanceof SqliteStagingVerificationError) throw error;
    throw new SqliteStagingVerificationError('STAGING_DIR_LEGACY');
  }
  if (isWithin(stagingDir, layout.rootDir) || isWithin(stagingDir, path.dirname(path.resolve(statePath)))
    || isWithin(layout.rootDir, stagingDir)) {
    throw new SqliteStagingVerificationError('STAGING_DIR_OVERLAPS_STORAGE');
  }
  if ((await readdir(stagingDir)).length !== 0) throw new SqliteStagingVerificationError('STAGING_DIR_NOT_EMPTY');
}

interface GuardUnion {
  readonly tombstones: readonly TombstoneRecord[];
  readonly suppressions: readonly SuppressionRecord[];
  readonly deletionRequests: Readonly<Record<string, DeletionRequestRecord>>;
  readonly groupOptouts: readonly GroupOptOutKey[];
}

function unionGuards(state: CoreState, options: SqliteStagingVerificationOptions): GuardUnion {
  const overlay = options.currentGuards;
  const tombstones = new Map<string, TombstoneRecord>();
  for (const t of state.tombstones) tombstones.set(t.tombstoneId, t);
  for (const t of overlay?.tombstones ?? []) tombstones.set(t.tombstoneId, t);
  const suppressions = new Map<string, SuppressionRecord>();
  for (const s of state.suppressions) suppressions.set(s.suppressionId, s);
  for (const s of overlay?.suppressions ?? []) suppressions.set(s.suppressionId, s);
  const deletionRequests: Record<string, DeletionRequestRecord> = { ...state.deletionRequests };
  for (const [id, request] of Object.entries(overlay?.deletionRequests ?? {})) deletionRequests[id] = request;
  return {
    tombstones: [...tombstones.values()].sort((a, b) => a.tombstoneId.localeCompare(b.tombstoneId)),
    suppressions: [...suppressions.values()].sort((a, b) => a.suppressionId.localeCompare(b.suppressionId)),
    deletionRequests,
    groupOptouts: unionGroupOptOuts(options.restoredGroupOptouts ?? [], overlay?.groupOptouts ?? []),
  };
}

function itemSourceIds(item: CoreState['items'][string]): string[] {
  const ids = new Set<string>(item.supportingSourceIds);
  for (const span of item.evidenceSpans) ids.add(span.sourceId);
  return [...ids];
}

interface GuardResult {
  readonly state: CoreState;
  readonly records: readonly ConversationArchiveRecord[];
  readonly groupOptouts: readonly GroupOptOutKey[];
  readonly deletedItemIds: ReadonlySet<string>;
  readonly deletedArchiveIds: ReadonlySet<string>;
}

async function applyGuardUnion(state: CoreState, records: readonly ConversationArchiveRecord[], guards: GuardUnion, nowUtc: string): Promise<GuardResult> {
  const salted = state.salt;
  const blockedIds = new Set<string>();
  const blockedHashes = new Set<string>();
  for (const request of Object.values(guards.deletionRequests)) {
    blockedIds.add(request.itemId);
    for (const id of request.purgePlan?.purgeIds ?? []) blockedIds.add(id);
  }
  for (const [id, item] of Object.entries(state.items)) {
    const sourceIds = itemSourceIds(item);
    if (blockedIds.has(id)) continue;
    const blocked = checkTombstones(
      { subject: item.subject, topicSlot: item.topicSlot, content: item.content, sourceIds, itemIds: [id] },
      guards.tombstones, guards.suppressions, { salt: salted, nowUtc },
    );
    if (!blocked.blocked) continue;
    blockedIds.add(id);
    for (const sourceId of sourceIds) blockedIds.add(sourceId);
    blockedHashes.add(computeSaltedContentHash(item.content, salted));
  }
  for (const [id, source] of Object.entries(state.sources)) {
    if (blockedIds.has(id)) { blockedHashes.add(computeSaltedContentHash(source.rawText, salted)); continue; }
    const blocked = checkTombstones(
      { subject: '', topicSlot: '', content: source.rawText, sourceIds: [id], itemIds: [] },
      guards.tombstones, guards.suppressions, { salt: salted, nowUtc },
    );
    if (!blocked.blocked) continue;
    blockedIds.add(id);
    blockedHashes.add(computeSaltedContentHash(source.rawText, salted));
  }
  for (const record of records) {
    if (blockedIds.has(record.id)) { blockedHashes.add(computeSaltedContentHash(record.rawText, salted)); continue; }
    const blocked = checkTombstones(
      { subject: '', topicSlot: '', content: record.rawText, sourceIds: [record.id], itemIds: [] },
      guards.tombstones, guards.suppressions, { salt: salted, nowUtc },
    );
    if (!blocked.blocked) continue;
    blockedIds.add(record.id);
    blockedHashes.add(computeSaltedContentHash(record.rawText, salted));
  }
  let filteredState: CoreState = { ...state, tombstones: [...guards.tombstones], suppressions: [...guards.suppressions], deletionRequests: guards.deletionRequests };
  if (blockedIds.size > 0 || blockedHashes.size > 0) {
    try {
      const store = new InMemoryStore(structuredClone(filteredState));
      const core = new MemoryCore({ store, nowUtc: () => nowUtc });
      await core.purgeByIds([...blockedIds], [...blockedHashes]);
      filteredState = store.read();
    } catch (error) {
      if (error instanceof SqliteStagingVerificationError) throw error;
      throw new SqliteStagingVerificationError('GUARD_FILTER_FAILED');
    }
  }
  const recordsAfterGuard = records.filter((record) => !blockedIds.has(record.id) && !blockedHashes.has(computeSaltedContentHash(record.rawText, salted)));
  const deletedArchiveIds = new Set(records.filter((record) => !recordsAfterGuard.includes(record)).map((record) => record.id));
  return { state: filteredState, records: recordsAfterGuard, groupOptouts: guards.groupOptouts, deletedItemIds: blockedIds, deletedArchiveIds };
}

function evidenceFromState(state: CoreState): EvidenceSpan[] {
  const spans: EvidenceSpan[] = [];
  for (const item of Object.values(state.items)) {
    if (!Array.isArray(item.evidenceSpans)) throw new SqliteStagingVerificationError('GUARD_FILTER_FAILED');
    spans.push(...item.evidenceSpans);
  }
  return spans;
}

function asNumber(db: DatabaseSync, sql: string, ...params: Array<string | number | null>): number {
  const row = db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  const value = row === undefined ? undefined : Object.values(row)[0];
  if (typeof value !== 'number' && typeof value !== 'bigint') throw new SqliteStagingVerificationError('STAGING_VALIDATION_FAILED');
  return Number(value);
}

function checkIntegrity(db: DatabaseSync): void {
  const rows = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>;
  if (rows.length !== 1 || Object.values(rows[0] ?? {})[0] !== 'ok') throw new SqliteStagingVerificationError('STAGING_VALIDATION_FAILED');
  const foreign = db.prepare('PRAGMA foreign_key_check').all() as unknown[];
  if (foreign.length !== 0) throw new SqliteStagingVerificationError('STAGING_VALIDATION_FAILED');
}

interface ExpectedCounts {
  readonly activeStateRows: number;
  readonly archiveRows: number;
  readonly excerptRows: number;
  readonly cursorRows: number;
  readonly groupOptoutRows: number;
  readonly retentionRuns: number;
  readonly sequenceHighWater: number;
  readonly fullRecords: number;
  readonly excerptOnlyRecords: number;
}

function readCounts(db: DatabaseSync): ExpectedCounts {
  return {
    activeStateRows: asNumber(db, 'SELECT count(*) FROM active_state_document'),
    archiveRows: asNumber(db, 'SELECT count(*) FROM archive_records'),
    excerptRows: asNumber(db, 'SELECT count(*) FROM archive_excerpts'),
    cursorRows: asNumber(db, 'SELECT count(*) FROM archive_cursor_hwm'),
    groupOptoutRows: asNumber(db, 'SELECT count(*) FROM group_optouts'),
    retentionRuns: asNumber(db, 'SELECT count(*) FROM archive_retention_runs'),
    sequenceHighWater: asNumber(db, 'SELECT high_water FROM archive_sequence_hwm WHERE id = 1'),
    fullRecords: asNumber(db, "SELECT count(*) FROM archive_records WHERE retention_state = 'full'"),
    excerptOnlyRecords: asNumber(db, "SELECT count(*) FROM archive_records WHERE retention_state = 'excerpt_only'"),
  };
}

function compareCounts(db: DatabaseSync, expected: ExpectedCounts): SqliteStagingComparison[] {
  const actual = readCounts(db);
  const pairs: Array<[string, number | string | boolean, number | string | boolean]> = [
    ['active_state_document.rows', expected.activeStateRows, actual.activeStateRows],
    ['archive_records.rows', expected.archiveRows, actual.archiveRows],
    ['archive_excerpts.rows', expected.excerptRows, actual.excerptRows],
    ['archive_cursor_hwm.rows', expected.cursorRows, actual.cursorRows],
    ['group_optouts.rows', expected.groupOptoutRows, actual.groupOptoutRows],
    ['archive_retention_runs.rows', expected.retentionRuns, actual.retentionRuns],
    ['archive_sequence_hwm.high_water', expected.sequenceHighWater, actual.sequenceHighWater],
    ['archive_records.full', expected.fullRecords, actual.fullRecords],
    ['archive_records.excerpt_only', expected.excerptOnlyRecords, actual.excerptOnlyRecords],
  ];
  for (const [, expectedValue, actualValue] of pairs) {
    if (expectedValue !== actualValue) throw new SqliteStagingVerificationError('STAGING_VALIDATION_FAILED');
  }
  return pairs.map(([name, expectedValue, actualValue]) => ({ name, expected: expectedValue, actual: actualValue }));
}

function compareGuardRows(
  db: DatabaseSync,
  expectedCursors: readonly { readonly name: string; readonly highWater: number }[],
  expectedOptouts: readonly GroupOptOutKey[],
): SqliteStagingComparison[] {
  const cursorRows = (db.prepare('SELECT name, high_water FROM archive_cursor_hwm').all() as Array<Record<string, unknown>>)
    .map((row) => ({ name: String(row.name), highWater: Number(row.high_water) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const expectedCursorRows = [...expectedCursors].map((entry) => ({ name: entry.name, highWater: entry.highWater })).sort((a, b) => a.name.localeCompare(b.name));
  const optoutRows = (db.prepare('SELECT session_id, participant_id FROM group_optouts').all() as Array<Record<string, unknown>>)
    .map((row) => JSON.stringify([String(row.session_id), String(row.participant_id)]))
    .sort();
  const expectedOptoutRows = expectedOptouts.map((entry) => JSON.stringify([entry.sessionId, entry.participantId])).sort();
  const expectedCursorDigest = sha256Hex(JSON.stringify(expectedCursorRows));
  const actualCursorDigest = sha256Hex(JSON.stringify(cursorRows));
  const expectedOptoutDigest = sha256Hex(JSON.stringify(expectedOptoutRows));
  const actualOptoutDigest = sha256Hex(JSON.stringify(optoutRows));
  if (expectedCursorDigest !== actualCursorDigest || expectedOptoutDigest !== actualOptoutDigest) {
    throw new SqliteStagingVerificationError('STAGING_VALIDATION_FAILED');
  }
  return [
    { name: 'archive_cursor_hwm.values_sha256', expected: expectedCursorDigest, actual: actualCursorDigest },
    { name: 'group_optouts.union_sha256', expected: expectedOptoutDigest, actual: actualOptoutDigest },
  ];
}

function checkpointTruncate(db: DatabaseSync, dbPath: string): number {
  const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as Record<string, unknown> | undefined;
  if (row === undefined || Number(row.busy ?? -1) !== 0) throw new SqliteStagingVerificationError('WAL_NOT_TRUNCATED');
  try { return lstatSync(`${dbPath}-wal`).size; } catch { return 0; }
}

function assertTruncated(dbPath: string, bytes: number): void {
  if (bytes !== 0) throw new SqliteStagingVerificationError('WAL_NOT_TRUNCATED');
  try {
    if (lstatSync(dbPath).isFile() !== true) throw new SqliteStagingVerificationError('STAGING_VALIDATION_FAILED');
  } catch (error) {
    if (error instanceof SqliteStagingVerificationError) throw error;
    throw new SqliteStagingVerificationError('STAGING_VALIDATION_FAILED');
  }
}

interface InsertedCandidate {
  readonly state: CoreState;
  readonly records: readonly ConversationArchiveRecord[];
  readonly cursorHighWaters: readonly { name: string; highWater: number }[];
  readonly groupOptouts: readonly GroupOptOutKey[];
  readonly plan: ReturnType<typeof planGroupRetention>;
}

function insertCandidate(db: DatabaseSync, candidate: InsertedCandidate, nowUtc: string, expectedHwm: number): void {
  const state = candidate.state;
  const activeState = { ...state, archiveCursors: {} };
  db.prepare('INSERT INTO active_state_document(id, schema_version, state_revision, updated_at_utc, state_json) VALUES (1, ?, 1, ?, ?)').run(state.schemaVersion, nowUtc, JSON.stringify(activeState));
  db.prepare('UPDATE archive_sequence_hwm SET high_water = ? WHERE id = 1').run(expectedHwm);
  const insertCursor = db.prepare('INSERT INTO archive_cursor_hwm(name, high_water, updated_at_utc) VALUES (?, ?, ?)');
  for (const cursor of candidate.cursorHighWaters) insertCursor.run(cursor.name, cursor.highWater, nowUtc);
  const insertOptOut = db.prepare('INSERT INTO group_optouts(session_id, participant_id, opted_out_at_utc) VALUES (?, ?, ?)');
  for (const optOut of candidate.groupOptouts) insertOptOut.run(optOut.sessionId, optOut.participantId, nowUtc);
  const excerptBySeq = new Map(candidate.plan.excerptOnly.map((entry) => [entry.seq, entry]));
  const keepFull = new Set(candidate.plan.keepFullSeqs);
  const insertRecord = db.prepare('INSERT INTO archive_records(seq, id, session_id, speaker, role, message_id, channel_type, retention_class, recorded_at_utc, expires_at_utc, retention_state, metadata_json, raw_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insertExcerpt = db.prepare('INSERT INTO archive_excerpts(archive_seq, start_offset, end_offset, quoted_text) VALUES (?, ?, ?, ?)');
  for (const record of [...candidate.records].sort((a, b) => a.seq - b.seq)) {
    const channel = classifyGroupRetentionChannel(record.sessionId);
    const group = channel === 'group';
    const expiresAtUtc = group ? groupRawExpiresAtUtc(record.recordedAtUtc) : null;
    const excerptOnly = excerptBySeq.get(record.seq);
    if (!keepFull.has(record.seq) && excerptOnly === undefined) continue;
    const { rawText: _rawText, ...metadata } = record as unknown as GroupRetentionArchiveRecord & Record<string, unknown>;
    insertRecord.run(record.seq, record.id, record.sessionId, record.speaker, record.role, record.messageId ?? null,
      channel, group ? 'group_7d' : 'permanent', record.recordedAtUtc, expiresAtUtc,
      excerptOnly === undefined ? 'full' : 'excerpt_only', JSON.stringify(metadata), excerptOnly === undefined ? record.rawText : null);
    if (excerptOnly !== undefined) {
      for (const excerpt of excerptOnly.excerpts) insertExcerpt.run(record.seq, excerpt.startOffset, excerpt.endOffset, excerpt.quotedText);
    }
  }
  db.prepare('INSERT INTO archive_retention_runs(run_id, evaluated_at_utc, considered, group_records, expired_group_records, excerpt_only_records, deleted_records, opted_out_records, retained_excerpts, audit_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'stage3-isolated-staging', nowUtc, candidate.plan.audit.consideredArchiveRecords, candidate.plan.audit.groupArchiveRecords,
    candidate.plan.audit.expiredGroupArchiveRecords, candidate.plan.audit.excerptOnlyArchiveRecords, candidate.plan.delete.length,
    candidate.plan.audit.optedOutArchiveRecords, candidate.plan.audit.retainedExcerpts, JSON.stringify(candidate.plan.audit),
  );
}

function assertRowsMatchExpected(db: DatabaseSync, expected: ExpectedCounts, expectedCursors: readonly { readonly name: string; readonly highWater: number }[], expectedOptouts: readonly GroupOptOutKey[]): SqliteStagingComparison[] {
  checkIntegrity(db);
  assertSqliteSchemaReady(db);
  return [...compareCounts(db, expected), ...compareGuardRows(db, expectedCursors, expectedOptouts)];
}

/** Staging-only writer: requires a fresh isolated directory and never touches production paths. */
export async function runSqliteStagingVerification(options: SqliteStagingVerificationOptions): Promise<SqliteStagingVerificationReport> {
  const layout = options.layout ?? resolveStorageLayout();
  const nowUtc = options.nowUtc ?? new Date().toISOString();
  const stagingDir = path.resolve(options.stagingDir);
  const statePath = path.resolve(options.statePath);
  await assertIsolatedStagingDir(stagingDir, statePath, layout);
  const sources = loadSqliteDryRunSources(statePath, layout);
  const guards = unionGuards(sources.state, options);
  const guarded = await applyGuardUnion(sources.state, sources.records, guards, nowUtc);
  const sessionPlan = planGroupConversationSessions(guarded.state.conversationSessions);
  const evidenceSpans = evidenceFromState(guarded.state);
  const plan = planGroupRetention({ records: guarded.records, evidenceSpans, groupOptouts: guarded.groupOptouts, nowUtc });
  const maxSeq = sources.records.reduce((max, record) => Math.max(max, record.seq), 0);
  const sequenceHighWater = Math.max(maxSeq, ...sources.cursorHighWaters.map((cursor) => cursor.highWater), 0);
  const expected: ExpectedCounts = {
    activeStateRows: 1,
    archiveRows: plan.keepFullSeqs.length + plan.excerptOnly.length,
    excerptRows: plan.audit.retainedExcerpts,
    cursorRows: sources.cursorHighWaters.length,
    groupOptoutRows: guarded.groupOptouts.length,
    retentionRuns: 1,
    sequenceHighWater,
    fullRecords: plan.keepFullSeqs.length,
    excerptOnlyRecords: plan.excerptOnly.length,
  };
  const stateAfterSummary = { ...guarded.state, conversationSessions: sessionPlan.sessions };
  const candidate: InsertedCandidate = { state: stateAfterSummary, records: guarded.records, cursorHighWaters: sources.cursorHighWaters, groupOptouts: guarded.groupOptouts, plan };
  const dbPath = path.join(stagingDir, STAGING_DATABASE_FILE);
  const backupPath = path.join(stagingDir, STAGING_BACKUP_FILE);
  let db: DatabaseSync | undefined;
  let backupDb: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath);
    const journal = db.prepare('PRAGMA journal_mode = WAL').get() as Record<string, unknown> | undefined;
    if (String(Object.values(journal ?? {})[0]).toLowerCase() !== 'wal') throw new SqliteStagingVerificationError('STAGING_VALIDATION_FAILED');
    bootstrapSqliteSchema(db, { nowUtc });
    db.exec('BEGIN IMMEDIATE');
    try { insertCandidate(db, candidate, nowUtc, sequenceHighWater); db.exec('COMMIT'); }
    catch (error) { try { db.exec('ROLLBACK'); } catch { /* keep original */ } throw error; }
    const mainComparisons = assertRowsMatchExpected(db, expected, candidate.cursorHighWaters, candidate.groupOptouts);
    if (options.testHooks?.afterImportWritten !== undefined) await options.testHooks.afterImportWritten();
    let walBytes = checkpointTruncate(db, dbPath);
    assertTruncated(dbPath, walBytes);
    db.exec('VACUUM');
    walBytes = checkpointTruncate(db, dbPath);
    assertTruncated(dbPath, walBytes);
    db.prepare('VACUUM INTO ?').run(backupPath);
    if (options.testHooks?.afterBackupWritten !== undefined) await options.testHooks.afterBackupWritten();
    try {
      backupDb = new DatabaseSync(backupPath, { readOnly: true });
      assertSqliteSchemaReady(backupDb);
      checkIntegrity(backupDb);
      assertRowsMatchExpected(backupDb, expected, candidate.cursorHighWaters, candidate.groupOptouts);
    } catch (error) {
      if (error instanceof SqliteStagingVerificationError && error.code !== 'STAGING_VALIDATION_FAILED') throw error;
      throw new SqliteStagingVerificationError('BACKUP_VALIDATION_FAILED');
    }
    backupDb.close(); backupDb = undefined;
    db.close(); db = undefined;
    const backupBytes = await readFile(backupPath);
    const backupSha256 = sha256Hex(backupBytes);
    try { assertSqliteDryRunSourcesUnchanged(sources); }
    catch (error) { if (error instanceof SqliteMigrationDryRunError) throw new SqliteStagingVerificationError('SOURCE_CHANGED'); throw error; }
    return {
      mode: 'isolated-staging-verification',
      schemaVersion: SQLITE_SCHEMA_VERSION,
      evaluatedAtUtc: nowUtc,
      staging: { databasePath: dbPath, backupPath, backupSha256, backupBytes: backupBytes.byteLength, walBytes },
      source: { stateSha256: sources.stateFile.sha256, archiveSha256: sources.archiveFile.sha256, ...(sources.clueGraphFile !== undefined ? { clueGraphSha256: sources.clueGraphFile.sha256 } : {}), checksumVerified: true },
      guard: {
        tombstones: guards.tombstones.length,
        suppressions: guards.suppressions.length,
        deletionRequests: Object.keys(guards.deletionRequests).length,
        groupOptouts: guarded.groupOptouts.length,
        itemsBefore: Object.keys(sources.state.items).length,
        itemsAfter: Object.keys(stateAfterSummary.items).length,
        sourcesBefore: Object.keys(sources.state.sources).length,
        sourcesAfter: Object.keys(stateAfterSummary.sources).length,
        archiveRecordsBefore: sources.records.length,
        archiveRecordsAfterGuard: guarded.records.length,
        archiveRecordsAfterRetention: expected.archiveRows,
        groupSummariesDropped: sessionPlan.audit.groupSummariesDropped,
      },
      counts: {
        items: Object.keys(stateAfterSummary.items).length,
        sources: Object.keys(stateAfterSummary.sources).length,
        tombstones: stateAfterSummary.tombstones.length,
        conversationSessions: Object.keys(stateAfterSummary.conversationSessions).length,
        evidenceSpans: evidenceSpans.length,
        archiveRecords: sources.records.length,
        groupArchiveRecords: plan.audit.groupArchiveRecords,
        retainedArchiveRecords: expected.archiveRows,
        archivedExcerpts: expected.excerptRows,
        groupOptouts: guarded.groupOptouts.length,
        cursorRows: expected.cursorRows,
        retentionRuns: expected.retentionRuns,
      },
      archive: { maxSeq, sequenceHighWater, cursors: [...sources.cursorHighWaters] },
      groupRetention: plan.audit,
      groupConversationSessions: sessionPlan.audit,
      comparisons: mainComparisons,
      validation: { inMemory: false, sqliteSchemaVersion: SQLITE_SCHEMA_VERSION, integrityCheck: 'ok', foreignKeyViolations: 0, walCheckpoint: 'truncated', backupIntegrityCheck: 'ok', backupForeignKeyViolations: 0 },
    };
  } catch (error) {
    try { backupDb?.close(); } catch { /* best effort */ }
    try { db?.close(); } catch { /* best effort */ }
    try { await rm(stagingDir, { recursive: true, force: true }); await mkdir(stagingDir, { recursive: true }); } catch { /* preserve original failure */ }
    throw error;
  }
}
