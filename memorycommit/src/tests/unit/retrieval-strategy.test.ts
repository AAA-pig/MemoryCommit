import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAudienceForItem } from '../../core/gate-egress/audience-policy.js';
import { selectSelfEvalCases } from '../../core/retrieval/evaluation.js';
import { FIXED_NOW, makeCore, seedTwoDayFact } from '../helpers.js';

const ownerCtx = {
  sessionId: 's', channelType: 'owner_dm' as const, presentParticipants: ['owner'], allowedAudience: ['owner'], leakCheckerHealthy: false, modelTrust: 'trusted_local' as const,
};

test('retrieval strategy: recall includes contested; injection search and egress withhold it explicitly', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  assert.equal(core.searchForInjection('apples', 5)[0]?.item.id, id);
  await core.denyItem(id, 'owner says this is wrong');
  const internal = core.search('apples', 5);
  assert.equal(internal.length, 1);
  assert.equal(internal[0]?.item.status, 'contested');
  assert.equal(core.searchForInjection('apples', 5).length, 0);
  assert.equal(core.searchForInjection('apples', Number.NaN).length, 0);
  const decision = evaluateAudienceForItem(core.readState().items[id]!, ownerCtx);
  assert.equal(decision.allowed, false);
  assert.equal(decision.reasonCode, 'CONTESTED');
  const egress = await core.runEgress({ items: [core.readState().items[id]!], context: ownerCtx });
  assert.equal(egress.allowedItems.length, 0);
  assert.equal(egress.withheldItemIds?.includes(id), true);
});

test('retrieval evaluation: self-recall candidate selection is deterministic and excludes ineligible items', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const item = core.readState().items[id]!;
  const cases = selectSelfEvalCases([item], { sample: 30, nowUtc: FIXED_NOW });
  assert.equal(cases.length, 1);
  assert.equal(cases[0]?.caseId, `self:${id}`);
  assert.equal(cases[0]?.expectedIds[0], id);
  assert.equal(selectSelfEvalCases([item], { sample: 0, nowUtc: FIXED_NOW }).length, 0);
  assert.equal(selectSelfEvalCases([item], { sample: Number.NaN, nowUtc: FIXED_NOW }).length, 0);
  const exclusions = [
    { ...item, migrationRunId: 'legacy-run' },
    { ...item, autoSink: true },
    { ...item, status: 'archived' as const },
    { ...item, validToUtc: '2026-12-01T09:00:00.000Z' },
    { ...item, expiresAtUtc: '2026-12-01T09:00:00.000Z' },
    { ...item, content: '   ' },
  ];
  assert.equal(selectSelfEvalCases(exclusions, { sample: 30, nowUtc: FIXED_NOW }).length, 0);
  assert.equal(selectSelfEvalCases(exclusions, { sample: 30, nowUtc: FIXED_NOW }).length, 0);
});
