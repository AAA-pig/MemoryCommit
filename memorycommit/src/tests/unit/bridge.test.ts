import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { BridgeDispatcher } from '../../bridge/bridge.js';
import { parseBridgeArgs } from '../../bridge/cli.js';
import { addSource, buildProposal, makeCore, spanOf } from '../helpers.js';
import type { MemoryItem } from '../../core/types/source-item.js';

test('bridge: health is explicit that the Qwen local model is not deployed yet', async () => {
  const core = makeCore();
  const response = await new BridgeDispatcher(core, 'state.json').handle({ id: 1, op: 'health' });
  assert.equal(response.ok, true);
  assert.equal(response.id, 1);
  const result = response.result as Record<string, unknown>;
  assert.equal(result.leakCheckerHealthy, false);
  assert.equal(result.leakCheckerConfigured, false);
  assert.equal(result.itemCount, 0);
  assert.equal(result.sourceCount, 0);
  assert.equal(result.statePath, 'state.json');
});

test('bridge: unknown ops and malformed requests return structured errors, never throw', async () => {
  const dispatcher = new BridgeDispatcher(makeCore(), 'state.json');
  const unknown = await dispatcher.handle({ id: 'x', op: 'nope' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.id, 'x');
  assert.equal(unknown.error?.code, 'BAD_REQUEST');
  const malformed = await dispatcher.handle(null);
  assert.equal(malformed.ok, false);
  const noOp = await dispatcher.handle({ id: 2 });
  assert.equal(noOp.ok, false);
});

test('bridge: record_source → capture_snapshot → commit_proposal goes through the same gates', async () => {
  const core = makeCore();
  const dispatcher = new BridgeDispatcher(core, 'state.json');
  const first = await dispatcher.handle({
    id: 1,
    op: 'record_source',
    args: {
      source: {
        id: 'bridge-src-1',
        sessionId: 's',
        speaker: 'user',
        audience: ['user'],
        rawText: 'I like apples.',
        frame: 'literal',
        isRoleplaySegment: false,
        validTimeUtc: '2026-12-01T10:00:00.000Z',
        timeQuality: 'exact',
        recordedAtUtc: '2026-12-01T10:00:00.000Z',
        provenance: 'live',
      },
    },
  });
  assert.equal(first.ok, true);

  const snap = await dispatcher.handle({ id: 2, op: 'capture_snapshot', args: { runId: 'bridge-run-1' } });
  assert.equal(snap.ok, true);
  const snapResult = snap.result as { runId: string; snapshotHash: string; sourceIds: string[] };
  assert.equal(snapResult.sourceIds.includes('bridge-src-1'), true);

  const source = core.readState().sources['bridge-src-1'];
  assert.ok(source);
  const proposal = buildProposal(snapResult, [spanOf(source)]);
  const committed = await dispatcher.handle({ id: 3, op: 'commit_proposal', args: { proposal } });
  assert.equal(committed.ok, true);
  const receipt = (committed.result as { receipt: { accepted: boolean; resultingStatus: string } }).receipt;
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.resultingStatus, 'candidate');

  const listed = await dispatcher.handle({ id: 4, op: 'list_items' });
  assert.equal(((listed.result as { items: unknown[] }).items).length, 1);

  const health = await dispatcher.handle({ id: 5, op: 'health' });
  assert.equal((health.result as { itemCount: number }).itemCount, 1);
});

test('bridge: owner_dm egress injects without a local model and marks candidates unconfirmed', async () => {
  const core = makeCore();
  const dispatcher = new BridgeDispatcher(core, 'state.json', undefined, { trustedModelEndpoints: ['http://127.0.0.1:8080'] });
  const src = await addSource(core, { rawText: 'I like apples.' });
  const snap = await core.captureSnapshot({ runId: 'bridge-egress-run', cycle: 'manual' });
  await core.commitProposal(buildProposal(snap, [spanOf(src)], { content: 'user likes apples' }));

  const response = await dispatcher.handle({
    id: 1,
    op: 'egress',
    args: {
      context: {
        sessionId: 's',
        channelType: 'owner_dm',
        presentParticipants: ['user'],
        allowedAudience: ['user'],
        leakCheckerHealthy: false,
        configuredEndpoint: 'http://127.0.0.1:8080',
        actualRequestUrl: 'http://127.0.0.1:8080/v1/chat/completions',
      },
    },
  });
  assert.equal(response.ok, true);
  const result = response.result as { memoryInjectionActive: boolean; statusBanner?: string; promptBlock?: string };
  assert.equal(result.memoryInjectionActive, true);
  assert.match(result.promptBlock ?? '', /user likes apples/);
  assert.match(result.promptBlock ?? '', /\[unconfirmed\]/);
  assert.doesNotMatch(result.promptBlock ?? '', /no memory injection/);
});

test('bridge: parseBridgeArgs reads env defaults and CLI overrides', () => {
  const options = parseBridgeArgs([], { JJ_STORAGE_ROOT: 'E:\\mem' });
  assert.equal(options.statePath, path.join('E:\\mem', 'active', 'state.json'));
  const explicit = parseBridgeArgs(
    ['--state', 'X:\\state.json', '--endpoint', 'http://127.0.0.1:8080', '--model', 'qwen-test'],
    { JJ_STORAGE_ROOT: 'E:\\mem' },
  );
  assert.equal(explicit.statePath, 'X:\\state.json');
  assert.equal(explicit.endpoint, 'http://127.0.0.1:8080');
  assert.equal(explicit.model, 'qwen-test');
  assert.equal(options.localTimeoutMs, 6000);
  assert.equal(explicit.localTimeoutMs, 6000);
  const timed = parseBridgeArgs([], { JJ_STORAGE_ROOT: 'E:\\mem', JJ_MEMORY_TS_LOCAL_TIMEOUT_MS: '4500' });
  assert.equal(timed.localTimeoutMs, 4500);
  const badTimeout = parseBridgeArgs([], { JJ_STORAGE_ROOT: 'E:\\mem', JJ_MEMORY_TS_LOCAL_TIMEOUT_MS: 'nope' });
  assert.equal(badTimeout.localTimeoutMs, 6000);
  const trusted = parseBridgeArgs([], { JJ_STORAGE_ROOT: 'E:\\mem', JJ_MEMORY_TS_TRUSTED_MODEL_ENDPOINTS: 'http://127.0.0.1:8080, http://127.0.0.1:8081' });
  assert.deepEqual(trusted.trustedModelEndpoints, ['http://127.0.0.1:8080', 'http://127.0.0.1:8081']);
  assert.deepEqual(options.trustedModelEndpoints, []);
});


test('bridge: search, sources, and persona ops expose the new TS Core host surface', async () => {
  const core = makeCore();
  const dispatcher = new BridgeDispatcher(core, 'state.json');
  await dispatcher.handle({
    id: 1,
    op: 'record_source',
    args: { source: { id: 'src-s', sessionId: 's', speaker: 'user', audience: ['user'], rawText: 'I like apples.', frame: 'literal', isRoleplaySegment: false, validTimeUtc: '2026-12-01T10:00:00.000Z', timeQuality: 'exact', recordedAtUtc: '2026-12-01T10:00:00.000Z', provenance: 'live' } },
  });
  const srcResp = await dispatcher.handle({ id: 2, op: 'get_source', args: { sourceId: 'src-s' } });
  assert.equal((srcResp.result as { source: { rawText: string } }).source.rawText, 'I like apples.');
  const listSrc = await dispatcher.handle({ id: 3, op: 'list_sources', args: { query: 'apples' } });
  assert.equal((listSrc.result as { sources: unknown[] }).sources.length, 1);

  const snap = await core.captureSnapshot({ runId: 'bsnap', cycle: 'manual' });
  await core.commitProposal(buildProposal(snap, [spanOf(core.readState().sources['src-s']!)], { content: 'user likes apples' }));
  const search = await dispatcher.handle({ id: 4, op: 'search', args: { query: 'apples', limit: 5 } });
  assert.equal((search.result as { hits: unknown[] }).hits.length, 1);

  const seeded = await dispatcher.handle({ id: 5, op: 'persona_seed', args: { seed: [{ id: 'c1', key: 'name', content: '纪汐', priority: 1 }] } });
  assert.equal((seeded.result as { entries: unknown[] }).entries.length, 1);
  const pl = await dispatcher.handle({ id: 6, op: 'persona_list' });
  assert.equal((pl.result as { entries: unknown[] }).entries.length, 1);
  const pa = await dispatcher.handle({ id: 7, op: 'persona_apply', args: { request: { actor: 'jingjing_owner', action: 'add', partition: 'self', key: 'tone', content: 'calm' } } });
  assert.equal((pa.result as { ok: boolean }).ok, true);
});

test('bridge: health reports a configured-but-unhealthy local model separately from not configured', async () => {
  const configured = makeCore({
    localModel: { isHealthy: async () => false, checkLeak: async () => ({ leak: true }) },
  });
  const response = await new BridgeDispatcher(configured, 'state.json').handle({ id: 1, op: 'health' });
  const result = response.result as Record<string, unknown>;
  assert.equal(result.leakCheckerConfigured, true);
  assert.equal(result.leakCheckerHealthy, false);
});


test('bridge egress: budget preserves caller search-rank order, returns promptBlock, and cooldown skips next call', async () => {
  const core = makeCore();
  await core.store.transact((draft) => {
    for (let i = 1; i <= 5; i += 1) {
      draft.items['x' + i] = {
        id: 'x' + i, namespace: 'user_memory', kind: 'experience', status: 'candidate',
        subject: 'user', topicSlot: 'slot' + i, content: 'memory ' + i, disclosure: 'D1',
        evidenceSpans: [], supportingSourceIds: [], distinctDayCount: 0, corePinned: false,
        createdAtUtc: '2026-12-01T10:00:00.000Z', updatedAtUtc: '2026-12-01T10:00:00.000Z',
      };
    }
  });
  const dispatcher = new BridgeDispatcher(core, 'state.json', undefined, { trustedModelEndpoints: ['http://127.0.0.1:8080'] });
  const ctx = { sessionId: 's', channelType: 'owner_dm', presentParticipants: ['user'], allowedAudience: ['user'], leakCheckerHealthy: true, configuredEndpoint: 'http://127.0.0.1:8080', actualRequestUrl: 'http://127.0.0.1:8080/v1/chat/completions' };
  const args = { context: ctx, itemIds: ['x3', 'x1', 'x5'], slots: 1, maxChars: 420, cooldownMinutes: 25 };
  const first = await dispatcher.handle({ id: 1, op: 'egress', args });
  const r1 = first.result as { allowedItems: { id: string }[]; promptBlock: string; injectionBudget: { selected: number } };
  assert.equal(r1.allowedItems[0]?.id, 'x3');
  assert.match(r1.promptBlock, /memory 3/);
  assert.equal(r1.injectionBudget.selected, 1);
  const second = await dispatcher.handle({ id: 2, op: 'egress', args });
  const r2 = second.result as { allowedItems: { id: string }[] };
  assert.equal(r2.allowedItems[0]?.id, 'x1');
  assert.equal(core.readState().injectionRecency?.['x3'] !== undefined, true);
});


test('bridge: roleplay flag persists in meta; expiry and leak-review ops are exposed', async () => {
  const core = makeCore();
  const dispatcher = new BridgeDispatcher(core, 'state.json');
  const on = await dispatcher.handle({ id: 1, op: 'set_roleplay', args: { sessionId: 'sess', active: true } });
  assert.equal(on.ok, true);
  assert.equal(core.isRoleplayActive('sess'), true);
  const get = await dispatcher.handle({ id: 2, op: 'get_roleplay', args: { sessionId: 'sess' } });
  assert.equal((get.result as { active: boolean }).active, true);
  await dispatcher.handle({ id: 3, op: 'set_roleplay', args: { sessionId: 'sess', active: false } });
  assert.equal(core.isRoleplayActive('sess'), false);
  const exp = await dispatcher.handle({ id: 4, op: 'expire_hypotheses' });
  assert.deepEqual((exp.result as { expiredItemIds: string[] }).expiredItemIds, []);
  const leak = await dispatcher.handle({ id: 5, op: 'list_leak_blocks' });
  assert.deepEqual((leak.result as { blocks: unknown[] }).blocks, []);
  const review = await dispatcher.handle({ id: 6, op: 'request_false_positive_review', args: { passageKey: 'p' } });
  assert.equal(review.ok, true);
  assert.equal((review.result as { ok: boolean }).ok, false);
  const bulk = await dispatcher.handle({ id: 7, op: 'approve_confirmations', args: { queueIds: [], actor: {} } });
  assert.equal(bulk.ok, true);
  assert.deepEqual((bulk.result as { results: unknown[] }).results, []);
});

function d0MemoryItem(): MemoryItem {
  return {
    id: 'bridge-d0', namespace: 'user_memory', kind: 'fact', status: 'active', subject: 'user', topicSlot: 'bridge-d0',
    content: 'bridge d0 secret content', disclosure: 'D0', evidenceSpans: [], supportingSourceIds: [], distinctDayCount: 1,
    corePinned: false, createdAtUtc: '2026-12-01T10:00:00.000Z', updatedAtUtc: '2026-12-01T10:00:00.000Z',
  };
}

test('bridge trust: spoofed trusted_local and forged allowlist metadata cannot expose D0', async () => {
  const core = makeCore();
  await core.store.transact((draft) => { draft.items['bridge-d0'] = d0MemoryItem(); });
  const baseContext = { sessionId: 's', channelType: 'owner_dm', presentParticipants: ['user'], allowedAudience: ['user'], leakCheckerHealthy: true };
  const endpoint = 'http://127.0.0.1:8080';
  const dispatcher = new BridgeDispatcher(core, 'state.json');
  for (const context of [
    { ...baseContext, modelTrust: 'trusted_local' },
    { ...baseContext, modelTrust: 'trusted_local', configuredEndpoint: endpoint, actualRequestUrl: endpoint + '/v1/chat/completions' },
    { ...baseContext, modelTrust: 'trusted_local', trustedEndpoints: [endpoint], configuredEndpoint: endpoint, actualRequestUrl: endpoint + '/v1/chat/completions' },
    { ...baseContext },
  ]) {
    const response = await dispatcher.handle({ id: 1, op: 'egress', args: { context } });
    assert.equal(response.ok, true);
    assert.equal((response.result as { allowedItems: unknown[] }).allowedItems.length, 0);
  }
});

test('bridge trust: server allowlist + actual endpoint metadata permits trusted local; redirect/path/host variations fail closed', async () => {
  const core = makeCore();
  await core.store.transact((draft) => { draft.items['bridge-d0'] = d0MemoryItem(); });
  const endpoint = 'http://127.0.0.1:8080';
  const baseContext = { sessionId: 's', channelType: 'owner_dm', presentParticipants: ['user'], allowedAudience: ['user'], leakCheckerHealthy: true };
  const trusted = new BridgeDispatcher(core, 'state.json', undefined, { trustedModelEndpoints: [endpoint] });
  const allowed = await trusted.handle({ id: 1, op: 'egress', args: { context: { ...baseContext, configuredEndpoint: endpoint, actualRequestUrl: endpoint + '/v1/chat/completions' } } });
  assert.deepEqual((allowed.result as { allowedItems: { id: string }[] }).allowedItems.map((x) => x.id), ['bridge-d0']);

  for (const extra of [
    { redirected: true },
    { actualRequestUrl: 'http://127.0.0.1:9999/v1/chat/completions' },
    { configuredEndpoint: endpoint + '/v1', actualRequestUrl: endpoint + '/v1evil' },
    { configuredEndpoint: endpoint, actualRequestUrl: 'https://evil.example/v1/chat/completions' },
    { configuredEndpoint: 'http://localhost:8080', actualRequestUrl: 'http://localhost:8080/v1/chat/completions' },
  ]) {
    const context = { ...baseContext, configuredEndpoint: endpoint, actualRequestUrl: endpoint + '/v1/chat/completions', ...extra };
    const response = await trusted.handle({ id: 2, op: 'egress', args: { context } });
    assert.equal(response.ok, true);
    assert.equal((response.result as { allowedItems: unknown[] }).allowedItems.length, 0, JSON.stringify(extra));
  }
  const pathTrusted = new BridgeDispatcher(core, 'state.json', undefined, { trustedModelEndpoints: [endpoint + '/v1'] });
  const pathOk = await pathTrusted.handle({ id: 3, op: 'egress', args: { context: { ...baseContext, configuredEndpoint: endpoint + '/v1', actualRequestUrl: endpoint + '/v1/chat' } } });
  assert.equal((pathOk.result as { allowedItems: unknown[] }).allowedItems.length, 1);
  const pathBad = await pathTrusted.handle({ id: 4, op: 'egress', args: { context: { ...baseContext, configuredEndpoint: endpoint + '/v1', actualRequestUrl: endpoint + '/v1evil' } } });
  assert.equal((pathBad.result as { allowedItems: unknown[] }).allowedItems.length, 0);
  const lan = new BridgeDispatcher(core, 'state.json', undefined, { trustedModelEndpoints: ['http://192.168.1.5:8080'] });
  const lanResp = await lan.handle({ id: 5, op: 'egress', args: { context: { ...baseContext, configuredEndpoint: 'http://192.168.1.5:8080', actualRequestUrl: 'http://192.168.1.5:8080/v1/chat' } } });
  assert.equal((lanResp.result as { allowedItems: unknown[] }).allowedItems.length, 0);
});


test('bridge: promote_candidates confirms a candidate through the audited owner path', async () => {
  const core = makeCore();
  const source = await addSource(core, { rawText: 'I like pears.' });
  const snapshot = await core.captureSnapshot({ runId: 'bridge-candidate-run', cycle: 'manual' });
  const receipt = await core.commitProposal(buildProposal(snapshot, [spanOf(source)], { content: 'user likes pears', topicSlot: 'preference.fruit' }));
  assert.equal(receipt.resultingStatus, 'candidate');
  const candidateId = receipt.itemId as string;
  const dispatcher = new BridgeDispatcher(core, 'state.json');
  const promoted = await dispatcher.handle({ id: 21, op: 'promote_candidates', args: { itemIds: [candidateId], actor: 'owner-bridge-test' } });
  assert.equal(promoted.ok, true);
  const result = promoted.result as { promotedIds: string[]; skipped: Array<{ reason: string }>; auditId?: string };
  assert.deepEqual(result.promotedIds, [candidateId]);
  assert.equal(result.skipped.length, 0);
  assert.ok(result.auditId);
  assert.equal(core.readState().items[candidateId]?.status, 'active');
  assert.equal(core.readState().promotionAudits?.at(-1)?.actor, 'owner-bridge-test');
  const again = await dispatcher.handle({ id: 22, op: 'promote_candidates', args: { itemIds: [candidateId] } });
  assert.equal(again.ok, true);
  assert.equal((again.result as { promotedIds: string[] }).promotedIds.length, 0);
  assert.equal((again.result as { skipped: Array<{ reason: string }> }).skipped[0]?.reason, 'not_candidate:active');
  const empty = await dispatcher.handle({ id: 23, op: 'promote_candidates', args: { itemIds: [] } });
  assert.equal(empty.ok, false);
});
