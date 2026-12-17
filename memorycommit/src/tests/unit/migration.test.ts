import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  classifyLegacyRecord,
  normalizeLegacyTime,
  prepareLegacyImport,
  applyLegacyImportToState,
  verifyAuditReport,
  contentChecksum,
  openLegacyArchiveReadOnly,
  assertLegacyArchivePath,
  computeSaltedContentHash,
  resolveStorageLayout,
} from '../../index.js';
import type { LegacyRecord, LegacyImportRow, LegacyImportOptions } from '../../index.js';
import { makeCore } from '../helpers.js';

const base: LegacyRecord = {
  legacyId: 'l1',
  legacyTable: 'memories',
  content: 'user likes apples',
  origin: 'chat',
  speaker: 'user',
  subject: 'user',
  frame: 'literal',
  validTimeUtc: '2026-01-01T03:04:05.000Z',
  timeQuality: 'exact',
  hasSourceAnchor: true,
  evidenceSpanValid: true,
  highImpact: false,
};

function cls(over: Partial<LegacyRecord>) {
  return classifyLegacyRecord({ ...base, ...over });
}

test('time-normalizer: explicit offset stays UTC exact, local time uses tzAssumption, missing stays unknown', () => {
  const explicit = normalizeLegacyTime('2026-01-02T03:04:05Z', { tzAssumption: 'Asia/Shanghai' });
  assert.equal(explicit.validTimeUtc, '2026-01-02T03:04:05.000Z');
  assert.equal(explicit.timeQuality, 'exact');

  const local = normalizeLegacyTime('2026-01-02 03:04:05', { tzAssumption: 'Asia/Shanghai' });
  assert.equal(local.validTimeUtc, '2026-01-01T19:04:05.000Z');
  assert.equal(local.timeQuality, 'exact');
  assert.equal(local.tzAssumption, 'Asia/Shanghai');

  const dateOnly = normalizeLegacyTime('2026-01-02', { tzAssumption: 'Asia/Shanghai' });
  assert.equal(dateOnly.validTimeUtc, '2026-01-01T16:00:00.000Z');
  assert.equal(dateOnly.timeQuality, 'approximate');

  for (const missing of [null, undefined, '', '   ']) {
    const r = normalizeLegacyTime(missing, { tzAssumption: 'Asia/Shanghai' });
    assert.equal(r.validTimeUtc, null);
    assert.equal(r.timeQuality, 'unknown');
  }
  assert.equal(normalizeLegacyTime('not a date', { tzAssumption: 'UTC' }).timeQuality, 'unknown');
  assert.equal(normalizeLegacyTime('2026-02-30 10:00:00', { tzAssumption: 'UTC' }).validTimeUtc, null);
  assert.throws(() => normalizeLegacyTime('2026-01-01', { tzAssumption: 'Not/AZone' }));
  const epoch = normalizeLegacyTime(1767312000, { tzAssumption: 'UTC' });
  assert.equal(epoch.validTimeUtc, new Date(1767312000 * 1000).toISOString());
});

test('classifier: L-A..L-H deterministic classification and restrictive-wins ordering', () => {
  assert.equal(cls({}).assignedClass, 'L-A');
  assert.equal(cls({}).targetStatus, 'candidate');

  const b = cls({ hasSourceAnchor: false });
  assert.equal(b.assignedClass, 'L-B');
  assert.equal(b.flags.legacyUnanchored, true);
  assert.equal(b.reasonCode, 'LEGACY_UNANCHORED');

  const c = cls({ validTimeUtc: null, timeQuality: 'unknown' });
  assert.equal(c.assignedClass, 'L-C');
  assert.equal(c.flags.timeUnknown, true);

  const d = cls({ speaker: null });
  assert.equal(d.assignedClass, 'L-D');
  assert.equal(d.kindOverride, 'experience');

  const e = cls({ conflict: true });
  assert.equal(e.assignedClass, 'L-E');
  assert.equal(e.targetStatus, 'contested');

  const f = cls({ frame: 'joke' });
  assert.equal(f.assignedClass, 'L-F');
  assert.equal(f.targetStatus, 'quarantined');

  const g = cls({ origin: null });
  assert.equal(g.assignedClass, 'L-G');
  assert.equal(g.flags.unknownOrigin, true);
  assert.equal(g.targetStatus, 'candidate');
  assert.equal(cls({ origin: null, highImpact: true }).targetStatus, 'quarantined');

  const h = cls({ isMachineSummary: true });
  assert.equal(h.assignedClass, 'L-H');
  assert.equal(h.isMemoryItem, false);

  const strict = cls({ frame: 'joke', conflict: true });
  assert.equal(strict.assignedClass, 'L-F');
  assert.deepEqual(strict.matchedClasses.slice(0, 2), ['L-F', 'L-E']);
  const strict2 = cls({ hasSourceAnchor: false, validTimeUtc: null, timeQuality: 'unknown' });
  assert.equal(strict2.assignedClass, 'L-C');
  assert.ok(strict2.matchedClasses.includes('L-B'));
});

function spanFor(text: string, quoted: string) {
  const startOffset = text.indexOf(quoted);
  return { sourceId: 'legacy-src-1', startOffset, endOffset: startOffset + quoted.length, quotedText: quoted };
}

function sampleRows(): LegacyImportRow[] {
  const anchorText = 'I like apples very much.';
  return [
    {
      ...base,
      legacyId: 'deny1',
      legacyTable: 'user_denial',
      content: '用户养了猫',
      subject: 'user',
      topicSlot: 'pet',
      denial: true,
      hasSourceAnchor: false,
    } as LegacyImportRow,
    {
      ...base,
      legacyId: 'hit1',
      legacyTable: 'memories',
      content: '用户养了一只猫',
      subject: 'user',
      topicSlot: 'pet',
      hasSourceAnchor: false,
      origin: 'chat',
    } as LegacyImportRow,
    {
      ...base,
      legacyId: 'a1',
      legacyTable: 'memories',
      content: 'user likes apples',
      candidateKind: 'fact',
      sourceText: anchorText,
      evidenceSpan: spanFor(anchorText, 'like apples'),
    } as LegacyImportRow,
    {
      ...base,
      legacyId: 'b1',
      legacyTable: 'memories',
      content: 'maybe user likes pears',
      hasSourceAnchor: false,
      topicSlot: 'preference.fruit',
    } as LegacyImportRow,
    {
      ...base,
      legacyId: 'c1',
      legacyTable: 'memories',
      content: 'time is fuzzy',
      validTimeUtc: null,
      rawValidTime: null,
      topicSlot: 'general',
    } as LegacyImportRow,
    {
      ...base,
      legacyId: 'd1',
      legacyTable: 'memories',
      content: 'someone said something',
      speaker: null,
      topicSlot: 'general2',
    } as LegacyImportRow,
    {
      ...base,
      legacyId: 'f1',
      legacyTable: 'memories',
      content: 'I was joking about being an alien',
      frame: 'joke',
      topicSlot: 'joke',
    } as LegacyImportRow,
    {
      ...base,
      legacyId: 'h1',
      legacyTable: 'memories',
      content: 'auto summary of everything',
      isMachineSummary: true,
      topicSlot: 'summary',
    } as LegacyImportRow,
  ];
}

test('importer: tombstones first, L-A..L-H accounted for, audit report balances with zero unaccounted', () => {
  const opts: LegacyImportOptions = {
    migrationRunId: 'run-1',
    tzAssumption: 'Asia/Shanghai',
    startedAtUtc: '2026-02-01T00:00:00.000Z',
    completedAtUtc: '2026-02-01T00:00:01.000Z',
    salt: 'salt-1',
  };
  const plan = prepareLegacyImport(sampleRows(), opts);
  assert.equal(plan.tombstones.length, 1);
  assert.equal(plan.report.tombstoneReplaySummary.appliedBeforeImport, true);
  assert.equal(plan.report.unaccountedCount, 0);
  assert.deepEqual(verifyAuditReport(plan.report), []);
  const legacyTotal = sampleRows().length;
  assert.equal(plan.report.totalLegacyCount, legacyTotal);
  assert.equal(plan.report.tableCounts.reduce((n, t) => n + t.legacyCount, 0), legacyTotal);

  const ids = plan.items.map((i) => i.id);
  assert.ok(ids.includes('legacy-item:run-1:a1'));
  assert.ok(ids.includes('legacy-item:run-1:b1'));
  assert.ok(ids.includes('legacy-item:run-1:c1'));
  assert.ok(ids.includes('legacy-item:run-1:d1'));
  assert.ok(ids.includes('legacy-item:run-1:f1'));
  assert.equal(ids.includes('legacy-item:run-1:h1'), false);
  assert.equal(ids.includes('legacy-item:run-1:hit1'), false);
  assert.ok(plan.summaryViews.some((v) => v.summaryViewId === 'legacy-summary:run-1:h1'));
  assert.equal(plan.report.primaryKeyMap.a1, 'legacy-item:run-1:a1');
  assert.equal(plan.report.contentChecksumMap.a1, contentChecksum('user likes apples'));

  const hit = plan.excludedOrDowngraded.find((e) => e.legacyId === 'hit1');
  assert.equal(hit?.reasonCode, 'BLOCKED_RESURRECTION');
  assert.ok(plan.report.excludedOrDowngraded.some((e) => e.legacyId === 'f1' && e.reasonCode === 'LEGACY_FRAME_QUARANTINED'));

  const a1 = plan.items.find((i) => i.id === 'legacy-item:run-1:a1');
  assert.equal(a1?.evidenceSpans.length, 1);
  assert.equal(plan.sources.length, 1);
  const b1 = plan.items.find((i) => i.id === 'legacy-item:run-1:b1');
  assert.equal(b1?.legacyUnanchored, true);
  const c1 = plan.items.find((i) => i.id === 'legacy-item:run-1:c1');
  assert.equal(c1?.timeQuality, 'unknown');
  const d1 = plan.items.find((i) => i.id === 'legacy-item:run-1:d1');
  assert.equal(d1?.subject, 'unknown');
  assert.equal(d1?.kind, 'experience');
  const f1 = plan.items.find((i) => i.id === 'legacy-item:run-1:f1');
  assert.equal(f1?.status, 'quarantined');
});

test('importer: applying twice with the same migrationRunId is idempotent and leaves identical state', async () => {
  const core = makeCore();
  const plan = prepareLegacyImport(sampleRows(), {
    migrationRunId: 'run-idem',
    tzAssumption: 'Asia/Shanghai',
    startedAtUtc: '2026-02-01T00:00:00.000Z',
    completedAtUtc: '2026-02-01T00:00:01.000Z',
    salt: core.readState().salt,
  });
  const first = await core.applyLegacyImport(plan);
  assert.equal(first.applied, true);
  const state = core.readState();
  assert.equal(state.tombstones.length, 1);
  assert.ok(Object.values(state.items).some((i) => i.id === 'legacy-item:run-idem:a1'));
  assert.ok(Object.values(state.legacySummaryViews).length >= 1);
  const before = JSON.stringify(state);
  const second = await core.applyLegacyImport(plan);
  assert.equal(second.applied, false);
  assert.equal(JSON.stringify(core.readState()), before);
});

test('importer: existing tombstones block imported content too (tombstone replay first)', () => {
  const opt: LegacyImportOptions = {
    migrationRunId: 'run-existing',
    tzAssumption: 'UTC',
    startedAtUtc: '2026-02-01T00:00:00.000Z',
    completedAtUtc: '2026-02-01T00:00:01.000Z',
    salt: 'salt-x',
  };
  const tombstone = {
    tombstoneId: 'prior-tomb',
    scope: 'item' as const,
    saltedContentHash: undefined,
    originReason: 'user_purge' as const,
    createdAtUtc: '2026-01-01T00:00:00.000Z',
    retainUntilUtc: '9999-12-31T23:59:59.999Z',
  };
  const plan = prepareLegacyImport(
    [{ ...base, legacyId: 'blocked', content: 'blocked content', topicSlot: 't', hasSourceAnchor: false } as LegacyImportRow],
    { ...opt, existingTombstones: [{ ...tombstone, saltedContentHash: computeSaltedContentHash('blocked content', 'salt-x') }] },
  );
  assert.equal(plan.items.length, 0);
  assert.equal(plan.excludedOrDowngraded[0]?.reasonCode, 'TOMBSTONE_HIT');
});


test('legacy reader: opens only legacy archive paths read-only and exposes table counts/rows', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.test-tmp-'));
  try {
    const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: dir });
    await mkdir(layout.legacyArchiveRoot, { recursive: true });
    const dbPath = join(layout.legacyArchiveRoot, 'sample.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE memories (id INTEGER PRIMARY KEY, content TEXT)');
    db.exec("INSERT INTO memories (content) VALUES ('hello legacy')");
    db.close();

    const reader = openLegacyArchiveReadOnly(dbPath, layout);
    try {
      assert.deepEqual(reader.listTables(), ['memories']);
      assert.equal(reader.countRows('memories'), 1);
      assert.deepEqual(reader.readRows('memories', 5)[0]?.content, 'hello legacy');
      assert.throws(() => reader.readRows('memories; DROP TABLE memories'), /Unsafe SQL identifier/);
    } finally {
      reader.close();
    }

    assert.throws(() => openLegacyArchiveReadOnly(join(dir, 'active', 'state.json'), layout));
    assert.throws(() => assertLegacyArchivePath(dbPath, resolveStorageLayout({})));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
