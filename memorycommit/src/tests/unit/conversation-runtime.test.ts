import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSlidingWindow, estimateMessageTokens, estimateConversationTokens } from '../../application/conversation/sliding-window.js';
import { assembleConversationContext } from '../../application/conversation/context-builder.js';
import { ConversationRuntime } from '../../application/conversation/conversation-runtime.js';
import type { ConversationMessage } from '../../core/types/conversation.js';
import type { EgressContext } from '../../core/types/ledger-egress.js';
import type { RecordSourceInput } from '../../core/memory-core.js';
import { FIXED_NOW, makeCore, seedTwoDayFact } from '../helpers.js';

const ownerCtx = (sessionId = 'session-1'): EgressContext => ({
  sessionId,
  channelType: 'owner_dm',
  presentParticipants: ['owner'],
  allowedAudience: ['owner'],
  leakCheckerHealthy: false,
    modelTrust: 'trusted_local',
});

const groupCtx = (sessionId = 'group-1'): EgressContext => ({
  sessionId,
  channelType: 'group',
  presentParticipants: ['owner', 'other'],
  allowedAudience: [],
  leakCheckerHealthy: false,
    modelTrust: 'trusted_local',
});

let srcN = 0;
function sourceFor(sessionId: string, text: string, id?: string): RecordSourceInput {
  srcN += 1;
  return {
    id: id ?? `runtime-test-src-${srcN}`,
    sessionId,
    speaker: 'owner',
    audience: ['owner'],
    rawText: text,
    frame: 'literal',
    isRoleplaySegment: false,
    validTimeUtc: FIXED_NOW,
    timeQuality: 'exact',
    recordedAtUtc: FIXED_NOW,
    provenance: 'live',
  };
}

test('sliding window: newest complete turn groups fit the token budget; older groups drop whole', () => {
  const messages: ConversationMessage[] = [
    { role: 'user', content: 'old question' },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: 'recent question' },
    { role: 'assistant', content: 'recent answer' },
    { role: 'user', content: 'newest question' },
    { role: 'assistant', content: 'newest answer' },
  ];
  const lastTwo = messages.slice(4);
  const lastFour = messages.slice(2);
  const recentBudget = lastTwo.reduce((sum, m) => sum + estimateMessageTokens(m), 0) + 1;
  const recent = buildSlidingWindow(messages, { tokenBudget: recentBudget });
  assert.deepEqual(recent.messages, lastTwo);
  assert.equal(recent.droppedCount, 4);
  assert.equal(recent.truncated, true);
  assert.equal(recent.overBudget, false);
  const fourBudget = lastFour.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  const four = buildSlidingWindow(messages, { tokenBudget: fourBudget });
  assert.deepEqual(four.messages, lastFour);
  assert.equal(four.usedTokens, fourBudget);
});

test('sliding window: newest group is always kept whole; system messages remain fixed', () => {
  const messages: ConversationMessage[] = [
    { role: 'system', content: 'system contract' },
    { role: 'user', content: 'a very long previous message that does not fit in the tiny budget' },
    { role: 'assistant', content: 'a long old answer' },
    { role: 'user', content: 'latest question' },
    { role: 'assistant', content: 'latest answer' },
  ];
  const result = buildSlidingWindow(messages, { tokenBudget: 1 });
  assert.deepEqual(result.messages, [messages[0], messages[3], messages[4]]);
  assert.equal(result.overBudget, true);
  assert.equal(result.droppedCount, 2);
  assert.equal(result.budgetTokens, 1);
  const tiny = buildSlidingWindow([], { tokenBudget: Number.NaN });
  assert.equal(tiny.budgetTokens, 1);
  assert.equal(estimateConversationTokens('苹果 apples'), 4);
});

test('context builder: sections keep source identity and fixed order, empty optional parts disappear', () => {
  const ctx = assembleConversationContext({
    systemInstructions: 'system rules',
    persona: 'persona',
    sessionSummary: 'summary',
    window: [{ role: 'user', content: 'earlier' }],
    activeMemoryBlock: '[memory] item',
    currentUserMessage: 'now',
  });
  assert.deepEqual(ctx.sections.map((s) => s.kind), [
    'system_instructions', 'persona', 'session_summary', 'recent_window', 'active_memory', 'current_user_message',
  ]);
  assert.equal(ctx.currentUserMessage, 'now');
  const slim = assembleConversationContext({ systemInstructions: 'only', window: [], currentUserMessage: 'now' });
  assert.deepEqual(slim.sections.map((s) => s.kind), ['system_instructions', 'current_user_message']);
});

test('conversation runtime: source recording is idempotent per message and session state is persisted', async () => {
  const core = makeCore();
  const runtime = new ConversationRuntime(core);
  const source = sourceFor('s1', 'hello there', 'runtime-src-fixed');
  const first = await runtime.prepareRequest({
    sessionId: 's1', text: 'hello there', source, egressContext: ownerCtx('s1'), messageId: 'm1', contextTokenBudget: 64,
  });
  assert.equal(first.replayedSource, false);
  assert.equal(first.sourceId, 'runtime-src-fixed');
  assert.match(first.promptBlock, /^\[memory:/);
  assert.equal(first.window.messages.length, 0);
  assert.equal(core.readState().conversationSessions['s1']?.lastUserMessageId, 'm1');
  const again = await runtime.prepareRequest({
    sessionId: 's1', text: 'hello there', source, egressContext: ownerCtx('s1'), messageId: 'm1', contextTokenBudget: 64,
  });
  assert.equal(again.replayedSource, true);
  assert.equal(runtime.archive.count(), 1);
  assert.equal(core.readState().sources['runtime-src-fixed'], undefined);
  await assert.rejects(
    () => runtime.prepareRequest({ sessionId: 's1', text: 'changed', source: { ...source, rawText: 'changed' }, egressContext: ownerCtx('s1') }),
    /different text/,
  );
  const anonymous = await runtime.prepareRequest({ sessionId: 's2', text: 'no source', egressContext: ownerCtx('s2') });
  assert.equal(anonymous.sourceId, undefined);
  assert.equal(core.readState().conversationSessions['s2']?.lastUserSourceId, undefined);
  const history = [
    { role: 'user' as const, content: 'old question' },
    { role: 'assistant' as const, content: 'old answer' },
    { role: 'user' as const, content: 'latest question' },
  ];
  const windowed = await runtime.prepareRequest({
    sessionId: 's2', text: 'latest question', egressContext: ownerCtx('s2'), history, contextTokenBudget: 20,
  });
  assert.equal(windowed.window.droppedCount, 2);
  assert.deepEqual(windowed.window.messages.map((m) => m.content), ['latest question']);
});

test('conversation runtime: active memory retrieves through egress/budget and cooldown silences repeat', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const itemId = seeded.receipt.itemId as string;
  const runtime = new ConversationRuntime(core);
  const src = sourceFor('s3', 'apples?');
  const first = await runtime.prepareRequest({
    sessionId: 's3', text: 'apples', source: src, egressContext: ownerCtx('s3'), messageId: 'm10', contextTokenBudget: 128,
  });
  assert.ok(first.retrieval.hitCount >= 1);
  assert.ok(first.retrieval.selectedIds.includes(itemId));
  assert.match(first.promptBlock, /user likes apples/);
  assert.ok(first.injectionBudget?.selected === 1);
  assert.equal(first.guardActive, false);
  const second = await runtime.prepareRequest({
    sessionId: 's3', text: 'apples', source: sourceFor('s3', 'apples?'), egressContext: ownerCtx('s3'), messageId: 'm11', contextTokenBudget: 128,
  });
  assert.deepEqual(second.retrieval.selectedIds, []);
  assert.equal(second.injectionBudget, undefined);
  const third = await runtime.prepareRequest({
    sessionId: 's3', text: 'apples', source: sourceFor('s3', 'apples?'), egressContext: ownerCtx('s3'), messageId: 'm12',
    contextTokenBudget: 128, injection: { cooldownMinutes: 0 },
  });
  assert.deepEqual(third.retrieval.selectedIds, [itemId]);
});

test('conversation runtime: restricted audience withholds then blocks an echoing reply and clears guard', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const itemId = seeded.receipt.itemId as string;
  const runtime = new ConversationRuntime(core);
  const request = await runtime.prepareRequest({
    sessionId: 'group-1', text: 'apples', source: sourceFor('group-1', 'apples'), egressContext: groupCtx('group-1'), messageId: 'g1',
  });
  assert.equal(request.guardActive, true);
  assert.ok(request.retrieval.withheldItemIds.includes(itemId));
  assert.deepEqual(request.retrieval.selectedIds, []);
  assert.equal(core.readState().conversationSessions['group-1']?.pendingEgressGuard !== undefined, true);
  const blocked = await runtime.completeResponse({
    sessionId: 'group-1', text: 'user likes apples', source: sourceFor('group-1', 'user likes apples', 'assistant-src-1'),
  });
  assert.equal(blocked.blocked, true);
  assert.notEqual(blocked.text, 'user likes apples');
  assert.equal(blocked.degraded, false);
  assert.ok(blocked.passageKey !== undefined);
  assert.equal(core.readState().conversationSessions['group-1']?.pendingEgressGuard, undefined);
  assert.equal(runtime.archive.get('assistant-src-1')?.rawText, blocked.text);
  assert.equal(core.readState().sources['assistant-src-1'], undefined);
  const next = await runtime.prepareRequest({
    sessionId: 'group-1', text: 'apples', source: sourceFor('group-1', 'apples'), egressContext: groupCtx('group-1'), messageId: 'g2',
  });
  assert.equal(next.guardActive, true);
  const allowed = await runtime.completeResponse({ sessionId: 'group-1', text: 'totally unrelated reply' });
  assert.equal(allowed.blocked, false);
  assert.equal(allowed.text, 'totally unrelated reply');
  const noGuard = await runtime.completeResponse({ sessionId: 'missing-session', text: 'plain reply' });
  assert.equal(noGuard.text, 'plain reply');
});

test('conversation runtime: proposer binds evidence to last user source and records dual time', async () => {
  const core = makeCore();
  const runtime = new ConversationRuntime(core);
  const text = 'I like apples and pears.';
  await runtime.prepareRequest({
    sessionId: 's4', text, source: sourceFor('s4', text), egressContext: ownerCtx('s4'), messageId: 'm20',
  });
  const noSource = await runtime.proposeFromUserMessage({
    sessionId: 'fresh-session', text, quote: 'apples', content: 'x', candidateKind: 'fact', topicSlot: 'food',
  });
  assert.equal(noSource.ok, false);
  assert.match(noSource.error, /Source/);
  const empty = await runtime.proposeFromUserMessage({
    sessionId: 's4', text, messageId: 'm20', quote: 'apples', content: '   ', candidateKind: 'fact', topicSlot: 'food',
  });
  assert.equal(empty.ok, false);
  const stale = await runtime.proposeFromUserMessage({
    sessionId: 's4', text, messageId: 'other-message', quote: 'apples', content: 'user likes apples', candidateKind: 'fact', topicSlot: 'food',
  });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /不一致/);
  const wrongText = await runtime.proposeFromUserMessage({
    sessionId: 's4', text: 'I like cherries.', messageId: 'm20', quote: 'apples', content: 'user likes apples', candidateKind: 'fact', topicSlot: 'food',
  });
  assert.equal(wrongText.ok, false);
  const missingQuote = await runtime.proposeFromUserMessage({
    sessionId: 's4', text, messageId: 'm20', quote: '', content: 'user likes apples', candidateKind: 'fact', topicSlot: 'food',
  });
  assert.equal(missingQuote.ok, false);
  assert.match(missingQuote.error, /quote/);
  const notSubstring = await runtime.proposeFromUserMessage({
    sessionId: 's4', text, messageId: 'm20', quote: 'bananas', content: 'user likes apples', candidateKind: 'fact', topicSlot: 'food',
  });
  assert.equal(notSubstring.ok, false);
  assert.match(notSubstring.error, /逐字子串/);
  const ok = await runtime.proposeFromUserMessage({
    sessionId: 's4', text, messageId: 'm20', quote: 'like apples', content: 'user likes apples', candidateKind: 'fact',
    topicSlot: 'food', importanceHint: 0.7, nominateForConfirm: true,
  });
  assert.equal(ok.ok, true);
  if (!ok.ok) return;
  assert.equal(ok.receipt.accepted, true);
  const item = core.readState().items[ok.receipt.itemId as string];
  assert.equal(item?.validFromUtc, FIXED_NOW);
  assert.equal(item?.recordedAtUtc, FIXED_NOW);
  assert.equal(item?.revisedAtUtc, FIXED_NOW);
  assert.equal(item?.timeQuality, 'exact');
  assert.equal(item?.evidenceSpans[0]?.quotedText, 'like apples');
});

test('conversation runtime: session summary is session-scoped and never becomes an Active Memory item', async () => {
  const core = makeCore();
  const runtime = new ConversationRuntime(core);
  await runtime.setSessionSummary({ sessionId: 's5', content: 'open topic: weekend plan', throughMessageId: 'm1', writtenBy: 'owner' });
  assert.equal(runtime.getSessionSummary('s5')?.content, 'open topic: weekend plan');
  assert.equal(core.search('weekend plan', 5).length, 0);
  const before = Object.keys(core.readState().items).length;
  const result = await runtime.prepareRequest({
    sessionId: 's5', text: 'continue', source: sourceFor('s5', 'continue'), egressContext: ownerCtx('s5'), messageId: 'm2',
  });
  assert.match(result.sessionSummaryBlock ?? '', /not a verified memory/);
  assert.ok(result.contextSections.some((s) => s.kind === 'session_summary'));
  assert.equal(Object.keys(core.readState().items).length, before);
  await assert.rejects(() => runtime.setSessionSummary({ sessionId: 's5', content: '   ' }), /non-empty/);
  assert.equal(runtime.getSessionSummary('nope'), undefined);
});

test('conversation runtime: history budget and egress on empty query remain usable', async () => {
  const core = makeCore();
  const runtime = new ConversationRuntime(core);
  const res = await runtime.prepareRequest({
    sessionId: 's6', text: '', egressContext: ownerCtx('s6'), history: [{ role: 'user', content: 'x'.repeat(200) }], contextTokenBudget: 16,
  });
  assert.equal(res.retrieval.queryUsed, false);
  assert.equal(res.retrieval.hitCount, 0);
  assert.equal(res.window.overBudget, true);
  assert.equal(res.window.messages.length, 1);
  assert.ok(res.contextSections.length >= 1);
  const limited = await runtime.prepareRequest({
    sessionId: 's6', text: 'apples', egressContext: ownerCtx('s6'), retrievalLimit: 1, contextTokenBudget: 256,
  });
  assert.equal(limited.retrieval.hitCount, 0);
  const bad = await runtime.prepareRequest({
    sessionId: 's6', text: 'apples', egressContext: ownerCtx('s6'), retrievalLimit: Number.NaN,
  });
  assert.equal(bad.window.budgetTokens, 4096);
});

test('conversation runtime: proposal with unknown kind is rejected through the core gate', async () => {
  const core = makeCore();
  const runtime = new ConversationRuntime(core);
  const text = 'evidence words';
  await runtime.prepareRequest({ sessionId: 's7', text, source: sourceFor('s7', text), egressContext: ownerCtx('s7'), messageId: 'm30' });
  const res = await runtime.proposeFromUserMessage({
    sessionId: 's7', text, messageId: 'm30', quote: 'words', content: 'some claim', candidateKind: 'not_a_kind', topicSlot: 'x',
  });
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.receipt.accepted, false);
});

test('conversation runtime: prompt memory block carries evidence speaker id and nickname', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  await core.store.transact((draft) => {
    for (const source of [seeded.first, seeded.second]) {
      const current = draft.sources[source.id];
      if (current === undefined) throw new Error('missing seed source');
      draft.sources[source.id] = { ...current, speaker: '42', speakerName: '小明' };
    }
  });
  const runtime = new ConversationRuntime(core);
  const result = await runtime.prepareRequest({
    sessionId: 's9', text: 'apples', source: sourceFor('s9', 'apples?'), egressContext: ownerCtx('s9'),
    messageId: 'm20', contextTokenBudget: 128,
  });
  assert.ok(result.retrieval.selectedIds.includes(seeded.receipt.itemId as string));
  assert.match(result.promptBlock, /\[说话人: 小明 \(id=42\)\] user likes apples/);
});

test('conversation runtime: empty query activates fresh memories without counting them as accessed', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const itemId = seeded.receipt.itemId as string;
  const before = core.readState().items[itemId]?.accessCount ?? 0;
  const runtime = new ConversationRuntime(core);
  const result = await runtime.prepareRequest({
    sessionId: 's-activate', text: '', egressContext: ownerCtx('s-activate'), contextTokenBudget: 128,
  });
  assert.equal(result.retrieval.queryUsed, false);
  assert.equal(result.retrieval.route, 'activate');
  assert.ok(result.retrieval.selectedIds.includes(itemId));
  assert.match(result.promptBlock, /user likes apples/);
  const after = core.readState();
  assert.equal(after.items[itemId]?.accessCount ?? 0, before);
  assert.equal(after.accessLog.at(-1)?.itemId, itemId);
  assert.equal(after.accessLog.at(-1)?.kind, 'activate');
  assert.equal(core.searchForActivation(1)[0]?.match, 'activate');
});

test('conversation runtime: zero-hit query falls back conservatively to slots//2 and logs it without a hit', async () => {
  const core = makeCore();
  for (let i = 0; i < 3; i += 1) {
    await seedTwoDayFact(core, {
      content: 'fallback memory ' + i, topicSlot: 'fallback.' + i,
      firstText: 'Clue source A ' + i, secondText: 'Clue source B ' + i,
    });
  }
  assert.equal(core.searchForInjection('no-such-memory-token', 5).length, 0);
  const runtime = new ConversationRuntime(core);
  const result = await runtime.prepareRequest({
    sessionId: 's-fallback', text: 'no-such-memory-token', egressContext: ownerCtx('s-fallback'),
    injection: { slots: 4, cooldownMinutes: 0 }, contextTokenBudget: 128,
  });
  assert.equal(result.retrieval.route, 'fallback');
  assert.equal(result.retrieval.selectedIds.length, 2);
  for (const id of result.retrieval.selectedIds) {
    assert.equal(core.readState().items[id]?.accessCount ?? 0, 0);
    assert.equal(core.readState().accessLog.at(-1)?.kind, 'fallback');
  }
});

test('conversation runtime: a direct injected hit records search access and raises accessCount', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const itemId = seeded.receipt.itemId as string;
  const before = core.readState().items[itemId]?.accessCount ?? 0;
  const runtime = new ConversationRuntime(core);
  const result = await runtime.prepareRequest({
    sessionId: 's-touch', text: 'apples', egressContext: ownerCtx('s-touch'), contextTokenBudget: 128,
  });
  assert.equal(result.retrieval.route, 'search');
  assert.ok(result.retrieval.selectedIds.includes(itemId));
  assert.equal(core.readState().items[itemId]?.accessCount ?? 0, before + 1);
  assert.equal(core.readState().accessLog.at(-1)?.itemId, itemId);
  assert.equal(core.readState().accessLog.at(-1)?.kind, 'search');
});


test('conversation runtime: proposal materializes archived source speakerName into state.sources', async () => {
  const core = makeCore();
  const runtime = new ConversationRuntime(core);
  const text = 'evidence words after identity';
  const sourceId = 'narrative-identity-src';
  const source = { ...sourceFor('s-narrative', text), id: sourceId, speakerName: '哈.' };
  await runtime.prepareRequest({ sessionId: 's-narrative', text, source, egressContext: ownerCtx('s-narrative'), messageId: 'm-identity' });
  assert.equal(core.readState().sources[sourceId], undefined);
  const result = await runtime.proposeFromUserMessage({ sessionId: 's-narrative', text, messageId: 'm-identity', quote: 'words', content: 'narrative kept name', candidateKind: 'experience', topicSlot: 'narrative.identity' });
  assert.equal(result.ok, true);
  assert.equal(core.readState().sources[sourceId]?.speakerName, '哈.');
});
