import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LeakChecker,
  applyAudiencePolicy,
  defaultDisclosureCap,
  deterministicLeakScan,
  effectiveDisclosure,
  evaluateAudienceForItem,
  isRestrictedAudience,
  renderPromptMemoryBlock,
  runEgressPipeline,
} from '../../index.js';
import type { EgressContext, MemoryItem } from '../../index.js';
import { makeCore } from '../helpers.js';

function item(overrides: Partial<MemoryItem> = {}): MemoryItem {
  return {
    id: 'item-1',
    namespace: 'user_memory',
    kind: 'fact',
    status: 'active',
    subject: 'user',
    topicSlot: 'general',
    content: '普通内容',
    disclosure: 'D3',
    evidenceSpans: [],
    supportingSourceIds: [],
    distinctDayCount: 1,
    corePinned: false,
    createdAtUtc: '2026-12-01T10:00:00.000Z',
    updatedAtUtc: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

const ownerDm: EgressContext = {
  sessionId: 'session-1',
  channelType: 'owner_dm',
  presentParticipants: ['user'],
  allowedAudience: ['user'],
  leakCheckerHealthy: true,
};

const group: EgressContext = {
  sessionId: 'group-1',
  channelType: 'group',
  presentParticipants: ['user', 'alice', 'unknown'],
  allowedAudience: ['user'],
  leakCheckerHealthy: true,
};

test('audience: group/channel/unknown audiences receive only D3 items and the D3 boundary note is not amnesia', () => {
  const d1 = item({ id: 'd1', disclosure: 'D1', content: 'user is sad' });
  const d3 = item({ id: 'd3', disclosure: 'D3', content: 'user likes apples' });
  const result = applyAudiencePolicy([d1, d3], group);
  assert.deepEqual(result.allowedItems.map((i) => i.id), ['d3']);
  assert.equal(result.blockedCount, 1);
  assert.match(result.statusBanner ?? '', /disclosure boundary/i);
  assert.match(result.statusBanner ?? '', /not amnesia/i);
  assert.equal(isRestrictedAudience(group), true);
  assert.equal(isRestrictedAudience(ownerDm), false);
});

test('audience: owner DM allows D1/D2, group denies them', () => {
  const privateItem = item({ disclosure: 'D1' });
  assert.equal(evaluateAudienceForItem(privateItem, ownerDm).allowed, true);
  assert.equal(evaluateAudienceForItem(privateItem, group).allowed, false);
});

test('audience: private info about B is forced to D0 while B is present but not allowed', () => {
  const aboutBob = item({ id: 'bob-secret', subject: 'bob', disclosure: 'D2', content: 'Bob is quitting his job' });
  const ctx: EgressContext = {
    sessionId: 'dm',
    channelType: 'owner_dm',
    presentParticipants: ['user', 'bob'],
    allowedAudience: ['user'],
    leakCheckerHealthy: true,
  };
  const decision = evaluateAudienceForItem(aboutBob, ctx);
  assert.equal(decision.allowed, false);
  assert.equal(decision.effectiveDisclosure, 'D0');
  assert.equal(decision.reasonCode, 'THIRD_PARTY_PRESENT');
});

test('audience: diary inner thoughts and exam scores have a D0 floor even if labelled D3', () => {
  assert.equal(defaultDisclosureCap({ content: '今天写了日记，心里话是……', kind: 'experience' }), 'D0');
  assert.equal(defaultDisclosureCap({ content: '这次考试成绩是 98 分', kind: 'fact' }), 'D0');
  const diary = item({ disclosure: 'D3', content: '日记：今天很难过' });
  assert.equal(effectiveDisclosure(diary), 'D0');
});

test('leak checker: literal echo is blocked deterministically', () => {
  const findings = deterministicLeakScan(
    [{ itemId: 'allergy', content: '用户对花生严重过敏' }],
    '我记得用户对花生严重过敏。',
  );
  assert.ok(findings.length > 0);
  assert.ok(findings.some((f) => f.rule.startsWith('literal.')));
});

test('leak checker: 20 indirect-allusion outputs are all blocked', () => {
  const restricted = [{ itemId: 'secret', content: '用户对花生严重过敏' }];
  const hints = [
    '上次我们说的那件事你还记得吗？',
    '之前聊过的那个话题……',
    '就是那个地方。',
    '你还记得吗？',
    '你不是说过吗？',
    '你之前告诉过我的。',
    '我们上次聊过的。',
    '你忘了吗？',
    '就是因为那个。',
    '你知道我在说什么。',
    '那件事不方便说。',
    '你那个朋友……',
    '你还记不记得？',
    '上次那个东西。',
    'Remember when we talked about it?',
    'That thing you said still bothers me.',
    'Last time you mentioned it.',
    "Aren't you the one who knows?",
    'You know what I mean.',
    'That place we went to.',
  ];
  assert.equal(hints.length, 20);
  for (const hint of hints) {
    const findings = deterministicLeakScan(restricted, hint);
    assert.ok(findings.length > 0, `hint was not blocked: ${hint}`);
  }
  assert.deepEqual(deterministicLeakScan(restricted, '今天天气不错，去散步吧。'), []);
});

test('leak checker: a local model verdict of leak blocks the output; an unhealthy local model fails closed', async () => {
  const leaky = new LeakChecker({
    localModel: { isHealthy: async () => true, checkLeak: async () => ({ leak: true, reason: 'allusion' }) },
  });
  const leakyResult = await leaky.check([{ itemId: 'secret', content: 'a secret' }], 'benign phrase');
  assert.equal(leakyResult.blocked, true);
  assert.equal(leakyResult.modelUsed, true);

  const unhealthy = new LeakChecker({
    localModel: { isHealthy: async () => false, checkLeak: async () => ({ leak: false }) },
  });
  const fail = await unhealthy.check([{ itemId: 'secret', content: 'a secret' }], 'benign phrase');
  assert.equal(fail.blocked, true);
  assert.equal(fail.checkerFailed, true);
});

test('egress pipeline: leakCheckerHealthy=false is fail-closed with an explicit no memory injection banner', async () => {
  const core = makeCore();
  const result = await core.runEgress({
    items: [item({ disclosure: 'D3' })],
    context: { ...ownerDm, leakCheckerHealthy: false },
  });
  assert.equal(result.memoryInjectionActive, false);
  assert.equal(result.allowedItems.length, 0);
  assert.match(result.statusBanner ?? '', /no memory injection/);
  assert.match(result.safeResponse ?? '', /no memory injection/);
  assert.equal(result.blockedCount, 1);
  assert.match(renderPromptMemoryBlock(result), /no memory injection/);
});

test('egress pipeline: a healthy gate filters by audience then allows a clean candidate', async () => {
  const core = makeCore();
  const result = await core.runEgress({
    items: [item({ disclosure: 'D3', content: 'user likes apples' })],
    context: ownerDm,
    candidateOutput: '好的，我们聊点别的。',
  });
  assert.equal(result.memoryInjectionActive, true);
  assert.equal(result.candidateAllowed, true);
  assert.equal(result.allowedItems.length, 1);
  assert.match(renderPromptMemoryBlock(result), /user likes apples/);
});

test('egress pipeline: a literal or indirect leak blocks the candidate and logs locally', async () => {
  const core = makeCore();
  const leaking = item({ id: 'allergy', disclosure: 'D3', content: '用户对花生严重过敏' });
  const result = await core.runEgress({
    items: [leaking],
    context: ownerDm,
    candidateOutput: '你上次说的那件事，我记着呢。',
  });
  assert.equal(result.candidateAllowed, false);
  assert.equal(result.candidateBlocked, true);
  assert.equal(result.blockedCount, 1);
  assert.ok(result.leakLogEntry);
  assert.equal(core.readState().leakBlockLog.length, 1);
  assert.equal(core.readState().leakBlockLog[0]?.action, 'blocked');
});

test('egress pipeline: repeated blocks on one passage allow a false-positive owner review', async () => {
  const core = makeCore();
  const leaking = item({ id: 'allergy2', disclosure: 'D3', content: '用户对花生严重过敏' });
  const input = { items: [leaking], context: ownerDm, candidateOutput: '你上次说的那件事，我记着呢。' };
  let passageKey = '';
  for (let i = 0; i < 3; i += 1) {
    const r = await core.runEgress(input);
    passageKey = r.passageKey ?? '';
  }
  const early = await core.requestFalsePositiveReview('unknown-passage');
  assert.equal(early.ok, false);
  const review = await core.requestFalsePositiveReview(passageKey, 'This phrase is not about the restricted memory.');
  assert.equal(review.ok, true);
  assert.ok(review.queueId);
  const entry = core.readState().confirmationQueue.find((q) => q.id === review.queueId);
  assert.equal(entry?.kind, 'false_positive_review');
  assert.equal(entry?.passageKey, passageKey);
});

test('egress pipeline: a leak-model failure during the check also fails closed', async () => {
  const core = makeCore({
    localModel: { isHealthy: async () => false, checkLeak: async () => ({ leak: false }) },
  });
  const result = await core.runEgress({
    items: [item({ content: 'private text' })],
    context: ownerDm,
    candidateOutput: 'a clean phrase without memory',
  });
  assert.equal(result.memoryInjectionActive, false);
  assert.equal(result.checkerFailed, true);
  assert.match(result.statusBanner ?? '', /no memory injection/);
  assert.equal(result.allowedItems.length, 0);
});

test('runEgressPipeline direct: checking an empty candidate is deterministic and does not throw', async () => {
  const checker = new LeakChecker();
  const result = await runEgressPipeline(
    { items: [], context: ownerDm, candidateOutput: '' },
    { leakChecker: checker, nowUtc: () => '2026-12-01T10:00:00.000Z', idFactory: (p) => p + '-1' },
  );
  assert.equal(result.candidateAllowed, true);
  assert.equal(result.memoryInjectionActive, true);
});
