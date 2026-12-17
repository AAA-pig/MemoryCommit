import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REQUIRED_STORAGE_LAYERS,
  StorageRegistry,
  StorageRegistryError,
  computeSaltedContentHash,
  createCoreStorageRegistry,
} from '../../index.js';
import { makeCore, seedTwoDayFact } from '../helpers.js';

const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...walkTs(path));
    else if (path.endsWith('.ts')) out.push(path);
  }
  return out;
}

test('registry guard: every StorageLayer implementation lives in storage-layers.ts and is registered', () => {
  const implementations = walkTs(join(projectRoot, 'src')).filter((file) =>
    /implements\s+StorageLayer\b/.test(readFileSync(file, 'utf8')),
  );
  assert.deepEqual(implementations.map((f) => basename(f)), ['storage-layers.ts']);
  const text = readFileSync(join(projectRoot, 'src', 'core', 'store', 'storage-layers.ts'), 'utf8');
  assert.match(text, /registry\.register\(/);
  assert.match(text, /registry\.requireRegistered\(REQUIRED_STORAGE_LAYERS\)/);

  const core = makeCore();
  const registry = createCoreStorageRegistry(core.store);
  registry.requireRegistered(REQUIRED_STORAGE_LAYERS);
  for (const layer of registry.list()) {
    assert.equal(typeof layer.purgeByIds, 'function', layer.name);
    assert.equal(typeof layer.countResidualHashes, 'function', layer.name);
    assert.ok(layer.layerKind.length > 0);
  }
});

test('registry guard: unregistered or non-purgeable storage is rejected', () => {
  const registry = new StorageRegistry();
  assert.throws(() => registry.requireRegistered(['primary-state']), StorageRegistryError);
  assert.throws(
    () => registry.register({ name: 'broken', layerKind: 'cache' } as never),
    StorageRegistryError,
  );
  const valid = {
    name: 'tmp',
    layerKind: 'cache' as const,
    purgeByIds: async () => ({ layerName: 'tmp', purgedCount: 0, residualMatches: 0 }),
    countResidualHashes: async () => 0,
  };
  registry.register(valid);
  assert.throws(() => registry.register(valid), StorageRegistryError);
});

test('registry guard: registered layers collectively purge and report zero residue', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const state = core.readState();
  const item = state.items[seeded.receipt.itemId as string];
  assert.ok(item);
  const hash = computeSaltedContentHash(item.content, state.salt);
  const registry = createCoreStorageRegistry(core.store);
  const reports = await registry.purgeByIds([item.id, ...item.supportingSourceIds], [hash]);
  assert.ok(reports.every((r) => r.residualMatches === 0));
  assert.equal(await registry.countResidualHashes([hash]), 0);
  assert.equal(Object.keys(core.readState().items).length, 0);
});
