import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateDreamingTokens } from '../../index.js';
import { makeCore, seedTwoDayFact } from '../helpers.js';

function fakeModel(proposals: unknown[]) {
  return {
    isHealthy: async () => true,
    checkLeak: async () => ({ leak: false }),
    runFencedJsonTask: async <T,>(_input: unknown) =>
      ({ ok: true as const, value: { proposals } as unknown as T }),
  };
}

const DREAMING_ENDPOINT = 'http://127.0.0.1:8080';
const DREAMING_ROUTING = {
  trustedEndpoints: [DREAMING_ENDPOINT],
  candidates: [{ modelId: 'fake-local-model', configuredEndpoint: DREAMING_ENDPOINT, actualRequestUrl: DREAMING_ENDPOINT + '/v1/chat/completions' }],
};
function makeDreamingCore() {
  return makeCore({ dreamingModelRouting: DREAMING_ROUTING });
}

const validDraft = (sourceId: string) => ({
  candidateKind: 'fact', subject: 'user', topicSlot: 'preference.food',
  content: 'user finds apples appealing', reason: 'dreaming synthesis',
  evidenceSpans: [{ sourceId, quotedText: 'I like apples.' }],
});

function attachModel(core: ReturnType<typeof makeCore>, model: unknown): void {
  (core as unknown as { localModel: unknown }).localModel = model;
}

test('dreaming cycle: bounded snapshot → model → normal commit gate → candidate item', async () => {
  const core = makeDreamingCore();
  const seeded = await seedTwoDayFact(core);
  attachModel(core, fakeModel([validDraft(seeded.first.id)]));
  const before = Object.keys(core.readState().items).length;
  const result = await core.runDreamingCycle({ cycle: 'small', runId: 'dream-run-1', maxItems: 5 });
  assert.equal(result.status, 'completed');
  assert.equal(result.acceptedCount, 1);
  assert.equal(result.rejectedCount, 0);
  assert.equal(Object.keys(core.readState().items).length, before + 1);
  assert.ok(Object.values(core.readState().items).some((i) => i.content === 'user finds apples appealing'));
  assert.ok(core.readState().snapshots['dream-run-1']);
});

test('dreaming cycle: malformed quote is rejected without a partial item', async () => {
  const core = makeDreamingCore();
  await seedTwoDayFact(core);
  attachModel(core, fakeModel([{ ...validDraft('missing'), evidenceSpans: [{ sourceId: 'missing', quotedText: 'nope' }] }]));
  const before = Object.keys(core.readState().items).length;
  const result = await core.runDreamingCycle({ cycle: 'small', runId: 'dream-bad-quote' });
  assert.equal(result.status, 'completed');
  assert.equal(result.acceptedCount, 0);
  assert.equal(result.rejectedCount, 1);
  assert.equal(Object.keys(core.readState().items).length, before);
});

test('dreaming cycle: more proposals than the small budget commits nothing', async () => {
  const core = makeDreamingCore();
  const seeded = await seedTwoDayFact(core);
  attachModel(core, fakeModel(Array.from({ length: 31 }, () => validDraft(seeded.first.id))));
  const before = Object.keys(core.readState().items).length;
  const result = await core.runDreamingCycle({ cycle: 'small', runId: 'dream-over-budget' });
  assert.equal(result.status, 'budget_exceeded');
  assert.equal(result.acceptedCount, 0);
  assert.equal(Object.keys(core.readState().items).length, before);
});

test('dreaming scheduler: no model is a pure no-op; completed cycle throttles until force', async () => {
  const bare = makeCore();
  assert.equal((await bare.dreamingTick()).status, 'skipped_model_unavailable');
  assert.equal(bare.readState().meta['dreaming:lastAttemptAtUtc'], undefined);

  const core = makeDreamingCore();
  await seedTwoDayFact(core);
  attachModel(core, fakeModel([]));
  const first = await core.dreamingTick({ force: true, runId: 'tick-1' });
  assert.equal(first.status, 'completed');
  assert.ok(core.readState().meta['dreaming:lastAttemptAtUtc']);
  const due = await core.dreamingTick();
  assert.equal(due.status, 'not_due');
  const forced = await core.dreamingTick({ force: true, runId: 'tick-2' });
  assert.equal(forced.status, 'completed');
});


test('dreaming token estimate: CJK code points count ~1 token, not length/4', () => {
  assert.equal(estimateDreamingTokens('你好世界'), 4);
  assert.equal(estimateDreamingTokens('abcd'), 1);
  assert.ok(estimateDreamingTokens('你好世界你好世界') > '你好世界你好世界'.length / 4);
});
