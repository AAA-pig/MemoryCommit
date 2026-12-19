import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyModelEndpoint,
  decideModelAccess,
  filterItemsForModelTrust,
  parseTrustedModelEndpointAllowlist,
} from '../../model/model-access-policy.js';
import { evaluateAudienceForItem } from '../../core/gate-egress/audience-policy.js';
import type { EgressContext, MemoryItem } from '../../index.js';
import { makeCore } from '../helpers.js';

const TRUSTED = 'http://127.0.0.1:8080';
const TRUSTED_REQUEST = 'http://127.0.0.1:8080/v1/chat/completions';

function item(id: string, disclosure: MemoryItem['disclosure'], content = `content-${id}`): MemoryItem {
  return {
    id, namespace: 'user_memory', kind: 'fact', status: 'active', subject: 'owner', topicSlot: 't',
    content, disclosure, evidenceSpans: [], supportingSourceIds: [], distinctDayCount: 1, corePinned: false,
    createdAtUtc: '2026-12-01T00:00:00.000Z', updatedAtUtc: '2026-12-01T00:00:00.000Z',
  };
}

const ownerDm = (trust: EgressContext['modelTrust'], enabled?: boolean): EgressContext => ({
  sessionId: 's', channelType: 'owner_dm', presentParticipants: ['owner'], allowedAudience: ['owner'], leakCheckerHealthy: false,
  ...(trust !== undefined ? { modelTrust: trust } : {}),
  ...(enabled !== undefined ? { remoteD1Enabled: enabled } : {}),
});

test('endpoint trust: only allowlisted literal 127.0.0.1 with matching actual destination is trusted', () => {
  const trusted = classifyModelEndpoint({ configuredEndpoint: TRUSTED, actualRequestUrl: TRUSTED_REQUEST, trustedEndpoints: [TRUSTED] });
  assert.equal(trusted.category, 'trusted_local');
  assert.equal(trusted.allowlisted, true);
  assert.equal(trusted.endpointIdentity, TRUSTED);
  assert.equal(classifyModelEndpoint({ configuredEndpoint: TRUSTED, actualRequestUrl: TRUSTED_REQUEST, trustedEndpoints: [] }).category, 'unknown');
  assert.equal(classifyModelEndpoint({ configuredEndpoint: 'http://localhost:8080', actualRequestUrl: 'http://localhost:8080/v1/chat', trustedEndpoints: ['http://localhost:8080'] }).category, 'unknown');
  assert.equal(classifyModelEndpoint({ configuredEndpoint: 'http://192.168.1.10:8080', actualRequestUrl: 'http://192.168.1.10:8080/v1/chat', trustedEndpoints: ['http://192.168.1.10:8080'] }).category, 'remote');
  assert.equal(classifyModelEndpoint({ configuredEndpoint: TRUSTED, actualRequestUrl: 'http://127.0.0.1:9999/v1/chat/completions', trustedEndpoints: [TRUSTED] }).category, 'unknown');
  assert.equal(classifyModelEndpoint({ configuredEndpoint: TRUSTED, actualRequestUrl: 'http://evil.example/v1/chat/completions', trustedEndpoints: [TRUSTED] }).category, 'unknown');
  assert.equal(classifyModelEndpoint({ configuredEndpoint: TRUSTED, actualRequestUrl: TRUSTED_REQUEST, trustedEndpoints: [TRUSTED], redirected: true }).category, 'unknown');
  assert.equal(classifyModelEndpoint({ configuredEndpoint: TRUSTED, trustedEndpoints: [TRUSTED] }).category, 'unknown');
  assert.equal(classifyModelEndpoint({ configuredEndpoint: 'ftp://127.0.0.1:8080', actualRequestUrl: TRUSTED_REQUEST, trustedEndpoints: ['ftp://127.0.0.1:8080'] }).category, 'unknown');
  assert.deepEqual(parseTrustedModelEndpointAllowlist('http://127.0.0.1:8080, http://127.0.0.1:8081'), ['http://127.0.0.1:8080', 'http://127.0.0.1:8081']);
  assert.deepEqual(parseTrustedModelEndpointAllowlist(undefined), []);
});

test('model trust egress: D0 needs trusted_local; remote D1 only owner DM and owner switch; contested still blocked', () => {
  const d0 = item('d0', 'D0');
  assert.equal(evaluateAudienceForItem(d0, ownerDm('trusted_local')).allowed, true);
  assert.equal(evaluateAudienceForItem(d0, ownerDm('remote')).reasonCode, 'MODEL_TRUST_D0');
  assert.equal(evaluateAudienceForItem(d0, ownerDm('unknown')).allowed, false);
  assert.equal(evaluateAudienceForItem(d0, ownerDm(undefined)).allowed, false);
  const d1 = item('d1', 'D1');
  assert.equal(evaluateAudienceForItem(d1, ownerDm('remote', true)).allowed, true);
  assert.equal(evaluateAudienceForItem(d1, ownerDm('remote', false)).reasonCode, 'REMOTE_MODEL_D1_DISABLED');
  assert.equal(evaluateAudienceForItem(d1, { ...ownerDm('remote', true), channelType: 'group' }).allowed, false);
  assert.equal(evaluateAudienceForItem(d1, ownerDm('unknown', true)).reasonCode, 'MODEL_TRUST_UNKNOWN_D1');
  assert.equal(evaluateAudienceForItem(item('d2', 'D2'), ownerDm('remote', true)).allowed, true);
  assert.equal(evaluateAudienceForItem(item('d3', 'D3'), ownerDm('unknown', true)).allowed, true);
  const contested = { ...item('c', 'D3'), status: 'contested' as const };
  assert.equal(evaluateAudienceForItem(contested, ownerDm('trusted_local')).reasonCode, 'CONTESTED');
});

test('model routing: raw archive extraction prefers trusted local, skips without opt-in, exception is explicit', () => {
  const remote = { modelId: 'remote-a', configuredEndpoint: 'https://api.example.com', actualRequestUrl: 'https://api.example.com/v1/chat' };
  const local = { modelId: 'local-a', configuredEndpoint: TRUSTED, actualRequestUrl: TRUSTED_REQUEST };
  const noCandidate = decideModelAccess({ task: 'raw_archive_extraction', candidates: [], trustedEndpoints: [TRUSTED] });
  assert.equal(noCandidate.skipped, true);
  assert.equal(noCandidate.reason, 'no_eligible_model');
  const localChosen = decideModelAccess({ task: 'raw_archive_extraction', candidates: [remote, local], trustedEndpoints: [TRUSTED] });
  assert.equal(localChosen.allowed, true);
  assert.equal(localChosen.modelId, 'local-a');
  assert.equal(localChosen.trustCategory, 'trusted_local');
  assert.equal(localChosen.audit.exceptionPolicyEnabled, false);
  const remoteOnly = decideModelAccess({ task: 'raw_archive_extraction', candidates: [remote], trustedEndpoints: [TRUSTED] });
  assert.equal(remoteOnly.allowed, false);
  assert.equal(remoteOnly.reason, 'remote_archive_extraction_opt_in_disabled');
  const opted = decideModelAccess({ task: 'raw_archive_extraction', candidates: [remote], trustedEndpoints: [TRUSTED], settings: { remoteArchiveExtractionEnabled: true } });
  assert.equal(opted.allowed, true);
  assert.equal(opted.trustCategory, 'remote');
  assert.equal(opted.audit.exceptionPolicyEnabled, true);
  assert.equal(opted.audit.reason, 'remote_archive_extraction_opt_in');
});

test('model routing: item analysis filters D0/D1 before untrusted snapshot and audit never stores raw content', () => {
  const items = [item('d0', 'D0', 'SECRET_RAW_CONTENT_0'), item('d1', 'D1', 'SECRET_RAW_CONTENT_1'), item('d2', 'D2'), item('d3', 'D3')];
  const remote = { modelId: 'remote-a', configuredEndpoint: 'https://api.example.com', actualRequestUrl: 'https://api.example.com/v1/chat' };
  const decision = decideModelAccess({ task: 'memory_item_analysis', candidates: [remote], items, nowUtc: '2026-12-01T00:00:00.000Z' });
  assert.equal(decision.allowed, true);
  assert.deepEqual(decision.allowedItems.map((i) => i.id), ['d2', 'd3']);
  assert.deepEqual(decision.excludedItemIds, ['d0', 'd1']);
  assert.deepEqual(decision.audit.allowedItemIds, ['d2', 'd3']);
  assert.equal(JSON.stringify(decision.audit).includes('SECRET_RAW_CONTENT'), false);
  assert.equal(decision.audit.taskType, 'memory_item_analysis');
  assert.equal(decision.audit.trustCategory, 'remote');
  assert.equal(decision.audit.policyDecision, 'allowed');
  const trusted = { modelId: 'local-a', configuredEndpoint: TRUSTED, actualRequestUrl: TRUSTED_REQUEST };
  const local = decideModelAccess({ task: 'memory_item_analysis', candidates: [remote, trusted], trustedEndpoints: [TRUSTED], items });
  assert.equal(local.trustCategory, 'trusted_local');
  assert.equal(local.allowedItems.length, 4);
  const noItems = decideModelAccess({ task: 'memory_item_analysis', candidates: [remote], items: [items[0]!] });
  assert.equal(noItems.skipped, true);
  assert.equal(noItems.reason, 'no_eligible_items');
  assert.deepEqual(filterItemsForModelTrust(items, 'unknown').allowedItems.map((i) => i.id), ['d2', 'd3']);
  const unknownOnly = decideModelAccess({ task: 'memory_item_analysis', candidates: [{ modelId: 'x', configuredEndpoint: 'localhost', actualRequestUrl: 'http://localhost:1' }], items });
  assert.equal(unknownOnly.trustCategory, 'unknown');
});

test('model trust owner switch persists in Core and gates egress D1 immediately; archive opt-in defaults off', async () => {
  const core = makeCore();
  await core.store.transact((draft) => { draft.items['d1'] = item('d1', 'D1'); draft.items['d0'] = item('d0', 'D0'); });
  const remoteContext = { ...ownerDm('remote', true), sessionId: 's' };
  const initial = await core.runEgress({ items: [core.readState().items['d1']!], context: remoteContext });
  assert.deepEqual(initial.allowedItems.map((x) => x.id), ['d1']);
  assert.equal(core.getModelAccessSettings().remoteD1Enabled, true);
  assert.equal(core.getModelAccessSettings().remoteArchiveExtractionEnabled, false);
  await core.setRemoteD1DisclosureEnabled(false);
  const disabled = await core.runEgress({ items: [core.readState().items['d1']!], context: remoteContext });
  assert.equal(disabled.allowedItems.length, 0);
  assert.equal(core.getModelAccessSettings().remoteD1Enabled, false);
  await core.setRemoteD1DisclosureEnabled(true);
  assert.equal((await core.runEgress({ items: [core.readState().items['d1']!], context: remoteContext })).allowedItems.length, 1);
  const d0Blocked = await core.runEgress({ items: [core.readState().items['d0']!], context: remoteContext });
  assert.equal(d0Blocked.allowedItems.length, 0);
  await core.setRemoteArchiveExtractionEnabled(true);
  assert.equal(core.getModelAccessSettings().remoteArchiveExtractionEnabled, true);
  await core.setRemoteArchiveExtractionEnabled(false);
  assert.equal(core.getModelAccessSettings().remoteArchiveExtractionEnabled, false);
});

test('endpoint trust: Qwen client sets redirect:error and rejects a changed response destination', async () => {
  const { QwenLocalModelClient } = await import('../../index.js');
  let seen: RequestInit | undefined;
  const good = new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 });
  const client = new QwenLocalModelClient({
    endpoint: TRUSTED,
    fetchImpl: (async (_input: unknown, init?: RequestInit) => { seen = init; return good; }) as unknown as typeof fetch,
  });
  assert.equal(await client.isHealthy(), true);
  assert.equal(seen?.redirect, 'error');
  await client.complete('hi');
  assert.equal(seen?.redirect, 'error');

  const changed = { ok: true, status: 200, url: 'https://evil.example/health' } as unknown as Response;
  const badClient = new QwenLocalModelClient({
    endpoint: TRUSTED,
    fetchImpl: (async () => changed) as unknown as typeof fetch,
  });
  assert.equal(await badClient.isHealthy(), false);
  await assert.rejects(() => badClient.complete('hi'), /changed destination/);
});
