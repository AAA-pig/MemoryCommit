import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BridgeDispatcher } from '../../bridge/bridge.js';
import { ConversationArchive } from '../../core/archive/conversation-archive.js';
import { LegacyArchiveReadOnlyError, resolveStorageLayout } from '../../core/storage/layout-resolver.js';
import type { MemorySource } from '../../index.js';
import { OWNER_DELETION_ACTOR, makeCore, seedTwoDayFact } from '../helpers.js';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const readRepo = (relative: string): string => readFileSync(join(repoRoot, relative), 'utf8');

function source(id: string, text: string): MemorySource {
  return { id, sessionId: 'legacy-test', speaker: 'user', audience: ['owner'], rawText: text, frame: 'literal', isRoleplaySegment: false, validTimeUtc: null, timeQuality: 'unknown', recordedAtUtc: '2026-12-01T10:00:00.000Z', provenance: 'live' };
}

test('Task F3 legacy retirement: ConversationArchive refuses a legacy-archive path before any write or load', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mc-f3-legacy-archive-'));
  try {
    const layout = resolveStorageLayout({ JJ_STORAGE_ROOT: dir });
    const legacyFile = join(layout.legacyArchiveRoot, 'conversation-archive.jsonl');
    assert.throws(() => new ConversationArchive(legacyFile, layout), (error: unknown) =>
      error instanceof LegacyArchiveReadOnlyError && error.targetPath === legacyFile);
    assert.equal(existsSync(legacyFile), false);
    const active = new ConversationArchive(join(layout.activeDir, 'conversation-archive.jsonl'), layout);
    active.append(source('active-src', 'active archive only'));
    assert.equal(active.count(), 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Task F3 owner-confirmed purge bridge contract fails closed on missing/spoofed auth and returns a zero-residual audit receipt', async () => {
  const archive = new ConversationArchive();
  const core = makeCore({ archive });
  const seeded = await seedTwoDayFact(core);
  const itemId = seeded.receipt.itemId as string;
  const request = await core.requestForget(itemId);
  const dispatcher = new BridgeDispatcher(core, 'state.json');
  const badActors = [
    { ...OWNER_DELETION_ACTOR, isOwner: false },
    { ...OWNER_DELETION_ACTOR, authenticated: false },
    { ...OWNER_DELETION_ACTOR, channelType: 'group' },
    { id: 'model' },
  ];
  for (const actor of badActors) {
    const denied = await dispatcher.handle({ id: 1, op: 'confirm_forget_request', args: { requestId: request.requestId, actor, purgeCoverageVerified: true } });
    assert.equal(denied.ok, true);
    assert.equal((denied.result as { ok: boolean }).ok, false);
    assert.equal((denied.result as { reasonCode?: string }).reasonCode, 'OWNER_CHANNEL_REQUIRED');
  }
  const missingActor = await dispatcher.handle({ id: 2, op: 'confirm_forget_request', args: { requestId: request.requestId } });
  assert.equal(missingActor.ok, false);
  assert.equal(core.readState().items[itemId]?.status, 'suppressed');
  assert.equal(core.readState().tombstones.length, 0);
  assert.equal(core.listDeletionRequests()[0]?.status, 'pending');
  const confirmedResponse = await dispatcher.handle({ id: 3, op: 'confirm_forget_request', args: { requestId: request.requestId, actor: OWNER_DELETION_ACTOR } });
  assert.equal(confirmedResponse.ok, true);
  const confirmed = confirmedResponse.result as { ok: boolean; tombstoneId?: string; purgeReports?: readonly { layerName: string; residualMatches: number }[] };
  assert.equal(confirmed.ok, true);
  assert.ok((confirmed.purgeReports?.length ?? 0) >= 6);
  assert.equal(confirmed.purgeReports?.every((report) => report.residualMatches === 0), true);
  assert.ok(confirmed.purgeReports?.some((report) => report.layerName === 'conversation-archive'));
  assert.equal(core.readState().deletionRequests[request.requestId]?.status, 'confirmed');
  assert.equal(core.readState().deletionRequests[request.requestId]?.tombstoneId, confirmed.tombstoneId);
  assert.equal(core.readState().deletionRequests[request.requestId]?.purgeReports?.every((report) => report.residualMatches === 0), true);
  assert.equal(core.readState().tombstones.length, 1);
  const replay = await dispatcher.handle({ id: 4, op: 'confirm_forget_request', args: { requestId: request.requestId, actor: OWNER_DELETION_ACTOR } });
  assert.equal((replay.result as { reasonCode?: string }).reasonCode, 'DELETION_REQUEST_NOT_PENDING');
  assert.equal(core.readState().tombstones.length, 1);
});

test('Task F3 documentation contract: README column matches main.py and links the reconciled retirement report', () => {
  const readme = readRepo('README.md');
  const main = readRepo('main.py');
  const mainLines = main.replace(/\n$/, '').split('\n').length;
  assert.match(readme, new RegExp('main\\.py\\s+AstrBot 薄宿主（' + mainLines + ' 行）'));
  assert.ok(readme.includes('/记忆 计划'));
  assert.ok(readme.includes('memorycommit/docs/task-f3-legacy-retirement-contract.md'));
  const verification = readRepo('memorycommit/docs/verification.md');
  assert.ok(verification.includes('Task F3'));
  assert.ok(verification.includes('ConversationArchive'));
  assert.ok(verification.includes('OWNER_CHANNEL_REQUIRED'));
});
