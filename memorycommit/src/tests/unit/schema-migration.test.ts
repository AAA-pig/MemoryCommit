import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import os from 'node:os';
import { migrateCoreState, CURRENT_CORE_SCHEMA_VERSION } from '../../core/store/schema-migrations.js';
import { createEmptyCoreState } from '../../core/store/db.js';
import { openMemoryCore } from '../../core/memory-core.js';
import { parseBackup, serializeBackup } from '../../core/backup.js';
import { resolveStorageLayout } from '../../core/storage/layout-resolver.js';

function v1State(): Record<string, unknown> {
  const state = createEmptyCoreState('salt-for-migration') as unknown as Record<string, unknown>;
  const { relationships: _relationships, conversationSessions: _sessions, ...rest } = state;
  return { ...rest, schemaVersion: 1 };
}

test('schema migration: v1 state receives relationships and conversationSessions without rewriting existing data', () => {
  const input = v1State();
  const migrated = migrateCoreState(input);
  assert.equal(migrated.schemaVersion, CURRENT_CORE_SCHEMA_VERSION);
  assert.deepEqual(migrated.relationships, {});
  assert.deepEqual(migrated.conversationSessions, {});
  assert.equal(migrated.salt, 'salt-for-migration');
  const again = migrateCoreState(migrated);
  assert.equal(again.schemaVersion, 2);
  assert.throws(() => migrateCoreState(null), /must be an object/);
  assert.throws(() => migrateCoreState([]), /must be an object/);
  assert.throws(() => migrateCoreState({ schemaVersion: 99 }), /Unsupported core state schemaVersion/);
});

test('schema migration: JsonFileStore v1 document upgrades on open and persists v2 after the next transaction', async () => {
  const root = await mkdtemp(join(os.tmpdir(), 'mc-schema-mig-'));
  try {
    const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: root });
    await mkdir(layout.activeDir, { recursive: true });
    const statePath = join(layout.activeDir, 'state.json');
    await writeFile(statePath, JSON.stringify(v1State()), 'utf8');
    const core = await openMemoryCore(statePath, { layout });
    assert.equal(core.readState().schemaVersion, 2);
    assert.deepEqual(core.readState().relationships, {});
    assert.deepEqual(core.readState().conversationSessions, {});
    await core.recordSource({ id: 's1', sessionId: 'sess', speaker: 'owner', rawText: 'raw', recordedAtUtc: '2026-12-01T00:00:00.000Z' });
    const stored = JSON.parse(await readFile(statePath, 'utf8')) as Record<string, unknown>;
    assert.equal(stored.schemaVersion, 2);
    assert.deepEqual(stored.relationships, {});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('schema migration: old v1 JSONL backups parse into the current state shape', () => {
  const backup = serializeBackup(v1State() as never, '2026-12-01T00:00:00.000Z');
  const parsed = parseBackup(backup);
  assert.equal(parsed.state.schemaVersion, 2);
  assert.deepEqual(parsed.state.relationships, {});
  assert.deepEqual(parsed.state.conversationSessions, {});
});
