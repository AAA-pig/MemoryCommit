import test from 'node:test';
import assert from 'node:assert/strict';
import { ConversationArchive } from '../../core/archive/conversation-archive.js';
import type { MemoryItem, MemorySource } from '../../index.js';
import { addSource, FIXED_NOW, makeCore, spanOf } from '../helpers.js';

const TRUSTED = 'http://127.0.0.1:8080';
const LOCAL_ROUTING = {
  trustedEndpoints: [TRUSTED],
  candidates: [{ modelId: 'local-model', configuredEndpoint: TRUSTED, actualRequestUrl: TRUSTED + '/v1/chat/completions' }],
};
const REMOTE_ROUTING = {
  trustedEndpoints: [],
  candidates: [{ modelId: 'remote-model', configuredEndpoint: 'https://api.example.com', actualRequestUrl: 'https://api.example.com/v1/chat/completions' }],
};

function source(id: string, text: string): MemorySource {
  return {
    id, sessionId: 'archive-test', speaker: 'user', audience: ['user'], rawText: text, frame: 'literal',
    isRoleplaySegment: false, validTimeUtc: FIXED_NOW, timeQuality: 'exact', recordedAtUtc: FIXED_NOW, provenance: 'live',
  };
}

function item(id: string, disclosure: MemoryItem['disclosure'], content: string, sourceId?: string): MemoryItem {
  return {
    id, namespace: 'user_memory', kind: 'fact', status: 'active', subject: 'user', topicSlot: 'task-e-' + id,
    content, disclosure, evidenceSpans: [], supportingSourceIds: sourceId === undefined ? [] : [sourceId],
    distinctDayCount: 1, corePinned: false, createdAtUtc: FIXED_NOW, updatedAtUtc: FIXED_NOW,
  };
}

function attach<T>(core: ReturnType<typeof makeCore>, model: T): void {
  (core as unknown as { localModel: unknown }).localModel = model;
}

function fakeModel(replies: readonly unknown[]): { model: unknown; inputs: any[] } {
  const inputs: any[] = [];
  const model = {
    isHealthy: async () => true,
    checkLeak: async () => ({ leak: false }),
    runFencedJsonTask: async <T,>(input: any) => {
      inputs.push(input);
      const next = replies[Math.min(inputs.length - 1, replies.length - 1)];
      if (next === 'MODEL_FAILED') return { ok: false as const, reason: 'scripted failure' };
      return { ok: true as const, value: next as T };
    },
  };
  return { model, inputs };
}

test('Task E archive cursor: window read once, success advances cursor, no new records is skipped', async () => {
  const archive = new ConversationArchive();
  let calls = 0;
  const inputs: any[] = [];
  const model = {
    isHealthy: async () => true, checkLeak: async () => ({ leak: false }),
    runFencedJsonTask: async <T,>(input: any) => {
      inputs.push(input); calls += 1;
      if (calls === 1) {
        return { ok: true as const, value: { proposals: [{ candidateKind: 'fact', subject: 'user', topicSlot: 'preference.food', content: 'user likes apples', reason: 'archive extraction', evidenceSpans: [{ sourceId: 'arch-a', quotedText: 'I like apples.' }] }] } as T };
      }
      return { ok: true as const, value: { proposals: [] } as T };
    },
  };
  const core = makeCore({ archive, dreamingModelRouting: LOCAL_ROUTING });
  attach(core, model);
  archive.append(source('arch-a', 'I like apples.'));
  archive.append(source('arch-b', 'I also like pears.'));
  const first = await core.runDreamingCycle({ cycle: 'small', runId: 'e-arch-1', maxItems: 10 });
  assert.equal(first.status, 'completed');
  assert.equal(first.archiveWindowCount, 2);
  assert.equal(first.archiveCursor, '2');
  assert.equal(first.acceptedCount, 1);
  assert.equal(core.getArchiveCursor('dreaming-archive'), '2');
  assert.deepEqual(inputs[0].data.archiveWindow.map((r: any) => r.id), ['arch-a', 'arch-b']);
  const second = await core.runDreamingCycle({ cycle: 'small', runId: 'e-arch-2', maxItems: 10 });
  assert.equal(second.status, 'skipped_no_input');
  assert.equal(second.reason, 'archive_no_new_records');
  assert.equal(inputs.length, 1);
  archive.append(source('arch-c', 'I also enjoy pears.'));
  const third = await core.runDreamingCycle({ cycle: 'small', runId: 'e-arch-3', maxItems: 10 });
  assert.equal(third.status, 'completed');
  assert.deepEqual(inputs[1].data.archiveWindow.map((r: any) => r.id), ['arch-c']);
  assert.equal(core.getArchiveCursor('dreaming-archive'), '3');
});

test('Task E archive cursor: model failure does not advance the cursor and retry reads the same window', async () => {
  const archive = new ConversationArchive();
  archive.append(source('arch-r1', 'I prefer green tea.'));
  const fake = fakeModel(['MODEL_FAILED', { proposals: [] }]);
  const core = makeCore({ archive, dreamingModelRouting: LOCAL_ROUTING });
  attach(core, fake.model);
  const failed = await core.runDreamingCycle({ cycle: 'small', runId: 'e-fail-1' });
  assert.equal(failed.status, 'model_failed');
  assert.equal(core.getArchiveCursor('dreaming-archive'), undefined);
  const retried = await core.runDreamingCycle({ cycle: 'small', runId: 'e-fail-2' });
  assert.equal(retried.status, 'completed');
  assert.equal(core.getArchiveCursor('dreaming-archive'), '1');
  assert.deepEqual(fake.inputs[0].data.archiveWindow.map((r: any) => r.id), ['arch-r1']);
  assert.deepEqual(fake.inputs[1].data.archiveWindow.map((r: any) => r.id), ['arch-r1']);
});

test('Task E archive routing: remote raw extraction is default-off, skipped without local fallback, opt-in is audited', async () => {
  const archive = new ConversationArchive();
  archive.append(source('arch-remote', 'REMOTE_ARCHIVE_SECRET'));
  const fake = fakeModel([{ proposals: [] }, { proposals: [] }]);
  const core = makeCore({ archive, dreamingModelRouting: REMOTE_ROUTING });
  attach(core, fake.model);
  const skipped = await core.runDreamingCycle({ cycle: 'small', runId: 'e-remote-1' });
  assert.equal(skipped.status, 'skipped_model_policy');
  assert.equal(skipped.reason, 'remote_archive_extraction_opt_in_disabled');
  assert.equal(fake.inputs.length, 0);
  assert.equal(core.getArchiveCursor('dreaming-archive'), undefined);
  let audit = core.readState().modelRoutingAuditLog.at(-1)!;
  assert.equal(audit.taskType, 'raw_archive_extraction');
  assert.equal(audit.trustCategory, 'remote');
  assert.equal(audit.policyDecision, 'skipped');
  assert.deepEqual(audit.switchState, { remoteD1Enabled: true, remoteArchiveExtractionEnabled: false });
  assert.deepEqual(audit.excludedSourceIds, ['arch-remote']);
  assert.equal(JSON.stringify(audit).includes('REMOTE_ARCHIVE_SECRET'), false);
  await core.setRemoteArchiveExtractionEnabled(true);
  const opted = await core.runDreamingCycle({ cycle: 'small', runId: 'e-remote-2' });
  assert.equal(opted.status, 'completed');
  assert.equal(fake.inputs.length, 1);
  audit = core.readState().modelRoutingAuditLog.at(-1)!;
  assert.equal(audit.policyDecision, 'allowed');
  assert.equal(audit.exceptionPolicyEnabled, true);
  assert.deepEqual(audit.switchState, { remoteD1Enabled: true, remoteArchiveExtractionEnabled: true });
  assert.deepEqual(audit.allowedSourceIds, ['arch-remote']);
  assert.equal(JSON.stringify(core.readState().modelRoutingAuditLog).includes('REMOTE_ARCHIVE_SECRET'), false);
});

test('Task E memory-item analysis: remote prefilter excludes D0/D1 and unmarked sources before request; audit is content-free', async () => {
  const core = makeCore({ dreamingModelRouting: REMOTE_ROUTING });
  const allowedSource = await addSource(core, { rawText: 'ALLOWED_SOURCE_MARKED_BY_D2' });
  await addSource(core, { rawText: 'UNMARKED_RAW_ARCHIVE_SOURCE' });
  const d2 = { ...item('item-d2', 'D2', 'D2_SECRET_CONTENT'), supportingSourceIds: [allowedSource.id], evidenceSpans: [spanOf(allowedSource)] };
  await core.store.transact((draft) => {
    draft.items['item-d0'] = item('item-d0', 'D0', 'D0_SECRET_CONTENT');
    draft.items['item-d1'] = item('item-d1', 'D1', 'D1_SECRET_CONTENT');
    draft.items['item-d2'] = d2;
    draft.items['item-d3'] = item('item-d3', 'D3', 'D3_SECRET_CONTENT');
  });
  const fake = fakeModel([{ proposals: [] }]);
  attach(core, fake.model);
  const result = await core.runDreamingCycle({ cycle: 'small', runId: 'e-analysis-1' });
  assert.equal(result.status, 'completed');
  assert.equal(fake.inputs.length, 1);
  const sent = JSON.stringify(fake.inputs[0].data);
  assert.equal(sent.includes('D0_SECRET_CONTENT'), false);
  assert.equal(sent.includes('D1_SECRET_CONTENT'), false);
  assert.equal(sent.includes('UNMARKED_RAW_ARCHIVE_SOURCE'), false);
  assert.equal(sent.includes('D2_SECRET_CONTENT'), true);
  assert.equal(sent.includes('D3_SECRET_CONTENT'), true);
  assert.deepEqual(fake.inputs[0].data.snapshot.items.map((i: any) => i.id), ['item-d2', 'item-d3']);
  assert.deepEqual(fake.inputs[0].data.snapshot.sources.map((s: any) => s.id), [allowedSource.id]);
  const audit = core.readState().modelRoutingAuditLog.at(-1)!;
  assert.equal(audit.taskType, 'memory_item_analysis');
  assert.equal(audit.trustCategory, 'remote');
  assert.equal(audit.endpointIdentity, 'https://api.example.com');
  assert.equal(audit.modelId, 'remote-model');
  assert.deepEqual(audit.allowedItemIds, ['item-d2', 'item-d3']);
  assert.deepEqual(audit.excludedItemIds, ['item-d0', 'item-d1']);
  assert.equal(audit.timestampUtc, FIXED_NOW);
  assert.equal(JSON.stringify(audit).includes('SECRET'), false);
});

test('Task E archive evidence scope: a proposal citing an earlier-window source is rejected after cursor advance', async () => {
  const archive = new ConversationArchive();
  archive.append(source('arch-old', 'I like old apples.'));
  let call = 0;
  const model = {
    isHealthy: async () => true, checkLeak: async () => ({ leak: false }),
    runFencedJsonTask: async <T,>() => {
      call += 1;
      if (call === 1) return { ok: true as const, value: { proposals: [] } as T };
      return { ok: true as const, value: { proposals: [{ candidateKind: 'fact', subject: 'user', topicSlot: 'preference.food', content: 'user likes old apples', reason: 'stale', evidenceSpans: [{ sourceId: 'arch-old', quotedText: 'I like old apples.' }] }] } as T };
    },
  };
  const core = makeCore({ archive, dreamingModelRouting: LOCAL_ROUTING });
  attach(core, model);
  assert.equal((await core.runDreamingCycle({ cycle: 'small', runId: 'e-scope-1' })).status, 'completed');
  archive.append(source('arch-new', 'I like new pears.'));
  const second = await core.runDreamingCycle({ cycle: 'small', runId: 'e-scope-2' });
  assert.equal(second.status, 'completed');
  assert.equal(second.rejectedCount, 1);
  assert.equal(second.acceptedCount, 0);
  assert.equal(core.readState().items['item_000001']?.content ?? null, null);
});

test('Task E missing local model: archive cursor does not move and remote candidate is not called', async () => {
  const archive = new ConversationArchive();
  archive.append(source('arch-nolocal', 'NO_LOCAL_ARCHIVE_TEXT'));
  const core = makeCore({ archive, dreamingModelRouting: REMOTE_ROUTING });
  const skipped = await core.runDreamingCycle({ cycle: 'small', runId: 'e-no-local-1' });
  assert.equal(skipped.status, 'skipped_model_unavailable');
  assert.equal(core.getArchiveCursor('dreaming-archive'), undefined);
  assert.equal(core.readState().sources['arch-nolocal'], undefined);
  assert.equal(core.readState().modelRoutingAuditLog.length, 0);
  await core.setRemoteArchiveExtractionEnabled(true);
  const skippedAgain = await core.runDreamingCycle({ cycle: 'small', runId: 'e-no-local-2' });
  assert.equal(skippedAgain.status, 'skipped_model_unavailable');
  assert.equal(core.getArchiveCursor('dreaming-archive'), undefined);
});
