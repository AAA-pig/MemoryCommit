import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, utimesSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { addSource } from '../helpers.js';
import {
  LegacyArchiveReadOnlyError,
  StoragePathNotWritableError,
  assertActiveStoragePath,
  assertWritableStoragePath,
  classifyStorageRole,
  isPathUnder,
  resolveStorageLayout,
  normalizeForFingerprint,
  computeSaltedContentHash,
  subjectTopicKey,
  generateFingerprintSalt,
  canonicalJson,
  computeSnapshotDigest,
  computeSourceStateDigest,
  verifySnapshotCas,
  makeTombstoneFromContent,
  checkTombstones,
  isTombstoneActive,
  TombstoneReplayGate,
  ReplayGateError,
  JsonFileStore,
  ColdClueGraphUnavailableError,
  openMemoryCore,
  InMemoryStore,
  createEmptyCoreState,
} from '../../index.js';

test('layout: active and legacy archive roles are resolved and legacy writes are blocked', () => {
  const layout = resolveStorageLayout({});
  const root = layout.rootDir;
  assert.equal(layout.activeDir, join(root, 'active'));
  assert.equal(layout.legacyArchiveRoot, join(root, 'legacy-archive'));
  assert.equal(classifyStorageRole(join(root, 'active', 'state.json'), layout), 'active');
  assert.equal(classifyStorageRole(join(root, 'legacy-archive', 'jingjing-memory', 'ledger.db'), layout), 'legacy-archive');
  assert.equal(classifyStorageRole(join(root, 'legacy-archiveX', 'evil.txt'), layout), 'unknown');
  assert.equal(classifyStorageRole(join(root, 'active', '..', 'legacy-archive', 'x'), layout), 'legacy-archive');
  assert.throws(() => assertWritableStoragePath(join(root, 'legacy-archive', 'x'), layout), LegacyArchiveReadOnlyError);
  const activeState = join(root, 'active', 'state.json');
  assert.equal(assertWritableStoragePath(activeState, layout), activeState);
  assert.throws(() => assertActiveStoragePath(join(root, 'elsewhere', 'x'), layout), StoragePathNotWritableError);
  assert.equal(isPathUnder(join('D:\\a', 'b'), 'D:\\a'), true);
  assert.equal(isPathUnder(join('D:\\a', '..', 'ab'), 'D:\\a'), false);
  if (process.platform !== 'win32') {
    const posixRoot = '/tmp/mc-layout-posix-regression';
    const posixLayout = resolveStorageLayout({ JJ_STORAGE_ROOT: posixRoot });
    assert.equal(posixLayout.activeDir, join(posixRoot, 'active'));
    assert.equal(classifyStorageRole(join(posixRoot, 'active', 'state.json'), posixLayout), 'active');
    assert.equal(classifyStorageRole(join(posixRoot, 'legacy-archive', 'ledger.db'), posixLayout), 'legacy-archive');
  }
});

test('layout: env overrides rebuild the derived active and archive paths', () => {
  const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: 'E:\\mem' });
  assert.equal(layout.activeDir, join('E:\\mem', 'active'));
  assert.equal(layout.legacyArchivePaths.snapshots, join('E:\\mem', 'legacy-archive', 'snapshots'));
  const custom = resolveStorageLayout({ JJ_STORAGE_ROOT: 'E:\\mem', JJ_ACTIVE_DIR: 'F:\\active' });
  assert.equal(custom.activeDir, 'F:\\active');
});

test('fingerprint: normalization and salt make stable but non-reversible content fingerprints', () => {
  assert.equal(normalizeForFingerprint('  Hello,   WORLD!! '), 'hello world');
  const salt = 'salt-1';
  assert.equal(computeSaltedContentHash('Hello, world!', salt), computeSaltedContentHash('hello world', salt));
  assert.notEqual(computeSaltedContentHash('hello world', salt), computeSaltedContentHash('hello world', 'salt-2'));
  assert.notEqual(computeSaltedContentHash('hello world', salt), 'hello world');
  assert.equal(computeSaltedContentHash('hello world', salt).length, 64);
  assert.equal(subjectTopicKey(' User ', ' Food '), subjectTopicKey('user', 'food'));
  assert.equal(generateFingerprintSalt().length, 64);
  assert.notEqual(generateFingerprintSalt(), generateFingerprintSalt());
});

test('cas: canonical JSON and snapshot hash helpers are order-independent', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, 3] }), '{"a":[2,3],"b":1}');
  assert.equal(computeSnapshotDigest({ b: 1, a: 2 }), computeSnapshotDigest({ a: 2, b: 1 }));
  assert.notEqual(computeSnapshotDigest({ a: 2 }), computeSnapshotDigest({ a: 3 }));
  assert.equal(
    computeSourceStateDigest({ b: 'active', a: 'purged' }),
    computeSourceStateDigest({ a: 'purged', b: 'active' }),
  );
  assert.equal(verifySnapshotCas('a', 'a'), true);
  assert.equal(verifySnapshotCas('a', 'b'), false);
});

test('tombstone: same hash is TOMBSTONE_HIT, same slot paraphrase is BLOCKED_RESURRECTION', () => {
  const tomb = makeTombstoneFromContent({
    tombstoneId: 't1',
    content: '用户养了一只猫',
    salt: 'salt',
    originReason: 'user_denial',
    createdAtUtc: '2026-01-01T00:00:00.000Z',
    retainUntilUtc: '9999-12-31T23:59:59.999Z',
    subject: 'user',
    topicSlot: 'pet',
  });
  assert.equal(isTombstoneActive(tomb, '2026-06-01T00:00:00.000Z'), true);

  const exact = checkTombstones(
    { subject: 'user', topicSlot: 'pet', content: '用户养了一只猫' },
    [tomb],
    [],
    { salt: 'salt' },
  );
  assert.equal(exact.blocked, true);
  assert.equal(exact.reasonCode, 'TOMBSTONE_HIT');

  const paraphrase = checkTombstones(
    { subject: 'user', topicSlot: 'pet', content: '家里有毛茸茸的小动物' },
    [tomb],
    [],
    { salt: 'salt' },
  );
  assert.equal(paraphrase.blocked, true);
  assert.equal(paraphrase.reasonCode, 'BLOCKED_RESURRECTION');
  assert.equal(paraphrase.auditEvent, 'blocked_resurrection');

  const fresh = checkTombstones(
    { subject: 'user', topicSlot: 'pet', content: '家里有毛茸茸的小动物', freshExplicitUserRestatement: true },
    [tomb],
    [],
    { salt: 'salt' },
  );
  assert.equal(fresh.blocked, true);
  assert.equal(fresh.routeToOwnerConfirmation, true);
  assert.ok(fresh.ownerPrompt && !fresh.ownerPrompt.includes('猫'));
});

test('tombstone: expired tombstones no longer block; active suppressions still do', () => {
  const tomb = makeTombstoneFromContent({
    tombstoneId: 't1',
    content: 'old fact',
    salt: 'salt',
    originReason: 'user_denial',
    createdAtUtc: '2025-01-01T00:00:00.000Z',
    retainUntilUtc: '2025-02-01T00:00:00.000Z',
  });
  assert.equal(
    checkTombstones({ subject: 'user', topicSlot: 'x', content: 'old fact' }, [tomb], [], {
      salt: 'salt',
      nowUtc: '2025-03-01T00:00:00.000Z',
    }).blocked,
    false,
  );
  const suppression = {
    suppressionId: 's1',
    scope: 'subject_topic' as const,
    subject: 'user',
    topicSlot: 'pet',
    originReason: 'suppressed_topic' as const,
    createdAtUtc: '2025-01-01T00:00:00.000Z',
    active: true,
  };
  assert.equal(
    checkTombstones({ subject: 'user', topicSlot: 'pet', content: 'anything' }, [], [suppression], { salt: 'salt' })
      .blocked,
    true,
  );
});

test('replay gate: writes are blocked until tombstones have been replayed', () => {
  const gate = new TombstoneReplayGate();
  assert.throws(() => gate.assertReplayComplete(), ReplayGateError);
  gate.markReplayComplete();
  assert.doesNotThrow(() => gate.assertReplayComplete());
  gate.beginReplay();
  assert.throws(() => gate.assertReplayComplete());
});

test('JsonFileStore: transactions persist atomically and a failed transaction leaves no partial write', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.test-tmp-'));
  try {
    const file = join(dir, 'state.json');
    const store = await JsonFileStore.open(file);
    await store.transact((draft) => {
      draft.meta.hello = 'world';
    });
    await assert.rejects(
      store.transact((draft) => {
        draft.meta.hello = 'partial';
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal(store.read().meta.hello, 'world');
    const reopened = await JsonFileStore.open(file);
    assert.equal(reopened.read().meta.hello, 'world');
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { meta: Record<string, string> };
    assert.equal(parsed.meta.hello, 'world');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('InMemoryStore: a thrown transaction leaves state untouched', async () => {
  const store = new InMemoryStore(createEmptyCoreState('fixed-salt'));
  await assert.rejects(
    store.transact((draft) => {
      draft.meta.changed = 'yes';
      throw new Error('nope');
    }),
  );
  assert.equal(store.read().meta.changed, undefined);
  assert.equal(store.read().salt, 'fixed-salt');
});

test('layout: JJ_MEMORY_DIR no longer hijacks the legacy archive path', () => {
  const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: 'E:\\mem', JJ_MEMORY_DIR: 'E:\\other' });
  assert.equal(layout.legacyArchivePaths.jingjingMemory, join('E:\\mem', 'legacy-archive', 'jingjing-memory'));
  const override = resolveStorageLayout({ JJ_STORAGE_ROOT: 'E:\\mem', JJ_LEGACY_JINGJING_DIR: 'E:\\old' });
  assert.equal(override.legacyArchivePaths.jingjingMemory, 'E:\\old');
});


test('JsonFileStore: 2000 items + clue graph transactions stay bounded and the cold graph is split off', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.test-tmp-'));
  try {
    const file = join(dir, 'state.json');
    const store = await JsonFileStore.open(file);
    await store.transact((draft) => {
      for (let i = 0; i < 2000; i += 1) {
        draft.items[`item-${i}`] = {
          id: `item-${i}`, namespace: 'user_memory', kind: 'fact', status: 'active',
          subject: 'user', topicSlot: `perf.${i % 10}`, content: `bounded performance content ${i}`,
          disclosure: 'D1', evidenceSpans: [], supportingSourceIds: [], distinctDayCount: 1,
          corePinned: false, createdAtUtc: '2026-12-01T00:00:00.000Z', updatedAtUtc: '2026-12-01T00:00:00.000Z',
        };
      }
      draft.legacyClueGraph = {
        clues: [{ id: 'clue-1', content: 'bounded clue' }],
        memoryClues: [{ clueId: 'clue-1', itemId: 'item-0', weight: 1 }],
        links: [],
      } as never;
    });
    const started = Date.now();
    await store.transact((draft) => {
      draft.meta['perf-touch'] = '1';
      draft.accessLog.push({ itemId: 'item-0', kind: 'search', timestampUtc: '2026-12-01T00:00:00.000Z', seq: 1 } as never);
      draft.eventSeq += 1;
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3000, `hot transaction too slow: ${elapsed}ms`);
    const main = await readFile(file, 'utf8');
    assert.equal(main.includes('"legacyClueGraph":'), false);
    assert.match(main, /"legacyClueGraphRef"/);
    const reopened = await JsonFileStore.open(file);
    assert.equal(reopened.read().legacyClueGraph?.clues.length, 1);
    assert.equal((store as unknown as { lastMtimeMs: number }).lastMtimeMs > 0, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('JsonFileStore: a crash after temp fsync and before rename leaves the previous state intact', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.test-tmp-'));
  try {
    const file = join(dir, 'state.json');
    let crash = false;
    const store = await JsonFileStore.open(file, { beforeRename: () => { if (crash) throw new Error('simulated crash before rename'); } });
    await store.transact((draft) => { draft.meta.version = 'old'; });
    crash = true;
    await assert.rejects(store.transact((draft) => { draft.meta.version = 'new'; }), /simulated crash before rename/);
    assert.equal(store.read().meta.version, 'old');
    const reopened = await JsonFileStore.open(file);
    assert.equal(reopened.read().meta.version, 'old');
    crash = false;
    await store.transact((draft) => { draft.meta.version = 'recovered'; });
    assert.equal((await JsonFileStore.open(file)).read().meta.version, 'recovered');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test('Cold clue graph sidecar: missing or corrupt file gives path+digest+recovery and keeps hot file unchanged', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.test-tmp-'));
  try {
    const file = join(dir, 'state.json');
    const store = await JsonFileStore.open(file);
    await store.transact((draft) => {
      draft.legacyClueGraph = { clues: [{ id: 'c1', content: 'clue' }], memoryClues: [], links: [] };
    });
    const raw = await readFile(file, 'utf8');
    const digest = JSON.parse(raw).legacyClueGraphRef as string;
    const sidecar = join(dir, `state.json.clue-${digest}.json`);
    const before = await readFile(file);
    await rm(sidecar);
    await assert.rejects(JsonFileStore.open(file), (error: unknown) => {
      assert.ok(error instanceof ColdClueGraphUnavailableError);
      assert.ok(error.message.includes(sidecar));
      assert.ok(error.message.includes(digest));
      assert.match(error.message, /importBackup/);
      assert.match(error.message, /JSONL export/);
      return true;
    });
    assert.deepEqual(await readFile(file), before);
    await writeFile(sidecar, '{"tampered":true}', 'utf8');
    await assert.rejects(JsonFileStore.open(file), ColdClueGraphUnavailableError);
    assert.deepEqual(await readFile(file), before);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Cold clue graph cleanup: old sidecars survive 60s grace, current always remains', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.test-tmp-'));
  try {
    const file = join(dir, 'state.json');
    const store = await JsonFileStore.open(file);
    const graph = (tag: string) => ({ clues: [{ id: 'c-' + tag, content: tag }], memoryClues: [], links: [] });
    const ref = async () => JSON.parse(await readFile(file, 'utf8')).legacyClueGraphRef as string;
    const pathOf = (d: string) => join(dir, `state.json.clue-${d}.json`);
    await store.transact((d) => { d.legacyClueGraph = graph('A'); });
    const a = await ref(); const ap = pathOf(a);
    const old = new Date(Date.now() - 120_000); utimesSync(ap, old, old);
    await store.transact((d) => { d.legacyClueGraph = graph('B'); });
    const b = await ref(); const bp = pathOf(b);
    assert.equal(existsSync(ap), false); assert.equal(existsSync(bp), true);
    await store.transact((d) => { d.legacyClueGraph = graph('C'); });
    const c = await ref(); const cp = pathOf(c);
    assert.equal(existsSync(bp), true); assert.equal(existsSync(cp), true);
    utimesSync(bp, old, old); utimesSync(cp, old, old);
    await store.transact((d) => { d.legacyClueGraph = graph('D'); });
    const dn = await ref(); const dp = pathOf(dn);
    assert.equal(existsSync(bp), false); assert.equal(existsSync(cp), false); assert.equal(existsSync(dp), true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('JsonFileStore live scale: 900 hot items + 60 sources + 300KB migrationReports and clue graph split on addSource hydrate deepEqual', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.test-tmp-'));
  try {
    const file = join(dir, 'state.json');
    const state = createEmptyCoreState('scale-salt');
    const at = '2026-12-01T00:00:00.000Z';
    state.eventSeq = 123456;
    for (let i = 0; i < 60; i += 1) {
      const sid = 'hot-src-' + i;
      state.sources[sid] = { id: sid, sessionId: 'scale', speaker: 'user', audience: ['owner'],
        rawText: 'hot source text ' + i + '.', frame: 'literal', isRoleplaySegment: false,
        validTimeUtc: at, timeQuality: 'exact', recordedAtUtc: at, provenance: 'live' };
    }
    for (let i = 0; i < 900; i += 1) {
      const id = 'hot-item-' + i;
      const sid = 'hot-src-' + (i % 60);
      const content = ('hot memory content ' + i + ' ').padEnd(305, 'x');
      const span = { sourceId: sid, startOffset: 0, endOffset: content.length, quotedText: content };
      state.items[id] = { id, namespace: 'user_memory', kind: 'fact', status: 'active', subject: 'user',
        topicSlot: 'hot.' + (i % 20), content, disclosure: 'D1', evidenceSpans: [span, span],
        supportingSourceIds: [sid], distinctDayCount: 1, corePinned: false,
        createdAtUtc: at, updatedAtUtc: at, importanceHint: 0.5, createdSeq: i, lastAccessSeq: i };
    }
    state.migrationReports['scale-report'] = { migrationRunId: 'scale-report', tzAssumption: 'UTC',
      startedAtUtc: at, completedAtUtc: at, tableCounts: [], totalLegacyCount: 0, totalAccountedCount: 0,
      unaccountedCount: 0, primaryKeyMap: {}, contentChecksumMap: { blob: 'a'.repeat(300000) },
      excludedOrDowngraded: [], tombstoneReplaySummary: { replayedAtUtc: at, tombstonesApplied: 0,
        suppressionsApplied: 0, appliedBeforeImport: false } } as never;
    state.legacyClueGraph = {
      clues: Array.from({ length: 1500 }, (_, i) => ({ id: 'clue-' + i, content: 'clue content ' + i })),
      memoryClues: Array.from({ length: 4000 }, (_, i) => ({ clueId: 'clue-' + (i % 1500), itemId: 'item-' + i, weight: 1 })),
      links: Array.from({ length: 15000 }, (_, i) => ({ fromItemId: 'item-' + (i % 4000), toItemId: 'item-' + ((i + 1) % 4000), concept: 'concept-' + (i % 300), strength: 1 })),
    };
    assert.equal(Object.keys(state.sources).length, 60);
    assert.equal(Object.keys(state.items).length, 900);
    assert.ok(Object.values(state.items).every((it) => it.evidenceSpans.length > 0));
    await writeFile(file, JSON.stringify(state), 'utf8');
    const beforeSize = (await stat(file)).size;
    const core = await openMemoryCore(file);
    await addSource(core, { rawText: 'one unrelated hot write' });
    const after = await readFile(file, 'utf8');
    assert.equal(after.includes('"legacyClueGraph"'), false);
    assert.equal(after.includes('"legacyClueGraphRef"'), true);
    const digest = JSON.parse(after).legacyClueGraphRef as string;
    const sidecar = join(dir, `state.json.clue-${digest}.json`);
    const bytes = await readFile(sidecar);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), digest);
    const afterSize = (await stat(file)).size;
    const ratio = afterSize / beforeSize;
    assert.ok(ratio >= 0.4 && ratio <= 0.6, `hot/before ratio out of 40–60%: ${ratio}`);
    assert.ok(afterSize >= 1_800_000 && afterSize <= 2_100_000, `hot file is not around 2MB: ${afterSize}`);
    const reopened = await openMemoryCore(file);
    assert.deepEqual(reopened.readState().legacyClueGraph, state.legacyClueGraph);
    console.log('live-scale hot size before=' + beforeSize + ' after=' + afterSize + ' ratio=' + ratio.toFixed(4) + ' sidecar=' + sidecar);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
