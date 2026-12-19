import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeDispatcher } from '../../bridge/bridge.js';
import { OWNER_DELETION_ACTOR, makeCore, seedTwoDayFact } from '../helpers.js';
import type { EvolutionActor, EvolutionRequestOutcome } from '../../core/types/evolution-request.js';

const OWNER: EvolutionActor = OWNER_DELETION_ACTOR;
const MODEL: EvolutionActor = { id: 'model-7', isOwner: false, authenticated: true, channelType: 'owner_dm', actorType: 'model' };
const SCOPE = { kind: 'supervisor_review' as const, targets: ['review_gate_rejection_codes'] };

async function submit(core: ReturnType<typeof makeCore>, now: string, extra: Record<string, unknown> = {}) {
  return core.submitEvolutionRequest({
    requestedBy: 'model', title: 'SECRET_TITLE_SENTINEL_9f3a', rationaleCode: 'supervisor_recommendation',
    scope: SCOPE, expiresAtUtc: new Date(Date.parse(now) + 60 * 60_000).toISOString(), ...extra,
  }, OWNER);
}

test('EvolutionRequest: request -> approve -> execute is scope-bound, single-use and record-only', async () => {
  const now = '2026-12-20T10:00:00.000Z';
  const core = makeCore({ nowUtc: () => now });
  await seedTwoDayFact(core);
  const itemsBefore = JSON.stringify(core.readState().items);
  const policyBefore = JSON.stringify(core.policy);
  const submitted = await submit(core, now);
  assert.equal(submitted.ok, true);
  assert.equal(submitted.status, 'proposed');
  const req = submitted.request!;
  assert.equal(req.scopeDigest.length, 64);
  assert.deepEqual(req.scope, { kind: 'supervisor_review', targets: ['review_gate_rejection_codes'] });
  const early = await core.executeEvolutionRequest(req.requestId, OWNER, req.scopeDigest);
  assert.equal(early.ok, false);
  assert.equal(early.reasonCode, 'EVOLUTION_INVALID_TRANSITION');
  const badActor = await core.approveEvolutionRequest(req.requestId, { ...OWNER, isOwner: false }, req.scopeDigest);
  assert.equal(badActor.reasonCode, 'OWNER_CHANNEL_REQUIRED');
  const approved = await core.approveEvolutionRequest(req.requestId, OWNER, req.scopeDigest);
  assert.equal(approved.ok, true);
  assert.equal(approved.status, 'approved');
  const executed = await core.executeEvolutionRequest(req.requestId, OWNER, req.scopeDigest);
  assert.equal(executed.ok, true);
  assert.equal(executed.status, 'executed');
  assert.equal(executed.request?.executedAtUtc, now);
  assert.equal(executed.request?.executionCount, 1);
  const replay = await core.executeEvolutionRequest(req.requestId, OWNER, req.scopeDigest);
  assert.equal(replay.ok, false);
  assert.equal(replay.reasonCode, 'EVOLUTION_ALREADY_EXECUTED');
  const listed = await core.listEvolutionRequests(OWNER);
  assert.equal(listed.ok, true);
  assert.equal(listed.requests?.[0]?.status, 'executed');
  assert.equal(JSON.stringify(core.readState().items), itemsBefore);
  assert.equal(JSON.stringify(core.policy), policyBefore);
  const summary = core.summarizeSupervisorLedger();
  assert.ok(summary.counts.evolutionEvents >= 4);
  assert.ok((summary.evolutionDecisionCodes.submitted ?? 0) >= 1);
  assert.ok((summary.evolutionDecisionCodes.approved ?? 0) >= 1);
  assert.ok((summary.evolutionDecisionCodes.executed ?? 0) >= 1);
  assert.equal(JSON.stringify(core.readState().supervisorLedger).includes('SECRET_TITLE_SENTINEL'), false);
});

test('EvolutionRequest: scope mismatch rejects the request and an admin phrase cannot authorize a wider scope', async () => {
  const now = '2026-12-20T10:00:00.000Z';
  const core = makeCore({ nowUtc: () => now });
  const first = await submit(core, now);
  const wrongApproval = await core.approveEvolutionRequest(first.request!.requestId, OWNER, '9'.repeat(64));
  assert.equal(wrongApproval.ok, false);
  assert.equal(wrongApproval.reasonCode, 'EVOLUTION_SCOPE_MISMATCH');
  assert.equal(wrongApproval.status, 'rejected');
  assert.equal(core.readState().evolutionRequests[first.requestId!]?.rejectionCode, 'EVOLUTION_SCOPE_MISMATCH');
  const afterReject = await core.executeEvolutionRequest(first.requestId!, OWNER, first.request!.scopeDigest);
  assert.equal(afterReject.ok, false);
  const second = await submit(core, now);
  await core.approveEvolutionRequest(second.requestId!, OWNER, second.request!.scopeDigest);
  const adminPhrase = await core.executeEvolutionRequest(second.requestId!, OWNER, 'handle subsequent ones yourself');
  assert.equal(adminPhrase.ok, false);
  assert.equal(adminPhrase.reasonCode, 'EVOLUTION_SCOPE_MISMATCH');
  assert.equal(core.readState().evolutionRequests[second.requestId!]?.status, 'rejected');
  const replay = await core.executeEvolutionRequest(second.requestId!, OWNER, second.request!.scopeDigest);
  assert.equal(replay.ok, false);
  const wildcard = await submit(core, now, { scope: { kind: 'supervisor_review', targets: ['*'] }, expiresAtUtc: new Date(Date.parse(now) + 3600000).toISOString() });
  assert.equal(wildcard.ok, false);
  assert.equal(wildcard.reasonCode, 'EVOLUTION_INPUT_INVALID');
});

test('EvolutionRequest: explicit model objection declines; expiry is deterministic and cannot be approved afterwards', async () => {
  let now = '2026-12-20T10:00:00.000Z';
  const core = makeCore({ nowUtc: () => now });
  const first = await submit(core, now);
  const declined = await core.declineEvolutionRequest(first.requestId!, MODEL);
  assert.equal(declined.ok, true);
  assert.equal(declined.status, 'declined');
  assert.equal(declined.request?.decisionCode, 'MODEL_OBJECTION');
  const cannotApprove = await core.approveEvolutionRequest(first.requestId!, OWNER, first.request!.scopeDigest);
  assert.equal(cannotApprove.ok, false);
  assert.equal(cannotApprove.reasonCode, 'EVOLUTION_INVALID_TRANSITION');
  const second = await submit(core, now, { modelObjection: true });
  assert.equal(second.status, 'declined');
  assert.equal(second.request?.decisionCode, 'MODEL_OBJECTION');
  const expiring = await submit(core, now);
  now = '2026-12-20T11:00:01.000Z';
  const expired = await core.approveEvolutionRequest(expiring.requestId!, OWNER, expiring.request!.scopeDigest);
  assert.equal(expired.ok, false);
  assert.equal(expired.reasonCode, 'EVOLUTION_EXPIRED');
  assert.equal(expired.status, 'expired');
  assert.equal(core.readState().evolutionRequests[expiring.requestId!]?.status, 'expired');
  assert.deepEqual(await core.expireEvolutionRequests(), []);
});

test('EvolutionRequest bridge ops require owner auth, validate input, and pass a full lifecycle', async () => {
  const now = '2026-12-20T10:00:00.000Z';
  const core = makeCore({ nowUtc: () => now });
  const dispatcher = new BridgeDispatcher(core, 'state.json');
  const requestId = 'evo_000001';
  const missingActor = await dispatcher.handle({ id: 1, op: 'submit_evolution_request', args: { title: 'x', rationaleCode: 'x', scope: SCOPE, expiresAtUtc: '2026-12-20T11:00:00.000Z' } });
  assert.equal(missingActor.ok, false);
  const noAuth = await dispatcher.handle({ id: 2, op: 'submit_evolution_request', args: { actor: { ...OWNER, authenticated: false }, title: 'x', rationaleCode: 'x', scope: SCOPE, expiresAtUtc: '2026-12-20T11:00:00.000Z' } });
  assert.equal(noAuth.ok, true);
  assert.equal((noAuth.result as EvolutionRequestOutcome).ok, false);
  assert.equal((noAuth.result as EvolutionRequestOutcome).reasonCode, 'OWNER_CHANNEL_REQUIRED');
  const sub = await dispatcher.handle({ id: 3, op: 'submit_evolution_request', args: { actor: OWNER, requestedBy: 'model', title: 'Review a supervisor finding', rationaleCode: 'supervisor_recommendation', scope: SCOPE, expiresAtUtc: '2026-12-20T11:00:00.000Z' } });
  assert.equal(sub.ok, true);
  const submitted = sub.result as { ok: true; requestId: string; request: { scopeDigest: string } };
  assert.equal(submitted.requestId, requestId);
  const bad = await dispatcher.handle({ id: 4, op: 'approve_evolution_request', args: { actor: { ...OWNER, channelType: 'group' }, requestId, scopeDigest: submitted.request.scopeDigest } });
  assert.equal((bad.result as EvolutionRequestOutcome).reasonCode, 'OWNER_CHANNEL_REQUIRED');
  const approved = await dispatcher.handle({ id: 5, op: 'approve_evolution_request', args: { actor: OWNER, requestId, scopeDigest: submitted.request.scopeDigest } });
  assert.equal((approved.result as EvolutionRequestOutcome).status, 'approved');
  const executed = await dispatcher.handle({ id: 6, op: 'execute_evolution_request', args: { actor: OWNER, requestId, scopeDigest: submitted.request.scopeDigest } });
  assert.equal((executed.result as EvolutionRequestOutcome).status, 'executed');
  const listed = await dispatcher.handle({ id: 7, op: 'list_evolution_requests', args: { actor: OWNER } });
  assert.equal((listed.result as { requests: unknown[] }).requests.length, 1);
  assert.equal((await dispatcher.handle({ id: 8, op: 'list_evolution_requests', args: { actor: OWNER, limit: 0 } })).ok, false);
  assert.equal((await dispatcher.handle({ id: 9, op: 'list_evolution_requests', args: { actor: OWNER, extra: true } })).ok, false);
  const second = await dispatcher.handle({ id: 10, op: 'submit_evolution_request', args: { actor: OWNER, title: 'Second', rationaleCode: 'second_check', scope: SCOPE, expiresAtUtc: '2026-12-20T11:00:00.000Z' } });
  const secondId = (second.result as { requestId: string }).requestId;
  const objection = await dispatcher.handle({ id: 11, op: 'decline_evolution_request', args: { actor: MODEL, requestId: secondId } });
  assert.equal((objection.result as EvolutionRequestOutcome).status, 'declined');
  const afterObjection = await dispatcher.handle({ id: 12, op: 'approve_evolution_request', args: { actor: OWNER, requestId: secondId, scopeDigest: (second.result as { request: { scopeDigest: string } }).request.scopeDigest } });
  assert.equal((afterObjection.result as EvolutionRequestOutcome).reasonCode, 'EVOLUTION_INVALID_TRANSITION');
});
