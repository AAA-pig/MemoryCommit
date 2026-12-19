import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeDispatcher } from '../../bridge/bridge.js';
import { OWNER_DELETION_ACTOR, makeCore, seedTwoDayFact } from '../helpers.js';

const SCOPE = { kind: 'supervisor_review' as const, targets: ['review_gate_rejection_codes'] };

test('Increment 3 local interface: probes are structured, raw-content-free and readiness distinguishes degraded/local-model state', async () => {
  const core = makeCore();
  const dispatcher = new BridgeDispatcher(core, 'state.json');
  const live = await dispatcher.handle({ id: 1, op: 'liveness_probe', args: {} });
  assert.equal(live.ok, true);
  const liveness = live.result as { probe: string; alive: boolean; nowUtc: string; uptimeMs: number };
  assert.equal(liveness.probe, 'liveness'); assert.equal(liveness.alive, true);
  assert.equal(typeof liveness.uptimeMs, 'number'); assert.ok(liveness.nowUtc.length > 0);
  assert.equal(JSON.stringify(live.result).includes('statePath'), false);
  const ready = await dispatcher.handle({ id: 2, op: 'readiness_probe', args: {} });
  assert.equal(ready.ok, true);
  const readiness = ready.result as { probe: string; ready: boolean; degraded: boolean; checks: Record<string, boolean>; reasons: string[] };
  assert.equal(readiness.probe, 'readiness'); assert.equal(readiness.ready, true); assert.equal(readiness.degraded, true);
  assert.equal(readiness.checks.localModelConfigured, false);
  assert.ok(readiness.reasons.includes('local_model_not_configured'));
  assert.equal(JSON.stringify(ready.result).includes('statePath'), false);
  const unlike = await dispatcher.handle({ id: 3, op: 'readiness_probe', args: { extra: true } });
  assert.equal(unlike.ok, false);
  const junk = await dispatcher.handle({ id: 4, op: 'liveness_probe', args: { extra: true } });
  assert.equal(junk.ok, false);

  const healthy = makeCore({ localModel: { isHealthy: async () => true, checkLeak: async () => ({ leak: false }) } });
  const healthyProbe = await new BridgeDispatcher(healthy, 'state.json').handle({ id: 5, op: 'readiness_probe', args: {} });
  const healthyResult = healthyProbe.result as { degraded: boolean; checks: Record<string, boolean>; reasons: string[] };
  assert.equal(healthyResult.degraded, false);
  assert.equal(healthyResult.checks.leakCheckerHealthy, true);
  assert.deepEqual(healthyResult.reasons, []);
});

test('Increment 3 local interface: supervision_snapshot is owner-channel-gated, read-only and content-free', async () => {
  const core = makeCore();
  await seedTwoDayFact(core);
  await core.submitEvolutionRequest({ requestedBy: 'model', title: 'SECRET_DEPLOY_TITLE', rationaleCode: 'supervisor_recommendation', scope: SCOPE, expiresAtUtc: '2026-12-01T12:00:00.000Z' }, OWNER_DELETION_ACTOR);
  const dispatcher = new BridgeDispatcher(core, 'state.json');
  const before = JSON.stringify(core.readState());
  const deniedGroup = await dispatcher.handle({ id: 1, op: 'supervision_snapshot', args: { actor: { ...OWNER_DELETION_ACTOR, channelType: 'group' } } });
  assert.equal(deniedGroup.ok, true);
  assert.equal((deniedGroup.result as { ok: boolean; reasonCode?: string }).ok, false);
  assert.equal((deniedGroup.result as { reasonCode?: string }).reasonCode, 'OWNER_CHANNEL_REQUIRED');
  assert.equal(JSON.stringify(core.readState()), before);
  const missingActor = await dispatcher.handle({ id: 2, op: 'supervision_snapshot', args: {} });
  assert.equal(missingActor.ok, false);
  const result = await dispatcher.handle({ id: 3, op: 'supervision_snapshot', args: { actor: OWNER_DELETION_ACTOR } });
  assert.equal(result.ok, true);
  const snapshot = result.result as { ok: boolean; schema: string; counts: { items: number; evolutionRequests: number }; evolutionStatusCounts: Record<string, number>; supervisor: { counts: { evolutionEvents: number } }; readiness: { ready: boolean } };
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.schema, 'local-supervision/v1');
  assert.equal(snapshot.counts.items, 1); assert.equal(snapshot.counts.evolutionRequests, 1);
  assert.equal(snapshot.evolutionStatusCounts.proposed, 1);
  assert.ok(snapshot.supervisor.counts.evolutionEvents >= 1);
  assert.equal(snapshot.readiness.ready, true);
  const text = JSON.stringify(result.result);
  assert.equal(text.includes('SECRET_DEPLOY_TITLE'), false);
  assert.equal(text.includes('user likes apples'), false);
  assert.equal(text.includes('statePath'), false);
  assert.equal(JSON.stringify(core.readState()), before);
});

test('Increment 3 local interface: graceful shutdown is owner-gated, idempotent and flips readiness while liveness stays true', async () => {
  const core = makeCore();
  const dispatcher = new BridgeDispatcher(core, 'state.json');
  const denied = await dispatcher.handle({ id: 1, op: 'request_graceful_shutdown', args: { actor: { ...OWNER_DELETION_ACTOR, authenticated: false } } });
  assert.equal(denied.ok, true);
  assert.equal((denied.result as { ok: boolean }).ok, false);
  assert.equal(dispatcher.isShutdownRequested(), false);
  const accepted = await dispatcher.handle({ id: 2, op: 'request_graceful_shutdown', args: { actor: OWNER_DELETION_ACTOR } });
  const outcome = accepted.result as { ok: boolean; accepted: boolean; alreadyRequested: boolean };
  assert.equal(outcome.ok, true); assert.equal(outcome.accepted, true); assert.equal(outcome.alreadyRequested, false);
  assert.equal(dispatcher.isShutdownRequested(), true);
  const again = await dispatcher.handle({ id: 3, op: 'request_graceful_shutdown', args: { actor: OWNER_DELETION_ACTOR } });
  assert.equal((again.result as { alreadyRequested: boolean }).alreadyRequested, true);
  const live = await dispatcher.handle({ id: 4, op: 'liveness_probe', args: {} });
  assert.equal((live.result as { alive: boolean }).alive, true);
  const ready = await dispatcher.handle({ id: 5, op: 'readiness_probe', args: {} });
  const readiness = ready.result as { ready: boolean; reasons: string[] };
  assert.equal(readiness.ready, false);
  assert.ok(readiness.reasons.includes('shutdown_requested'));
  const wrong = await dispatcher.handle({ id: 6, op: 'request_graceful_shutdown', args: { actor: OWNER_DELETION_ACTOR, extra: true } });
  assert.equal(wrong.ok, false);
});
