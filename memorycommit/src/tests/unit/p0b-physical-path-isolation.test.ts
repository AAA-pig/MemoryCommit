import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ConversationArchive,
  InMemoryStore,
  JsonFileStore,
  LegacyArchiveReadOnlyError,
  ManagedArtifactPurge,
  MemoryCore,
  StoragePathNotWritableError,
  assertActiveStoragePath,
  assertWritableStoragePath,
  openMemoryCore,
  resolveManagedArtifactScope,
  resolveStorageLayout,
} from '../../index.js';
import { FIXED_NOW, removeDirectoryLink, symlinkDirectory } from '../helpers.js';

async function snapshotTree(dir: string): Promise<{ dirs: string[]; files: Record<string, string> }> {
  const dirs: string[] = [];
  const files: Record<string, string> = {};
  async function walk(current: string, prefix: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { dirs.push(rel); await walk(full, rel); }
      else files[rel] = (await readFile(full)).toString('base64');
    }
  }
  await walk(dir, '');
  return { dirs: dirs.sort(), files };
}

async function legacyFixture() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'mc-p0b-followup-'));
  const root = path.join(base, 'app');
  await mkdir(root, { recursive: true });
  const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: root });
  const legacyRoot = layout.legacyArchiveRoot;
  await mkdir(path.join(legacyRoot, 'jingjing-memory'), { recursive: true });
  for (const name of ['ledger.db', 'ledger.db-wal', 'ledger.db-shm', 'ledger.db-journal']) {
    await writeFile(path.join(legacyRoot, 'jingjing-memory', name), Buffer.from(`sealed ${name} content`), 'utf8');
  }
  await mkdir(path.join(legacyRoot, 'snapshots'), { recursive: true });
  await writeFile(path.join(legacyRoot, 'snapshots', 'historical-backup.db'), Buffer.from('historical backup'), 'utf8');
  const before = await snapshotTree(legacyRoot);
  return { base, root, layout, legacyRoot, before };
}

test('P0-B follow-up: a parent-directory junction through JJ_MEMORY_DIR or an explicit state path is rejected before writing legacy files', async () => {
  const fx = await legacyFixture();
  try {
    const alias = path.join(fx.base, 'artifact-alias');
    await symlinkDirectory(fx.legacyRoot, alias);
    const aliasState = path.join(alias, 'state.json');
    assert.throws(() => assertWritableStoragePath(aliasState, fx.layout), LegacyArchiveReadOnlyError);
    assert.throws(() => assertActiveStoragePath(path.join(alias, 'active', 'state.json'), fx.layout), StoragePathNotWritableError);
    assert.throws(() => resolveManagedArtifactScope(path.join(fx.root, 'active', 'state.json'), { JJ_STORAGE_ROOT: fx.root, JJ_MEMORY_DIR: alias }), /legacy archive/i);
    assert.throws(() => resolveManagedArtifactScope(aliasState, { JJ_STORAGE_ROOT: fx.root }), /legacy archive/i);
    assert.throws(() => new ConversationArchive(path.join(alias, 'conversation-archive.jsonl'), fx.layout), LegacyArchiveReadOnlyError);
    await assert.rejects(openMemoryCore(aliasState, { layout: fx.layout }), LegacyArchiveReadOnlyError);
    assert.deepEqual(await snapshotTree(fx.legacyRoot), fx.before);
  } finally { await rm(fx.base, { recursive: true, force: true }); }
});

test('P0-B follow-up: a JJ_STORAGE_ROOT junction whose actual destination is the legacy archive is rejected everywhere', async () => {
  const fx = await legacyFixture();
  try {
    const aliasRoot = path.join(fx.base, 'root-alias');
    await symlinkDirectory(fx.legacyRoot, aliasRoot);
    const env = { JJ_STORAGE_ROOT: aliasRoot };
    const aliasLayout = resolveStorageLayout(env);
    assert.throws(() => assertWritableStoragePath(path.join(aliasRoot, 'active', 'state.json'), aliasLayout), LegacyArchiveReadOnlyError);
    assert.throws(() => resolveManagedArtifactScope(path.join(aliasRoot, 'active', 'state.json'), env), /legacy archive/i);
    await assert.rejects(openMemoryCore(path.join(aliasRoot, 'active', 'state.json'), { layout: aliasLayout }), LegacyArchiveReadOnlyError);
    assert.deepEqual(await snapshotTree(fx.legacyRoot), fx.before);
  } finally { await rm(fx.base, { recursive: true, force: true }); }
});

test('P0-B follow-up: after opening JsonFileStore, retargeting its parent directory to legacy makes transact fail before lockfile creation', async () => {
  const fx = await legacyFixture();
  let junction = false;
  try {
    const activeDir = path.join(fx.root, 'active');
    await mkdir(activeDir, { recursive: true });
    const stateFile = path.join(activeDir, 'state.json');
    const core = await openMemoryCore(stateFile, { layout: fx.layout, nowUtc: () => FIXED_NOW });
    await rename(activeDir, path.join(fx.root, 'active-before-alias'));
    await symlinkDirectory(fx.legacyRoot, activeDir);
    junction = true;
    await assert.rejects(core.store.transact((draft) => { draft.meta.attempt = 'must-not-write'; }), LegacyArchiveReadOnlyError);
    assert.deepEqual(await snapshotTree(fx.legacyRoot), fx.before);
    await removeDirectoryLink(activeDir);
    junction = false;
  } finally { if (junction) await removeDirectoryLink(path.join(fx.root, 'active')); await rm(fx.base, { recursive: true, force: true }); }
});

test('P0-B follow-up: persistent JsonFileStore-backed MemoryCore requires a matching validated managed scope; in-memory use remains available', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mc-p0b-scope-required-'));
  try {
    const stateFile = path.join(dir, 'state.json');
    const store = await JsonFileStore.open(stateFile);
    assert.throws(() => new MemoryCore({ store }), /managedArtifactScope/i);
    const scope = resolveManagedArtifactScope(stateFile, {});
    assert.doesNotThrow(() => new MemoryCore({ store, managedArtifactScope: scope }));
    assert.throws(() => new MemoryCore({ store, managedArtifactScope: { ...scope, statePath: path.join(dir, 'other.json') } }), /statePath must match/i);
    assert.doesNotThrow(() => new MemoryCore({ store: new InMemoryStore() }));
    assert.doesNotThrow(() => MemoryCore.inMemory());
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('P0-B follow-up: a caller-supplied managed scope whose backupDir aliases the legacy archive is rejected by MemoryCore and revalidated before purge', async () => {
  const fx = await legacyFixture();
  try {
    const stateDir = path.join(fx.root, 'active');
    await mkdir(stateDir, { recursive: true });
    const stateFile = path.join(stateDir, 'state.json');
    const store = await JsonFileStore.open(stateFile, { layout: fx.layout });
    const scope = resolveManagedArtifactScope(stateFile, { JJ_STORAGE_ROOT: fx.root });
    const alias = path.join(fx.base, 'backup-alias');
    await symlinkDirectory(fx.legacyRoot, alias);
    assert.throws(() => new MemoryCore({ store, managedArtifactScope: { ...scope, backupDir: alias }, storageLayout: fx.layout }), /legacy archive/i);
    const safeScope = { ...scope, backupDir: path.join(fx.root, 'fresh-books') };
    const core = new MemoryCore({ store, managedArtifactScope: safeScope, storageLayout: fx.layout });
    assert.ok(core);
    // A previously safe directory can be retargeted after validation; operations revalidate again.
    await mkdir(safeScope.backupDir, { recursive: true });
    await rmdir(safeScope.backupDir);
    await symlinkDirectory(fx.legacyRoot, safeScope.backupDir);
    const purge = new ManagedArtifactPurge(safeScope, fx.layout);
    await assert.rejects(purge.purgeByIds(['missing-item'], [], 'salt'), /legacy archive/i);
    assert.deepEqual(await snapshotTree(fx.legacyRoot), fx.before);
  } finally { await rm(fx.base, { recursive: true, force: true }); }
});

test('P0-B final follow-up: persistent Store layout is frozen and authoritative; conflicting Core storageLayout or Store-legacy scope is rejected', async () => {
  const fx = await legacyFixture();
  const other = await mkdtemp(path.join(os.tmpdir(), 'mc-other-layout-'));
  try {
    const stateDir = path.join(fx.root, 'active');
    await mkdir(stateDir, { recursive: true });
    const stateFile = path.join(stateDir, 'state.json');
    const store = await JsonFileStore.open(stateFile, { layout: fx.layout });
    assert.deepEqual(store.storageLayout, fx.layout);
    assert.equal(Object.isFrozen(store.storageLayout), true);
    assert.equal(Object.isFrozen(store.storageLayout.legacyArchivePaths), true);
    assert.throws(() => { (store.storageLayout as unknown as { activeDir: string }).activeDir = 'elsewhere'; }, TypeError);
    const otherLayout = resolveStorageLayout({ JJ_STORAGE_ROOT: other });
    const scope = resolveManagedArtifactScope(stateFile, { JJ_STORAGE_ROOT: fx.root });
    const badScope = { ...scope, backupDir: path.join(fx.layout.legacyArchiveRoot, 'backup') };
    assert.throws(() => new MemoryCore({ store, managedArtifactScope: badScope, storageLayout: otherLayout }), /storageLayout must match/i);
    assert.throws(() => new MemoryCore({ store, managedArtifactScope: scope, storageLayout: otherLayout }), /storageLayout must match/i);
    assert.throws(() => new MemoryCore({ store, managedArtifactScope: badScope }), /legacy archive/i);
    assert.doesNotThrow(() => new MemoryCore({ store, managedArtifactScope: scope }));
    assert.doesNotThrow(() => new MemoryCore({ store, managedArtifactScope: scope, storageLayout: fx.layout }));
    const wrongArchive = new ConversationArchive(path.join(fx.legacyRoot, 'conversation-archive.jsonl'), otherLayout);
    assert.throws(() => new MemoryCore({ store, managedArtifactScope: scope, archive: wrongArchive }), /ConversationArchive storageLayout must match/i);
    const matchingArchive = new ConversationArchive(path.join(fx.root, 'active', 'conversation-archive.jsonl'), fx.layout);
    assert.doesNotThrow(() => new MemoryCore({ store, managedArtifactScope: scope, archive: matchingArchive }));
    assert.deepEqual(await snapshotTree(fx.legacyRoot), fx.before);
  } finally {
    await rm(fx.base, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});

test('P0-B final follow-up: openMemoryCore rejects conflicting layout options before opening or creating the state file', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-open-memory-layout-'));
  const other = await mkdtemp(path.join(os.tmpdir(), 'mc-open-other-layout-'));
  try {
    const a = resolveStorageLayout({ JJ_STORAGE_ROOT: root });
    const b = resolveStorageLayout({ JJ_STORAGE_ROOT: other });
    const stateFile = path.join(root, 'active', 'state.json');
    await mkdir(path.dirname(stateFile), { recursive: true });
    await assert.rejects(openMemoryCore(stateFile, { layout: a, storageLayout: b }), /conflicting layout and storageLayout/i);
    assert.equal(existsSync(stateFile), false);
    assert.deepEqual(await readdir(path.dirname(stateFile)), []);
    const layoutOnly = await openMemoryCore(stateFile, { layout: a });
    assert.equal(existsSync(stateFile), true);
    assert.deepEqual((layoutOnly as unknown as { storageLayout: unknown }).storageLayout, a);
    const storageLayoutOnly = await openMemoryCore(stateFile, { storageLayout: a });
    assert.deepEqual((storageLayoutOnly as unknown as { storageLayout: unknown }).storageLayout, a);
    const matchingPair = await openMemoryCore(stateFile, { layout: a, storageLayout: a });
    assert.deepEqual((matchingPair as unknown as { storageLayout: unknown }).storageLayout, a);
    const omitted = await openMemoryCore(stateFile);
    assert.deepEqual((omitted as unknown as { storageLayout: unknown }).storageLayout, resolveStorageLayout());
    const reopened = await openMemoryCore(stateFile);
    assert.ok(reopened);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});
