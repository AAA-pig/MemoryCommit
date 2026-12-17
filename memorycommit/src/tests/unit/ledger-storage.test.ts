import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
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
  InMemoryStore,
  createEmptyCoreState,
} from '../../index.js';

test('layout: active and legacy archive roles are resolved and legacy writes are blocked', () => {
  const layout = resolveStorageLayout({});
  assert.equal(layout.activeDir, 'D:\\jingjingMemory\\active');
  assert.equal(layout.legacyArchiveRoot, 'D:\\jingjingMemory\\legacy-archive');
  assert.equal(classifyStorageRole('D:\\jingjingMemory\\active\\state.json', layout), 'active');
  assert.equal(classifyStorageRole('D:\\jingjingMemory\\legacy-archive\\jingjing-memory\\ledger.db', layout), 'legacy-archive');
  assert.equal(classifyStorageRole('D:\\jingjingMemory\\legacy-archiveX\\evil.txt', layout), 'unknown');
  assert.equal(classifyStorageRole('D:/jingjingMemory/active/../legacy-archive/x', layout), 'legacy-archive');
  assert.throws(() => assertWritableStoragePath('D:\\jingjingMemory\\legacy-archive\\x', layout), LegacyArchiveReadOnlyError);
  assert.equal(assertWritableStoragePath('D:\\jingjingMemory\\active\\state.json', layout), 'D:\\jingjingMemory\\active\\state.json');
  assert.throws(() => assertActiveStoragePath('D:\\elsewhere\\x', layout), StoragePathNotWritableError);
  assert.equal(isPathUnder('D:\\a\\b', 'D:\\a'), true);
  assert.equal(isPathUnder('D:\\ab', 'D:\\a'), false);
});

test('layout: env overrides rebuild the derived active and archive paths', () => {
  const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: 'E:\\mem' });
  assert.equal(layout.activeDir, 'E:\\mem\\active');
  assert.equal(layout.legacyArchivePaths.snapshots, 'E:\\mem\\legacy-archive\\snapshots');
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
  assert.equal(layout.legacyArchivePaths.jingjingMemory, 'E:\\mem\\legacy-archive\\jingjing-memory');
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
