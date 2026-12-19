import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeDispatcher } from '../../bridge/bridge.js';
import { ConversationArchive } from '../../core/archive/conversation-archive.js';
import { appendSupervisorEvent, createEmptySupervisorLedger, generateSupervisorRecommendations, listSupervisorEvents, summarizeSupervisorLedger, SUPERVISOR_LEDGER_MAX_EVENTS } from '../../core/supervisor/supervisor-ledger.js';
import type { MemorySource } from '../../index.js';
import { addSource, commitOnSnapshot, FIXED_NOW, makeCore, seedTwoDayFact, seedTombstone, spanOf } from '../helpers.js';

const TRUSTED = 'http://127.0.0.1:8080';
const ARCHIVE_SOURCE = (id: string, text: string): MemorySource => ({
  id, sessionId: 'supervisor-archive-test', speaker: 'user', audience: ['owner'], rawText: text, frame: 'literal',
  isRoleplaySegment: false, validTimeUtc: FIXED_NOW, timeQuality: 'exact', recordedAtUtc: FIXED_NOW, provenance: 'live',
});

test('Supervisor Ledger bounded retention keeps newest events and advisory recommendations never apply automatically', () => {
  let ledger = createEmptySupervisorLedger();
  for (let i = 0; i < SUPERVISOR_LEDGER_MAX_EVENTS + 13; i += 1) {
    ledger = appendSupervisorEvent(ledger, { atUtc: FIXED_NOW, kind: 'gate_rejection', code: 'SCHEMA_INVALID', refIds: ['prop_' + i] });
  }
  assert.equal(ledger.events.length, SUPERVISOR_LEDGER_MAX_EVENTS);
  assert.equal(ledger.totalRecorded, SUPERVISOR_LEDGER_MAX_EVENTS + 13);
  assert.equal(ledger.droppedByRetention, 13);
  assert.equal(ledger.events[0]?.eventId, 'sup_000014');
  const summary = summarizeSupervisorLedger(ledger);
  assert.equal(summary.retainedEventCount, SUPERVISOR_LEDGER_MAX_EVENTS);
  assert.equal(summary.totalRecorded, SUPERVISOR_LEDGER_MAX_EVENTS + 13);
  assert.equal(summary.counts.gateRejections, SUPERVISOR_LEDGER_MAX_EVENTS + 13);
  assert.ok(summary.recommendations.length > 0);
  assert.equal(summary.recommendations.every((r) => r.appliesAutomatically === false), true);
  const rec = generateSupervisorRecommendations(ledger.counters);
  assert.equal(rec.every((r) => r.appliesAutomatically === false), true);
  const page = listSupervisorEvents(ledger, { kind: 'gate_rejection', limit: 3 });
  assert.equal(page.events.length, 3);
  assert.equal(page.events[0]?.eventId, 'sup_000213');
  assert.equal(page.matched, SUPERVISOR_LEDGER_MAX_EVENTS);
});

test('Supervisor Ledger records gate/CAS/tombstone codes content-free and reads via strict bridge ops without mutation', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const snapshot = await core.captureSnapshot({ runId: 'supervisor-gate-snap', cycle: 'manual' });
  const schemaRejected = await commitOnSnapshot(core, snapshot, [], { content: 'SECRET_RAW_GATE_CONTENT' });
  assert.equal(schemaRejected.accepted, false);
  assert.equal(schemaRejected.reasonCode, 'SCHEMA_INVALID');
  const casRejected = await commitOnSnapshot(core, snapshot, [spanOf(seeded.first)], { inputSnapshotHash: 'wrong-snapshot-hash' });
  assert.equal(casRejected.accepted, false);
  assert.equal(casRejected.reasonCode, 'CAS_SNAPSHOT_MISMATCH');
  await seedTombstone(core, { content: 'SECRET_RAW_TOMBSTONE_CONTENT', topicSlot: 'tombstoned.slot' });
  const blockedSource = await addSource(core, { rawText: 'SECRET_RAW_TOMBSTONE_CONTENT' });
  const tombstoneSnapshot = await core.captureSnapshot({ runId: 'supervisor-tombstone-snap', cycle: 'manual' });
  const tombstoneRejected = await commitOnSnapshot(core, tombstoneSnapshot, [spanOf(blockedSource)], { content: 'SECRET_RAW_TOMBSTONE_CONTENT', topicSlot: 'tombstoned.slot' });
  assert.equal(tombstoneRejected.accepted, false);
  assert.equal(['TOMBSTONE_HIT', 'BLOCKED_RESURRECTION'].includes(tombstoneRejected.reasonCode ?? ''), true);
  const summary = core.summarizeSupervisorLedger();
  assert.equal(summary.counts.gateRejections, 1);
  assert.equal(summary.counts.casBlocks, 1);
  assert.equal(summary.counts.tombstoneBlocks, 1);
  assert.equal(summary.rejectionCodes.SCHEMA_INVALID, 1);
  assert.equal(summary.rejectionCodes.CAS_SNAPSHOT_MISMATCH, 1);
  assert.ok(summary.rejectionCodes.TOMBSTONE_HIT !== undefined || summary.rejectionCodes.BLOCKED_RESURRECTION !== undefined);
  const serialized = JSON.stringify(core.listSupervisorEvents({ limit: 100 }));
  assert.equal(serialized.includes('SECRET_RAW_GATE_CONTENT'), false);
  assert.equal(serialized.includes('SECRET_RAW_TOMBSTONE_CONTENT'), false);
  const dispatcher = new BridgeDispatcher(core, 'state.json');
  const before = JSON.stringify(core.readState());
  const policyBefore = JSON.stringify(core.policy);
  const list = await dispatcher.handle({ id: 1, op: 'list_supervisor_events', args: { limit: 5, kind: 'gate_rejection' } });
  assert.equal(list.ok, true);
  const listed = list.result as { events: readonly { code: string; kind: string }[] };
  assert.equal(listed.events.length, 1);
  assert.equal(listed.events[0]?.code, 'SCHEMA_INVALID');
  const summaryResponse = await dispatcher.handle({ id: 2, op: 'summarize_supervisor_ledger', args: {} });
  assert.equal(summaryResponse.ok, true);
  assert.equal((summaryResponse.result as { advisoryOnly: boolean }).advisoryOnly, true);
  for (const bad of [
    { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: '5' }, { kind: 'unknown' },
    { code: 'has space' }, { extra: true },
  ]) {
    const rejected = await dispatcher.handle({ id: 3, op: 'list_supervisor_events', args: bad });
    assert.equal(rejected.ok, false);
  }
  assert.equal((await dispatcher.handle({ id: 4, op: 'summarize_supervisor_ledger', args: { unexpected: true } })).ok, false);
  assert.equal(JSON.stringify(core.readState()), before);
  assert.equal(JSON.stringify(core.policy), policyBefore);
  assert.equal(core.summarizeSupervisorLedger().counts.casBlocks, 1);
  assert.ok(id.length > 0);
});

test('Supervisor Ledger records egress block/degraded plus latency; raw D0/D1 content never enters ledger', async () => {
  const core = makeCore({ localModel: { isHealthy: async () => false, checkLeak: async () => ({ leak: false }) } });
  const secret = 'SUPERVISOR_SECRET_D1_花生过敏';
  const leaking = { id: 'supervisor-egress-item', namespace: 'user_memory' as const, kind: 'fact' as const, status: 'active' as const, subject: 'user', topicSlot: 'supervisor.test', content: secret, disclosure: 'D1' as const, evidenceSpans: [], supportingSourceIds: [], distinctDayCount: 1, corePinned: false, createdAtUtc: FIXED_NOW, updatedAtUtc: FIXED_NOW };
  const result = await core.runEgress({
    items: [leaking],
    context: { sessionId: 's', channelType: 'group', presentParticipants: ['owner'], allowedAudience: ['owner'], leakCheckerHealthy: false, modelTrust: 'trusted_local' },
    candidateOutput: 'a benign response with no memory text',
  });
  assert.equal(result.checkerFailed, true);
  assert.equal(result.degraded, true);
  const summary = core.summarizeSupervisorLedger();
  assert.equal(summary.counts.egressBlocks, 1);
  assert.equal(summary.counts.degradedEvents, 1);
  assert.equal(summary.counts.latencySamples, 1);
  assert.equal(summary.egressBlockActions.fail_closed, 1);
  const serialized = JSON.stringify(core.readState().supervisorLedger);
  assert.equal(serialized.includes('SUPERVISOR_SECRET'), false);
  assert.equal(serialized.includes('花生过敏'), false);
  assert.equal(serialized.includes('benign response'), false);
});

test('Supervisor Ledger records archive cursor advance and stall with no raw archive text', async () => {
  const archive = new ConversationArchive();
  archive.append(ARCHIVE_SOURCE('supervisor-archive-src', 'ARCHIVE_RAW_SECRET_TEXT'));
  const core = makeCore({ archive, dreamingModelRouting: { trustedEndpoints: [TRUSTED], candidates: [{ modelId: 'local', configuredEndpoint: TRUSTED, actualRequestUrl: TRUSTED + '/v1/chat/completions' }] } });
  (core as unknown as { localModel: unknown }).localModel = {
    isHealthy: async () => true, checkLeak: async () => ({ leak: false }),
    runFencedJsonTask: async () => ({ ok: true as const, value: { proposals: [] } }),
  };
  const first = await core.runDreamingCycle({ cycle: 'small', runId: 'supervisor-archive-run-1', maxItems: 5 });
  assert.equal(first.status, 'completed');
  assert.equal(first.archiveCursor, '1');
  let summary = core.summarizeSupervisorLedger();
  assert.equal(summary.counts.archiveCursorAdvances, 1);
  assert.equal(summary.counts.latencySamples, 1);
  const advance = core.listSupervisorEvents({ kind: 'archive_cursor_advance' }).events[0];
  assert.equal(advance?.cursor, '1');
  const second = await core.runDreamingCycle({ cycle: 'small', runId: 'supervisor-archive-run-2', maxItems: 5 });
  assert.equal(second.status, 'skipped_no_input');
  summary = core.summarizeSupervisorLedger();
  assert.equal(summary.counts.archiveCursorStalls, 1);
  assert.equal(summary.archiveStallReasons.no_new_records, 1);
  const serialized = JSON.stringify(core.readState().supervisorLedger);
  assert.equal(serialized.includes('ARCHIVE_RAW_SECRET_TEXT'), false);
});
