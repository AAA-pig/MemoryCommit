import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { ConversationArchiveRecord } from '../archive/conversation-archive.js';
import type { EvidenceSpan } from '../types/source-item.js';
import type { StorageLayoutConfig } from '../types/storage-layout.js';
import { classifyStorageRole, resolvePhysicalPath, resolveStorageLayout } from '../storage/layout-resolver.js';
import type { CoreState } from './db.js';
import { migrateCoreState } from './schema-migrations.js';
import { bootstrapSqliteSchema, SQLITE_SCHEMA_VERSION } from './sqlite-schema.js';
import {
  classifyGroupRetentionChannel,
  groupRawExpiresAtUtc,
  planGroupConversationSessions,
  planGroupRetention,
  unionGroupOptOuts,
  type GroupConversationSessionAudit,
  type GroupOptOutKey,
  type GroupRetentionArchiveRecord,
  type GroupRetentionAudit,
} from './sqlite-group-retention-plan.js';

export type SqliteMigrationDryRunErrorCode =
  | 'INPUT_MISSING'
  | 'INPUT_UNREADABLE'
  | 'INPUT_NOT_REGULAR_FILE'
  | 'INPUT_SYMLINK_OR_ALIAS'
  | 'INPUT_LEGACY_RESOLVED'
  | 'INPUT_UNRESOLVABLE'
  | 'INVALID_STATE_JSON'
  | 'INVALID_STATE_SHAPE'
  | 'UNSUPPORTED_STATE_SCHEMA'
  | 'INVALID_CLUE_GRAPH_REF'
  | 'CLUE_GRAPH_MISSING'
  | 'CLUE_GRAPH_CHECKSUM_MISMATCH'
  | 'CLUE_GRAPH_INVALID_JSON'
  | 'INVALID_ARCHIVE_JSON'
  | 'INVALID_ARCHIVE_RECORD'
  | 'INVALID_ARCHIVE_SEQUENCE'
  | 'INVALID_ARCHIVE_CURSOR'
  | 'SOURCE_CHANGED'
  | 'SQLITE_VALIDATION_FAILED';

export class SqliteMigrationDryRunError extends Error {
  constructor(readonly code: SqliteMigrationDryRunErrorCode) {
    super(`SQLite dry-run rejected: ${code}`);
    this.name = 'SqliteMigrationDryRunError';
  }
}

export interface SqliteDryRunFileFingerprint {
  readonly path: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface SqliteDryRunCursorHwm {
  readonly name: string;
  readonly highWater: number;
}

export interface SqliteMigrationDryRunSources {
  readonly state: CoreState;
  readonly records: readonly ConversationArchiveRecord[];
  readonly evidenceSpans: readonly EvidenceSpan[];
  readonly cursorHighWaters: readonly SqliteDryRunCursorHwm[];
  readonly stateFile: SqliteDryRunFileFingerprint;
  readonly archiveFile: SqliteDryRunFileFingerprint;
  readonly clueGraphFile?: SqliteDryRunFileFingerprint;
}

export interface SqliteMigrationDryRunOptions {
  readonly statePath: string;
  readonly layout?: StorageLayoutConfig;
  readonly nowUtc?: string;
  readonly groupOptouts?: readonly GroupOptOutKey[];
}

export interface SqliteMigrationDryRunReport {
  readonly mode: 'in-memory-dry-run';
  readonly schemaVersion: number;
  readonly evaluatedAtUtc: string;
  readonly source: {
    readonly stateSha256: string;
    readonly archiveSha256: string;
    readonly clueGraphSha256?: string;
    readonly stateBytes: number;
    readonly archiveBytes: number;
    readonly checksumVerified: true;
  };
  readonly counts: {
    readonly items: number;
    readonly sources: number;
    readonly tombstones: number;
    readonly deletionRequests: number;
    readonly conversationSessions: number;
    readonly evidenceSpans: number;
    readonly archiveRecords: number;
    readonly groupArchiveRecords: number;
    readonly retainedArchiveRecords: number;
    readonly archivedExcerpts: number;
    readonly groupOptouts: number;
  };
  readonly archive: {
    readonly maxSeq: number;
    readonly sequenceHighWater: number;
    readonly cursors: readonly SqliteDryRunCursorHwm[];
  };
  readonly groupRetention: GroupRetentionAudit;
  readonly groupConversationSessions: GroupConversationSessionAudit;
  readonly validation: {
    readonly inMemory: true;
    readonly sqliteSchemaVersion: number;
    readonly integrityCheck: 'ok';
    readonly foreignKeyViolations: 0;
    readonly activeStateRows: number;
    readonly archiveRows: number;
    readonly excerptRows: number;
    readonly sequenceHighWater: number;
  };
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function pathKey(target: string): string {
  const resolved = path.resolve(target).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function allowedRegularFile(targetPath: string, layout: StorageLayoutConfig): string {
  const absolute = path.resolve(targetPath);
  let info;
  try { info = lstatSync(absolute); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new SqliteMigrationDryRunError(code === 'ENOENT' ? 'INPUT_MISSING' : 'INPUT_UNREADABLE');
  }
  if (info.isSymbolicLink()) throw new SqliteMigrationDryRunError('INPUT_SYMLINK_OR_ALIAS');
  if (!info.isFile()) throw new SqliteMigrationDryRunError('INPUT_NOT_REGULAR_FILE');
  let physical: string;
  try { physical = resolvePhysicalPath(absolute); }
  catch { throw new SqliteMigrationDryRunError('INPUT_UNRESOLVABLE'); }
  if (pathKey(physical) !== pathKey(absolute)) throw new SqliteMigrationDryRunError('INPUT_SYMLINK_OR_ALIAS');
  let role: ReturnType<typeof classifyStorageRole>;
  try { role = classifyStorageRole(absolute, layout); }
  catch { throw new SqliteMigrationDryRunError('INPUT_UNRESOLVABLE'); }
  if (role === 'legacy-archive') throw new SqliteMigrationDryRunError('INPUT_LEGACY_RESOLVED');
  return absolute;
}

function fingerprintOf(filePath: string, bytes: Uint8Array): SqliteDryRunFileFingerprint {
  return { path: filePath, sha256: sha256Hex(bytes), byteLength: bytes.byteLength };
}

function readAllowedFile(absolute: string): Uint8Array {
  try { return readFileSync(absolute); }
  catch { throw new SqliteMigrationDryRunError('INPUT_UNREADABLE'); }
}

function parseArchiveRecords(bytes: Uint8Array): ConversationArchiveRecord[] {
  const text = Buffer.from(bytes).toString('utf8');
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const records: ConversationArchiveRecord[] = [];
  let previousSeq = 0;
  const ids = new Set<string>();
  for (const line of lines) {
    let candidate: unknown;
    try { candidate = JSON.parse(line); }
    catch { throw new SqliteMigrationDryRunError('INVALID_ARCHIVE_JSON'); }
    if (!isRecord(candidate)) throw new SqliteMigrationDryRunError('INVALID_ARCHIVE_RECORD');
    const seq = candidate.seq;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) throw new SqliteMigrationDryRunError('INVALID_ARCHIVE_SEQUENCE');
    if (seq <= previousSeq) throw new SqliteMigrationDryRunError('INVALID_ARCHIVE_SEQUENCE');
    previousSeq = seq;
    const id = candidate.id;
    if (typeof id !== 'string' || id.length === 0 || ids.has(id)) throw new SqliteMigrationDryRunError('INVALID_ARCHIVE_RECORD');
    ids.add(id);
    if (typeof candidate.sessionId !== 'string' || candidate.sessionId.length === 0
      || typeof candidate.speaker !== 'string' || candidate.speaker.length === 0
      || (candidate.role !== 'user' && candidate.role !== 'assistant')
      || typeof candidate.recordedAtUtc !== 'string' || !Number.isFinite(Date.parse(candidate.recordedAtUtc))
      || typeof candidate.rawText !== 'string' || candidate.rawText.length === 0
      || (candidate.messageId !== undefined && typeof candidate.messageId !== 'string')) {
      throw new SqliteMigrationDryRunError('INVALID_ARCHIVE_RECORD');
    }
    records.push(candidate as unknown as ConversationArchiveRecord);
  }
  return records;
}

function cursorHwmsFromState(state: CoreState): SqliteDryRunCursorHwm[] {
  const raw: unknown = state.archiveCursors;
  if (!isRecord(raw)) throw new SqliteMigrationDryRunError('INVALID_ARCHIVE_CURSOR');
  const cursors: SqliteDryRunCursorHwm[] = [];
  for (const [name, value] of Object.entries(raw)) {
    if (name.trim().length === 0 || typeof value !== 'string' || !/^\d+$/.test(value)) {
      throw new SqliteMigrationDryRunError('INVALID_ARCHIVE_CURSOR');
    }
    const highWater = Number(value);
    if (!Number.isSafeInteger(highWater)) throw new SqliteMigrationDryRunError('INVALID_ARCHIVE_CURSOR');
    cursors.push({ name, highWater });
  }
  return cursors.sort((a, b) => a.name.localeCompare(b.name));
}

function evidenceFromState(state: CoreState): EvidenceSpan[] {
  const spans: EvidenceSpan[] = [];
  for (const item of Object.values(state.items)) {
    if (!isRecord(item) || !Array.isArray(item.evidenceSpans)) throw new SqliteMigrationDryRunError('INVALID_STATE_SHAPE');
    spans.push(...(item.evidenceSpans as EvidenceSpan[]));
  }
  return spans;
}

/** Read exactly the allowlisted state, clue sidecar (if referenced) and sibling archive. */
export function loadSqliteDryRunSources(statePath: string, layout: StorageLayoutConfig): SqliteMigrationDryRunSources {
  const stateAbsolute = allowedRegularFile(statePath, layout);
  const stateBytes = readAllowedFile(stateAbsolute);
  let document: unknown;
  try { document = JSON.parse(Buffer.from(stateBytes).toString('utf8')); }
  catch { throw new SqliteMigrationDryRunError('INVALID_STATE_JSON'); }
  if (!isRecord(document)) throw new SqliteMigrationDryRunError('INVALID_STATE_JSON');
  const { legacyClueGraphRef, ...withoutRef } = document;
  if (legacyClueGraphRef !== undefined && (typeof legacyClueGraphRef !== 'string' || !/^[a-f0-9]{64}$/.test(legacyClueGraphRef))) {
    throw new SqliteMigrationDryRunError('INVALID_CLUE_GRAPH_REF');
  }
  const archivePath = path.join(path.dirname(stateAbsolute), 'conversation-archive.jsonl');
  const archiveAbsolute = allowedRegularFile(archivePath, layout);
  const archiveBytes = readAllowedFile(archiveAbsolute);
  let state: CoreState;
  try { state = migrateCoreState(withoutRef); }
  catch { throw new SqliteMigrationDryRunError('UNSUPPORTED_STATE_SCHEMA'); }
  if (typeof state.salt !== 'string' || state.salt.length === 0 || !isRecord(state.sources) || !isRecord(state.items)) {
    throw new SqliteMigrationDryRunError('INVALID_STATE_SHAPE');
  }
  let clueGraphFile: SqliteDryRunFileFingerprint | undefined;
  if (typeof legacyClueGraphRef === 'string') {
    const cluePath = `${stateAbsolute}.clue-${legacyClueGraphRef}.json`;
    let clueAbsolute: string;
    try { clueAbsolute = allowedRegularFile(cluePath, layout); }
    catch (error) {
      if (error instanceof SqliteMigrationDryRunError && error.code === 'INPUT_MISSING') throw new SqliteMigrationDryRunError('CLUE_GRAPH_MISSING');
      throw error;
    }
    const clueBytes = readAllowedFile(clueAbsolute);
    if (sha256Hex(clueBytes) !== legacyClueGraphRef) throw new SqliteMigrationDryRunError('CLUE_GRAPH_CHECKSUM_MISMATCH');
    let graph: unknown;
    try { graph = JSON.parse(Buffer.from(clueBytes).toString('utf8')); }
    catch { throw new SqliteMigrationDryRunError('CLUE_GRAPH_INVALID_JSON'); }
    if (!isRecord(graph)) throw new SqliteMigrationDryRunError('CLUE_GRAPH_INVALID_JSON');
    state = { ...state, legacyClueGraph: graph as unknown as NonNullable<CoreState['legacyClueGraph']> };
    clueGraphFile = fingerprintOf(clueAbsolute, clueBytes);
  }
  return {
    state,
    records: parseArchiveRecords(archiveBytes),
    evidenceSpans: evidenceFromState(state),
    cursorHighWaters: cursorHwmsFromState(state),
    stateFile: fingerprintOf(stateAbsolute, stateBytes),
    archiveFile: fingerprintOf(archiveAbsolute, archiveBytes),
    ...(clueGraphFile !== undefined ? { clueGraphFile } : {}),
  };
}

export function assertSqliteDryRunSourcesUnchanged(sources: SqliteMigrationDryRunSources): void {
  const fingerprints = [sources.stateFile, sources.archiveFile, ...(sources.clueGraphFile !== undefined ? [sources.clueGraphFile] : [])];
  for (const fingerprint of fingerprints) {
    let bytes: Uint8Array;
    try { bytes = readFileSync(fingerprint.path); }
    catch { throw new SqliteMigrationDryRunError('SOURCE_CHANGED'); }
    if (bytes.byteLength !== fingerprint.byteLength || sha256Hex(bytes) !== fingerprint.sha256) {
      throw new SqliteMigrationDryRunError('SOURCE_CHANGED');
    }
  }
}

function asNumber(db: DatabaseSync, sql: string): number {
  const row = db.prepare(sql).get() as Record<string, unknown> | undefined;
  const value = row === undefined ? undefined : Object.values(row)[0];
  if (typeof value !== 'number' && typeof value !== 'bigint') throw new SqliteMigrationDryRunError('SQLITE_VALIDATION_FAILED');
  return Number(value);
}

function runInMemory(
  db: DatabaseSync,
  sources: SqliteMigrationDryRunSources,
  nowUtc: string,
  groupOptouts: readonly GroupOptOutKey[],
): SqliteMigrationDryRunReport {
  const { state, records, evidenceSpans, cursorHighWaters } = sources;
  const sessionPlan = planGroupConversationSessions(state.conversationSessions);
  const optOuts = unionGroupOptOuts(groupOptouts);
  const plan = planGroupRetention({ records, evidenceSpans, groupOptouts: optOuts, nowUtc });
  bootstrapSqliteSchema(db, { nowUtc });
  const maxSeq = records.reduce((max, record) => Math.max(max, record.seq), 0);
  const sequenceHighWater = Math.max(maxSeq, ...cursorHighWaters.map((cursor) => cursor.highWater), 0);
  const activeState = { ...state, conversationSessions: sessionPlan.sessions, archiveCursors: {} };
  const excerptBySeq = new Map(plan.excerptOnly.map((entry) => [entry.seq, entry]));
  const keepFullSeqs = new Set(plan.keepFullSeqs);
  const insertRecord = db.prepare(
    'INSERT INTO archive_records(seq, id, session_id, speaker, role, message_id, channel_type, retention_class, recorded_at_utc, expires_at_utc, retention_state, metadata_json, raw_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insertExcerpt = db.prepare('INSERT INTO archive_excerpts(archive_seq, start_offset, end_offset, quoted_text) VALUES (?, ?, ?, ?)');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO active_state_document(id, schema_version, state_revision, updated_at_utc, state_json) VALUES (1, ?, 1, ?, ?)').run(state.schemaVersion, nowUtc, JSON.stringify(activeState));
    db.prepare('UPDATE archive_sequence_hwm SET high_water = ? WHERE id = 1').run(sequenceHighWater);
    const insertCursor = db.prepare('INSERT INTO archive_cursor_hwm(name, high_water, updated_at_utc) VALUES (?, ?, ?)');
    for (const cursor of cursorHighWaters) insertCursor.run(cursor.name, cursor.highWater, nowUtc);
    const insertOptOut = db.prepare('INSERT INTO group_optouts(session_id, participant_id, opted_out_at_utc) VALUES (?, ?, ?)');
    for (const optOut of optOuts) insertOptOut.run(optOut.sessionId, optOut.participantId, nowUtc);
    for (const record of [...records].sort((a, b) => a.seq - b.seq)) {
      const channel = classifyGroupRetentionChannel(record.sessionId);
      const group = channel === 'group';
      const expiresAtUtc = group ? groupRawExpiresAtUtc(record.recordedAtUtc) : null;
      const excerptOnly = excerptBySeq.get(record.seq);
      if (!keepFullSeqs.has(record.seq) && excerptOnly === undefined) continue;
      const { rawText: _rawText, ...metadata } = record as unknown as GroupRetentionArchiveRecord & Record<string, unknown>;
      const metadataJson = JSON.stringify(metadata);
      insertRecord.run(
        record.seq, record.id, record.sessionId, record.speaker, record.role, record.messageId ?? null,
        channel, group ? 'group_7d' : 'permanent', record.recordedAtUtc, expiresAtUtc,
        excerptOnly === undefined ? 'full' : 'excerpt_only', metadataJson,
        excerptOnly === undefined ? record.rawText : null,
      );
      if (excerptOnly !== undefined) {
        for (const excerpt of excerptOnly.excerpts) insertExcerpt.run(record.seq, excerpt.startOffset, excerpt.endOffset, excerpt.quotedText);
      }
    }
    db.prepare(
      'INSERT INTO archive_retention_runs(run_id, evaluated_at_utc, considered, group_records, expired_group_records, excerpt_only_records, deleted_records, opted_out_records, retained_excerpts, audit_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'stage2-in-memory-dry-run', nowUtc, plan.audit.consideredArchiveRecords, plan.audit.groupArchiveRecords,
      plan.audit.expiredGroupArchiveRecords, plan.audit.excerptOnlyArchiveRecords, plan.delete.length,
      plan.audit.optedOutArchiveRecords, plan.audit.retainedExcerpts, JSON.stringify(plan.audit),
    );
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve original failure */ }
    throw error;
  }
  const checks = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>;
  if (checks.length !== 1 || Object.values(checks[0] ?? {})[0] !== 'ok') throw new SqliteMigrationDryRunError('SQLITE_VALIDATION_FAILED');
  const fk = db.prepare('PRAGMA foreign_key_check').all() as unknown[];
  if (fk.length > 0) throw new SqliteMigrationDryRunError('SQLITE_VALIDATION_FAILED');
  const activeStateRows = asNumber(db, 'SELECT count(*) AS n FROM active_state_document');
  const archiveRows = asNumber(db, 'SELECT count(*) AS n FROM archive_records');
  const excerptRows = asNumber(db, 'SELECT count(*) AS n FROM archive_excerpts');
  const storedHwm = asNumber(db, 'SELECT high_water AS n FROM archive_sequence_hwm WHERE id = 1');
  if (activeStateRows !== 1 || archiveRows !== plan.keepFullSeqs.length + plan.excerptOnly.length
    || excerptRows !== plan.audit.retainedExcerpts || storedHwm !== sequenceHighWater) {
    throw new SqliteMigrationDryRunError('SQLITE_VALIDATION_FAILED');
  }
  return {
    mode: 'in-memory-dry-run',
    schemaVersion: SQLITE_SCHEMA_VERSION,
    evaluatedAtUtc: nowUtc,
    source: {
      stateSha256: sources.stateFile.sha256,
      archiveSha256: sources.archiveFile.sha256,
      ...(sources.clueGraphFile !== undefined ? { clueGraphSha256: sources.clueGraphFile.sha256 } : {}),
      stateBytes: sources.stateFile.byteLength,
      archiveBytes: sources.archiveFile.byteLength,
      checksumVerified: true,
    },
    counts: {
      items: Object.keys(state.items).length,
      sources: Object.keys(state.sources).length,
      tombstones: state.tombstones.length,
      deletionRequests: Object.keys(state.deletionRequests).length,
      conversationSessions: Object.keys(state.conversationSessions).length,
      evidenceSpans: evidenceSpans.length,
      archiveRecords: records.length,
      groupArchiveRecords: plan.audit.groupArchiveRecords,
      retainedArchiveRecords: archiveRows,
      archivedExcerpts: excerptRows,
      groupOptouts: optOuts.length,
    },
    archive: { maxSeq, sequenceHighWater, cursors: [...cursorHighWaters] },
    groupRetention: plan.audit,
    groupConversationSessions: sessionPlan.audit,
    validation: {
      inMemory: true,
      sqliteSchemaVersion: SQLITE_SCHEMA_VERSION,
      integrityCheck: 'ok',
      foreignKeyViolations: 0,
      activeStateRows,
      archiveRows,
      excerptRows,
      sequenceHighWater: storedHwm,
    },
  };
}

/** In-memory dry run. It returns aggregates only and writes nothing to the filesystem. */
export function runSqliteMigrationDryRun(options: SqliteMigrationDryRunOptions): SqliteMigrationDryRunReport {
  const layout = options.layout ?? resolveStorageLayout();
  const sources = loadSqliteDryRunSources(options.statePath, layout);
  const nowUtc = options.nowUtc ?? new Date().toISOString();
  const db = new DatabaseSync(':memory:');
  try {
    const report = runInMemory(db, sources, nowUtc, options.groupOptouts ?? []);
    assertSqliteDryRunSourcesUnchanged(sources);
    return report;
  } finally {
    db.close();
  }
}
