import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetInjectionResult, DEFAULT_INJECT_COOLDOWN_MINUTES, DEFAULT_INJECT_MAX_CHARS, DEFAULT_INJECT_SLOTS } from '../../core/gate-egress/injection-budget.js';
import type { EgressPipelineResult } from '../../core/gate-egress/egress-pipeline.js';
import { renderPromptMemoryBlock } from '../../core/gate-egress/egress-pipeline.js';
import type { MemoryItem } from '../../core/types/source-item.js';
import { makeCore, OWNER_DELETION_ACTOR, seedTwoDayFact } from '../helpers.js';
import { computeSaltedContentHash } from '../../core/ledger/fingerprint.js';

function item(id: string, content: string): MemoryItem {
  return {
    id, namespace: 'user_memory', kind: 'fact', status: 'candidate', subject: 'user', topicSlot: 't:' + id,
    content, disclosure: 'D1', evidenceSpans: [], supportingSourceIds: [], distinctDayCount: 0,
    corePinned: false, createdAtUtc: '2026-12-01T00:00:00.000Z', updatedAtUtc: '2026-12-01T00:00:00.000Z',
  };
}

function egress(items: MemoryItem[]): EgressPipelineResult {
  return { allowedItems: items, maxAllowedDisclosure: 'D3', memoryInjectionActive: true, blockedCount: 0, rewrittenCount: 0, candidateAllowed: true };
}

test('injection budget: measured default is 4 slots, 420 chars and 25-minute cooldown', () => {
  assert.equal(DEFAULT_INJECT_SLOTS, 4);
  assert.equal(DEFAULT_INJECT_MAX_CHARS, 420);
  assert.equal(DEFAULT_INJECT_COOLDOWN_MINUTES, 25);
  const items = Array.from({ length: 5 }, (_, i) => item('i' + i, 'memory content ' + i));
  const out = budgetInjectionResult(egress(items), {}, '2026-12-01T10:00:00.000Z');
  assert.equal(out.result.allowedItems.length, 4);
  assert.equal(out.stats.skippedSlots, 1);
  assert.equal(out.stats.selected, 4);
});

test('injection budget: cooldown skips recently surfaced memories, expired cooldown allows again', () => {
  const items = [item('i1', 'short'), item('i2', 'another')];
  const recent = { i1: '2026-12-01T09:50:00.000Z' };
  const skipped = budgetInjectionResult(egress(items), recent, '2026-12-01T10:00:00.000Z', { slots: 1, cooldownMinutes: 25 });
  assert.equal(skipped.result.allowedItems[0]?.id, 'i2');
  assert.equal(skipped.stats.skippedCooldown, 1);
  const expired = budgetInjectionResult(egress(items), { i1: '2026-12-01T09:00:00.000Z' }, '2026-12-01T10:00:00.000Z', { slots: 1, cooldownMinutes: 25 });
  assert.equal(expired.result.allowedItems[0]?.id, 'i1');
});

test('injection budget: hard 420-char cap, skips excess lines and truncates only the first oversized line', () => {
  const long = item('long', 'x'.repeat(600));
  const out = budgetInjectionResult(egress([long]), {}, '2026-12-01T10:00:00.000Z', { maxChars: 420, cooldownMinutes: 0 });
  assert.equal(out.result.allowedItems.length, 1);
  const block = renderPromptMemoryBlock(out.result);
  assert.ok(block.endsWith('…'));
  assert.ok(out.stats.chars <= 420);
  const two = [item('a', 'a'.repeat(300)), item('b', 'b'.repeat(300))];
  const o2 = budgetInjectionResult(egress(two), {}, '2026-12-01T10:00:00.000Z', { maxChars: 420, cooldownMinutes: 0, maxItemChars: 300 });
  assert.equal(o2.result.allowedItems.length, 1);
  assert.equal(o2.stats.skippedBudget, 1);
});

test('applyInjectionBudget persists recency so the same item is not immediately injected twice', async () => {
  const core = makeCore();
  const base = egress([item('i1', 'alpha'), item('i2', 'beta')]);
  const first = await core.applyInjectionBudget(base, { slots: 1, maxChars: 420, cooldownMinutes: 25 });
  assert.equal(first.result.allowedItems.length, 1);
  assert.equal(core.readState().injectionRecency?.[first.result.allowedItems[0]!.id], core.nowUtc());
  const second = await core.applyInjectionBudget(base, { slots: 1, maxChars: 420, cooldownMinutes: 25 });
  assert.equal(second.result.allowedItems.length, 1);
  assert.notEqual(second.result.allowedItems[0]!.id, first.result.allowedItems[0]!.id);
  assert.equal(second.stats.skippedCooldown, 1);
  const third = await core.applyInjectionBudget(base, { slots: 1, maxChars: 420, cooldownMinutes: 25 });
  assert.equal(third.result.allowedItems.length, 0);
  assert.equal(third.stats.skippedCooldown, 2);
});

test('denyItem marks contested and lowers search score; forgetItem tombstones and retires the item', async () => {
  let purgeCoverageVerified = false;
  const core = makeCore({ purgeCoverageVerifier: { verify: () => purgeCoverageVerified } });
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  const before = core.search('apples', 5)[0]?.score ?? 0;
  await core.denyItem(id, '用户说记错了');
  assert.equal(core.readState().items[id]?.status, 'contested');
  const after = core.search('apples', 5)[0]?.score ?? 0;
  assert.ok(after > 0 && after < before);
  assert.ok(Math.abs(after / before - 0.3) < 1e-9);
  assert.equal(core.readState().meta['deny_reason:' + id], '用户说记错了');

  const request = await core.requestForget(id);
  assert.equal(request.status, 'pending');
  assert.equal(core.readState().items[id]?.status, 'suppressed');
  assert.equal(core.search('apples', 5).length, 0);
  assert.equal(core.readState().tombstones.length, 0);
  const pending = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
  assert.equal(pending.ok, false);
  assert.equal(pending.reasonCode, 'PURGE_INCOMPLETE');
  assert.equal(core.readState().items[id]?.status, 'suppressed');

  purgeCoverageVerified = true;
  const confirmed = await core.confirmForgetRequest(request.requestId, OWNER_DELETION_ACTOR);
  assert.equal(confirmed.ok, true);
  assert.equal(core.readState().items[id], undefined);
  assert.equal(core.search('apples', 5).length, 0);
  const tomb = core.readState().tombstones.find((t) => t.tombstoneId === confirmed.tombstoneId);
  assert.ok(tomb);
  assert.equal(tomb.originReason, undefined);
  assert.equal(tomb.subject, undefined);
  assert.ok(tomb.saltedContentHash);
  assert.equal(tomb.saltedContentHash, computeSaltedContentHash('user likes apples', core.readState().salt));
  assert.equal(tomb.topicSlot, 'preference.food');
  assert.equal('content' in tomb, false);
  assert.equal(core.readState().meta['deny_reason:' + id], undefined);
  await assert.rejects(() => core.requestForget('missing-id'));
});
