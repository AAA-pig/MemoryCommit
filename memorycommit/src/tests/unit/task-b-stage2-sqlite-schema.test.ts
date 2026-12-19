import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  SQLITE_APPLICATION_ID,
  SQLITE_SCHEMA_CHECKSUM,
  SQLITE_SCHEMA_NAME,
  SQLITE_SCHEMA_TABLE_NAMES,
  SQLITE_SCHEMA_VERSION,
  SqliteSchemaError,
  UnsupportedSqliteSchemaVersionError,
  assertSqliteSchemaReady,
  bootstrapSqliteSchema,
  configureSqliteConnection,
} from '../../core/store/sqlite-schema.js';

function pragmaValue(db: DatabaseSync, name: string): unknown {
  return Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[0];
}

test('Task B Stage 2 sqlite schema: in-memory bootstrap creates every logical table and is idempotent', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const created = bootstrapSqliteSchema(db, { nowUtc: '2026-12-20T00:00:00.000Z' });
    assert.equal(created.created, true);
    assert.equal(created.schemaVersion, SQLITE_SCHEMA_VERSION);
    assert.deepEqual([...created.tables], [...SQLITE_SCHEMA_TABLE_NAMES]);
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
    assert.deepEqual(names, [...SQLITE_SCHEMA_TABLE_NAMES].sort());
    assert.equal(pragmaValue(db, 'user_version'), SQLITE_SCHEMA_VERSION);
    assert.equal(pragmaValue(db, 'application_id'), SQLITE_APPLICATION_ID);
    assert.equal(pragmaValue(db, 'foreign_keys'), 1);
    assert.equal(pragmaValue(db, 'secure_delete'), 1);
    const migration = db.prepare('SELECT version, name, checksum FROM schema_migrations').get() as Record<string, unknown>;
    assert.equal(migration.version, SQLITE_SCHEMA_VERSION);
    assert.equal(migration.name, SQLITE_SCHEMA_NAME);
    assert.equal(migration.checksum, SQLITE_SCHEMA_CHECKSUM);
    const hwm = db.prepare('SELECT high_water FROM archive_sequence_hwm WHERE id = 1').get() as { high_water: number };
    assert.equal(hwm.high_water, 0);
    const again = bootstrapSqliteSchema(db);
    assert.equal(again.created, false);
    assert.equal(assertSqliteSchemaReady(db).schemaVersion, SQLITE_SCHEMA_VERSION);
  } finally { db.close(); }
});

test('Task B Stage 2 sqlite schema: newer or mismatched versions fail closed', () => {
  for (const version of [2, 99]) {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`PRAGMA user_version = ${version}`);
      assert.throws(() => bootstrapSqliteSchema(db), (error: unknown) => error instanceof UnsupportedSqliteSchemaVersionError && error.observedVersion === version);
    } finally { db.close(); }
  }
  const unversioned = new DatabaseSync(':memory:');
  try {
    unversioned.exec('CREATE TABLE stray_table (value TEXT)');
    assert.throws(() => bootstrapSqliteSchema(unversioned), /without a version/i);
  } finally { unversioned.close(); }
  const emptyVersioned = new DatabaseSync(':memory:');
  try {
    emptyVersioned.exec(`PRAGMA user_version = ${SQLITE_SCHEMA_VERSION}`);
    assert.throws(() => assertSqliteSchemaReady(emptyVersioned), SqliteSchemaError);
  } finally { emptyVersioned.close(); }
});

test('Task B Stage 2 sqlite schema: migration checksum and missing table are rejected', () => {
  const db = new DatabaseSync(':memory:');
  try {
    bootstrapSqliteSchema(db);
    db.prepare('UPDATE schema_migrations SET checksum = ? WHERE version = ?').run('not-the-checksum', SQLITE_SCHEMA_VERSION);
    assert.throws(() => assertSqliteSchemaReady(db), /migration metadata/i);
    assert.throws(() => bootstrapSqliteSchema(db), /migration metadata/i);
  } finally { db.close(); }
  const missing = new DatabaseSync(':memory:');
  try {
    bootstrapSqliteSchema(missing);
    missing.exec('DROP TABLE purge_receipts');
    assert.throws(() => assertSqliteSchemaReady(missing), /missing required table: purge_receipts/i);
  } finally { missing.close(); }
});

test('Task B Stage 2 sqlite schema: connection safety pragmas are verified and schema check constraints reject invalid rows', () => {
  const db = new DatabaseSync(':memory:');
  try {
    configureSqliteConnection(db);
    assert.equal(pragmaValue(db, 'foreign_keys'), 1);
    assert.equal(pragmaValue(db, 'secure_delete'), 1);
    bootstrapSqliteSchema(db, { nowUtc: '2026-12-20T00:00:00.000Z' });
    const insertInvalid = db.prepare('INSERT INTO archive_records(seq, id, session_id, speaker, role, channel_type, retention_class, recorded_at_utc, expires_at_utc, retention_state, metadata_json, raw_text) VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    assert.throws(() => insertInvalid.run('bad-1', 's', 'u', 'user', 'group', 'group_7d', '2026-12-20T00:00:00.000Z', null, 'full', '{}', 'raw'), /CHECK constraint failed/i);
    const insertRecord = db.prepare('INSERT INTO archive_records(seq, id, session_id, speaker, role, channel_type, retention_class, recorded_at_utc, expires_at_utc, retention_state, metadata_json, raw_text) VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insertRecord.run('valid', 's', 'u', 'user', 'group', 'group_7d', '2026-12-20T00:00:00.000Z', '2026-12-27T00:00:00.000Z', 'full', '{}', 'hello');
    assert.throws(() => db.prepare('INSERT INTO archive_excerpts(archive_seq, start_offset, end_offset, quoted_text) VALUES (1, 2, 2, ?)').run('x'), /CHECK constraint failed/i);
    assert.throws(() => db.prepare('INSERT INTO archive_excerpts(archive_seq, start_offset, end_offset, quoted_text) VALUES (999, 0, 1, ?)').run('x'), /FOREIGN KEY constraint failed/i);
  } finally { db.close(); }
});
