import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/** Stage 2 only: the SQLite store is not wired into runtime storage. */
export const SQLITE_SCHEMA_VERSION = 1;
export const SQLITE_APPLICATION_ID = 0x4d434d42; // 'MCDB'
export const SQLITE_SCHEMA_NAME = 'memorycommit-sqlite-v1';

export const SQLITE_SCHEMA_TABLE_NAMES = [
  'schema_migrations',
  'app_meta',
  'active_state_document',
  'archive_records',
  'archive_excerpts',
  'archive_sequence_hwm',
  'archive_cursor_hwm',
  'group_optouts',
  'archive_retention_runs',
  'purge_receipts',
] as const;

export const SQLITE_SCHEMA_DDL = `
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at_utc TEXT NOT NULL
) STRICT;

CREATE TABLE app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE active_state_document (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  schema_version INTEGER NOT NULL,
  state_revision INTEGER NOT NULL CHECK (state_revision >= 0),
  updated_at_utc TEXT NOT NULL,
  state_json TEXT NOT NULL CHECK (json_valid(state_json))
) STRICT;

CREATE TABLE archive_records (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  speaker TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  message_id TEXT,
  channel_type TEXT NOT NULL CHECK (channel_type IN ('group', 'non_group')),
  retention_class TEXT NOT NULL CHECK (retention_class IN ('group_7d', 'permanent')),
  recorded_at_utc TEXT NOT NULL,
  expires_at_utc TEXT,
  retention_state TEXT NOT NULL CHECK (retention_state IN ('full', 'excerpt_only')),
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
  raw_text TEXT,
  CHECK (
    (channel_type = 'group' AND retention_class = 'group_7d' AND expires_at_utc IS NOT NULL)
    OR (channel_type = 'non_group' AND retention_class = 'permanent' AND expires_at_utc IS NULL)
  ),
  CHECK (
    (retention_state = 'full' AND raw_text IS NOT NULL)
    OR (retention_state = 'excerpt_only' AND raw_text IS NULL)
  )
) STRICT;

CREATE INDEX archive_records_expiry_idx ON archive_records (channel_type, expires_at_utc);

CREATE TABLE archive_excerpts (
  archive_seq INTEGER NOT NULL REFERENCES archive_records(seq) ON DELETE CASCADE,
  start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
  end_offset INTEGER NOT NULL CHECK (end_offset > start_offset),
  quoted_text TEXT NOT NULL CHECK (length(quoted_text) > 0),
  PRIMARY KEY (archive_seq, start_offset, end_offset)
) STRICT;

CREATE TABLE archive_sequence_hwm (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  high_water INTEGER NOT NULL CHECK (high_water >= 0)
) STRICT;

CREATE TABLE archive_cursor_hwm (
  name TEXT PRIMARY KEY,
  high_water INTEGER NOT NULL CHECK (high_water >= 0),
  updated_at_utc TEXT NOT NULL
) STRICT;

CREATE TABLE group_optouts (
  session_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  opted_out_at_utc TEXT NOT NULL,
  PRIMARY KEY (session_id, participant_id)
) STRICT;

CREATE TABLE archive_retention_runs (
  run_id TEXT PRIMARY KEY,
  evaluated_at_utc TEXT NOT NULL,
  considered INTEGER NOT NULL CHECK (considered >= 0),
  group_records INTEGER NOT NULL CHECK (group_records >= 0),
  expired_group_records INTEGER NOT NULL CHECK (expired_group_records >= 0),
  excerpt_only_records INTEGER NOT NULL CHECK (excerpt_only_records >= 0),
  deleted_records INTEGER NOT NULL CHECK (deleted_records >= 0),
  opted_out_records INTEGER NOT NULL CHECK (opted_out_records >= 0),
  retained_excerpts INTEGER NOT NULL CHECK (retained_excerpts >= 0),
  audit_json TEXT NOT NULL CHECK (json_valid(audit_json))
) STRICT;

CREATE TABLE purge_receipts (
  request_id TEXT PRIMARY KEY,
  recorded_at_utc TEXT NOT NULL,
  report_json TEXT NOT NULL CHECK (json_valid(report_json))
) STRICT;
`;

export const SQLITE_SCHEMA_CHECKSUM = createHash('sha256').update(SQLITE_SCHEMA_DDL, 'utf8').digest('hex');

export class SqliteSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqliteSchemaError';
  }
}

export class UnsupportedSqliteSchemaVersionError extends SqliteSchemaError {
  constructor(readonly observedVersion: number, message?: string) {
    super(message ?? `Unsupported or uninitialized SQLite schema version: ${observedVersion}`);
    this.name = 'UnsupportedSqliteSchemaVersionError';
  }
}

export interface SqliteSchemaBootstrap {
  readonly schemaVersion: number;
  readonly created: boolean;
  readonly tables: readonly string[];
}

export interface SqliteSchemaBootstrapOptions {
  readonly nowUtc?: string;
}

type PragmaRow = Record<string, unknown>;

function pragmaNumber(db: DatabaseSync, pragma: string): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get() as PragmaRow | undefined;
  const value = row?.[pragma];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new SqliteSchemaError(`SQLite did not report numeric PRAGMA ${pragma}.`);
  return value;
}

function userTables(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name?: unknown }>)
    .map((row) => String(row.name ?? ''))
    .filter((name) => name.length > 0);
}

/** Set connection-local safety pragmas and verify the values that can be read back. */
export function configureSqliteConnection(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA secure_delete = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  if (pragmaNumber(db, 'foreign_keys') !== 1) throw new SqliteSchemaError('SQLite foreign_keys could not be enabled.');
  if (pragmaNumber(db, 'secure_delete') !== 1) throw new SqliteSchemaError('SQLite secure_delete could not be enabled.');
}

export function assertSqliteSchemaReady(db: DatabaseSync): SqliteSchemaBootstrap {
  const version = pragmaNumber(db, 'user_version');
  if (version !== SQLITE_SCHEMA_VERSION) {
    throw new UnsupportedSqliteSchemaVersionError(version, `SQLite schema version ${version} is not initializeable/current (expected ${SQLITE_SCHEMA_VERSION}).`);
  }
  if (pragmaNumber(db, 'application_id') !== SQLITE_APPLICATION_ID) throw new SqliteSchemaError('SQLite application_id does not match MemoryCommit.');
  const actual = new Set(userTables(db));
  for (const table of SQLITE_SCHEMA_TABLE_NAMES) {
    if (!actual.has(table)) throw new SqliteSchemaError(`SQLite schema is missing required table: ${table}`);
  }
  const migration = db.prepare('SELECT name, checksum FROM schema_migrations WHERE version = ?').get(SQLITE_SCHEMA_VERSION) as { name?: unknown; checksum?: unknown } | undefined;
  if (migration?.name !== SQLITE_SCHEMA_NAME || migration.checksum !== SQLITE_SCHEMA_CHECKSUM) {
    throw new SqliteSchemaError('SQLite schema migration metadata does not match this build.');
  }
  return { schemaVersion: SQLITE_SCHEMA_VERSION, created: false, tables: [...SQLITE_SCHEMA_TABLE_NAMES] };
}

/** Bootstrap a fresh in-memory or staging schema; repeated calls only validate an equal schema. */
export function bootstrapSqliteSchema(db: DatabaseSync, options: SqliteSchemaBootstrapOptions = {}): SqliteSchemaBootstrap {
  configureSqliteConnection(db);
  const version = pragmaNumber(db, 'user_version');
  if (version > SQLITE_SCHEMA_VERSION) throw new UnsupportedSqliteSchemaVersionError(version, `SQLite schema version ${version} is newer than this build (${SQLITE_SCHEMA_VERSION}).`);
  if (version === SQLITE_SCHEMA_VERSION) {
    const ready = assertSqliteSchemaReady(db);
    return { ...ready, created: false };
  }
  if (version !== 0) throw new UnsupportedSqliteSchemaVersionError(version);
  if (userTables(db).length > 0) throw new SqliteSchemaError('SQLite has user tables without a version; refusing to guess their schema.');
  const nowUtc = options.nowUtc ?? new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(SQLITE_SCHEMA_DDL);
    db.prepare('INSERT INTO schema_migrations(version, name, checksum, applied_at_utc) VALUES (?, ?, ?, ?)').run(SQLITE_SCHEMA_VERSION, SQLITE_SCHEMA_NAME, SQLITE_SCHEMA_CHECKSUM, nowUtc);
    db.prepare('INSERT INTO app_meta(key, value) VALUES (?, ?)').run('schema_name', SQLITE_SCHEMA_NAME);
    db.prepare('INSERT INTO archive_sequence_hwm(id, high_water) VALUES (1, 0)').run();
    db.exec(`PRAGMA application_id = ${SQLITE_APPLICATION_ID}`);
    db.exec(`PRAGMA user_version = ${SQLITE_SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve the original bootstrap failure */ }
    throw error;
  }
  const ready = assertSqliteSchemaReady(db);
  return { ...ready, created: true };
}

