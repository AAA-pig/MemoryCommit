import test from 'node:test';
import assert from 'node:assert/strict';
import { searchMemoryItems } from '../../core/search.js';
import type { MemoryItem } from '../../core/types/source-item.js';

function item(over: Partial<MemoryItem> = {}): MemoryItem {
  return {
    id: 'i1',
    namespace: 'user_memory',
    kind: 'fact',
    status: 'active',
    subject: 'user',
    topicSlot: 'preference.food',
    content: '用户喜欢苹果',
    disclosure: 'D1',
    evidenceSpans: [],
    supportingSourceIds: [],
    distinctDayCount: 1,
    corePinned: false,
    createdAtUtc: '2026-12-01T10:00:00.000Z',
    updatedAtUtc: '2026-12-01T10:00:00.000Z',
    ...over,
  };
}

test('search: substring and CJK bigram overlap find eligible items', () => {
  const hits = searchMemoryItems([item()], '苹果', { nowUtc: '2026-12-02T00:00:00.000Z' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.item.id, 'i1');
  assert.ok((hits[0]?.score ?? 0) > 0);
  const latin = searchMemoryItems([item({ content: 'user likes apples' })], 'apples', {
    nowUtc: '2026-12-02T00:00:00.000Z',
  });
  assert.equal(latin.length, 1);
  assert.deepEqual(searchMemoryItems([item()], 'zzzz', { nowUtc: '2026-12-02T00:00:00.000Z' }), []);
  assert.deepEqual(searchMemoryItems([item()], '', { nowUtc: '2026-12-02T00:00:00.000Z' }), []);
});

test('search: quarantined, archived, expired and suppressed items are excluded', () => {
  const now = '2026-12-02T00:00:00.000Z';
  assert.equal(searchMemoryItems([item({ status: 'quarantined' })], '苹果', { nowUtc: now }).length, 0);
  assert.equal(searchMemoryItems([item({ status: 'archived' })], '苹果', { nowUtc: now }).length, 0);
  assert.equal(
    searchMemoryItems([item({ kind: 'hypothesis', expiresAtUtc: '2026-12-01T00:00:00.000Z' })], '苹果', { nowUtc: now }).length,
    0,
  );
  assert.equal(
    searchMemoryItems([item()], '苹果', {
      nowUtc: now,
      salt: 'salt',
      suppressions: [
        {
          suppressionId: 's1',
          scope: 'topic_slot',
          topicSlot: 'preference.food',
          originReason: 'suppressed_topic',
          createdAtUtc: now,
          active: true,
        },
      ],
    }).length,
    0,
  );
});
