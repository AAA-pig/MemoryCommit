import test from 'node:test';
import assert from 'node:assert/strict';
import type { ConversationSessionState } from '../../core/types/conversation.js';
import type { EvidenceSpan } from '../../core/types/source-item.js';
import {
  GROUP_RAW_RETENTION_MS,
  GroupRetentionPlanError,
  classifyGroupRetentionChannel,
  groupRawExpiresAtUtc,
  isGroupIngestionOptedOut,
  planGroupConversationSessions,
  planGroupRetention,
  unionGroupOptOuts,
  validateArchiveExcerptSpan,
  type GroupRetentionArchiveRecord,
} from '../../core/store/sqlite-group-retention-plan.js';

const NOW = '2026-12-20T00:00:00.000Z';

function record(overrides: Partial<GroupRetentionArchiveRecord> & Pick<GroupRetentionArchiveRecord, 'seq' | 'id' | 'rawText'>): GroupRetentionArchiveRecord {
  return { sessionId: 'aiocqhttp:GroupMessage:99', speaker: 'alice', role: 'user', recordedAtUtc: '2026-12-12T00:00:00.000Z', ...overrides };
}

function span(sourceId: string, startOffset: number, endOffset: number, quotedText: string): EvidenceSpan {
  return { sourceId, startOffset, endOffset, quotedText };
}

test('Task B Stage 2 retention plan: channel classification aligns with GroupMessage and the cutoff is exactly seven UTC days', () => {
  assert.equal(GROUP_RAW_RETENTION_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(classifyGroupRetentionChannel('aiocqhttp:GroupMessage:99'), 'group');
  assert.equal(classifyGroupRetentionChannel('  aiocqhttp:GroupMessage:99  '), 'group');
  assert.equal(classifyGroupRetentionChannel('group:12345'), 'group');
  assert.equal(classifyGroupRetentionChannel('GROUP_99'), 'group');
  assert.equal(classifyGroupRetentionChannel('chatroom:room-1'), 'group');
  assert.equal(classifyGroupRetentionChannel('guild_channel:ch-1'), 'group');
  assert.equal(classifyGroupRetentionChannel('custom-session-99', 'group'), 'group');
  assert.equal(classifyGroupRetentionChannel('aiocqhttp:GroupMessage:99', 'non_group'), 'non_group');
  assert.equal(classifyGroupRetentionChannel('aiocqhttp:FriendMessage:99'), 'non_group');
  assert.equal(classifyGroupRetentionChannel('dm:owner'), 'non_group');
  assert.equal(groupRawExpiresAtUtc('2026-12-10T00:00:00.000Z'), '2026-12-17T00:00:00.000Z');
  assert.throws(() => groupRawExpiresAtUtc('not-a-time'), (error: unknown) => error instanceof GroupRetentionPlanError && error.code === 'INVALID_RECORDED_AT');
});

test('Task B Stage 2 retention plan: expired group raw keeps only exact referenced excerpts; unreferenced rows delete; recent/non-group keep', () => {
  const records: GroupRetentionArchiveRecord[] = [
    record({ seq: 1, id: 'g1', rawText: 'hello world' }),
    record({ seq: 2, id: 'g2', rawText: 'secret line' }),
    record({ seq: 3, id: 'g3', rawText: 'recent group', recordedAtUtc: '2026-12-14T00:00:00.000Z' }),
    record({ seq: 4, id: 'dm1', sessionId: 'aiocqhttp:FriendMessage:owner', rawText: 'old owner dm' }),
    record({ seq: 5, id: 'g5', speaker: 'bob', rawText: 'opt out text' }),
    record({ seq: 6, id: 'g6', rawText: 'abcdef' }),
  ];
  const evidence: EvidenceSpan[] = [
    span('g1', 0, 5, 'hello'),
    span('g1', 0, 5, 'hello'),
    span('g5', 0, 7, 'opt out'),
    span('g6', 0, 2, 'ab'),
    span('g6', 3, 5, 'de'),
  ];
  const optOuts = unionGroupOptOuts([{ sessionId: 'aiocqhttp:GroupMessage:99', participantId: 'bob' }]);
  const plan = planGroupRetention({ records, evidenceSpans: evidence, groupOptouts: optOuts, nowUtc: NOW });
  assert.deepEqual(plan.keepFullSeqs, [3, 4]);
  assert.deepEqual(plan.excerptOnly.map((entry) => entry.seq), [1, 6]);
  assert.deepEqual(plan.excerptOnly[0]?.excerpts, [{ startOffset: 0, endOffset: 5, quotedText: 'hello' }]);
  assert.deepEqual(plan.excerptOnly[1]?.excerpts.map((entry) => entry.quotedText), ['ab', 'de']);
  assert.deepEqual(plan.excerptOnly.map((entry) => entry.expiresAtUtc), ['2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z']);
  assert.deepEqual(plan.delete, [
    { seq: 2, expiresAtUtc: '2026-12-19T00:00:00.000Z', reason: 'expired_unreferenced' },
    { seq: 5, expiresAtUtc: '2026-12-19T00:00:00.000Z', reason: 'opted_out' },
  ]);
  assert.deepEqual(plan.audit, {
    consideredArchiveRecords: 6, nonGroupArchiveRecords: 1, groupArchiveRecords: 5, activeGroupArchiveRecords: 1,
    expiredGroupArchiveRecords: 3, optedOutArchiveRecords: 1, excerptOnlyArchiveRecords: 2,
    expiredUnreferencedArchiveRecords: 1, retainedExcerpts: 3,
  });
  for (const value of Object.values(plan.audit)) assert.equal(Number.isInteger(value), true);
  const auditJson = JSON.stringify(plan.audit);
  assert.equal(auditJson.includes('hello'), false);
  assert.equal(auditJson.includes('g1'), false);
});

test('Task B Stage 2 retention plan: evidence-span rules reject out-of-range, inverted, non-integer, empty and inexact excerpts', () => {
  const base = { id: 'g1', rawText: 'hello world' };
  assert.deepEqual(validateArchiveExcerptSpan(base, span('g1', 0, 5, 'hello')), { startOffset: 0, endOffset: 5, quotedText: 'hello' });
  const invalid: EvidenceSpan[] = [
    span('other', 0, 5, 'hello'),
    span('g1', -1, 5, 'hello'),
    span('g1', 0, 0, ''),
    span('g1', 5, 4, 'ello'),
    span('g1', 0, 12, 'hello world'),
    span('g1', 0, 5, ''),
    span('g1', 0, 5, 'hello '),
    span('g1', 0, 5, ' hello'),
    span('g1', 0.5, 5, 'hello'),
    span('g1', 0, 5.5, 'hello'),
  ];
  for (const invalidSpan of invalid) {
    assert.throws(() => validateArchiveExcerptSpan(base, invalidSpan), (error: unknown) => error instanceof GroupRetentionPlanError);
  }
});

test('Task B Stage 2 retention plan: opt-outs win over referenced excerpts and future ingestion; union is monotonic', () => {
  const key = { sessionId: 'aiocqhttp:GroupMessage:99', participantId: 'bob' };
  const union = unionGroupOptOuts([key], [key, { sessionId: 'aiocqhttp:GroupMessage:99', participantId: 'carol' }]);
  assert.deepEqual(union, [key, { sessionId: 'aiocqhttp:GroupMessage:99', participantId: 'carol' }]);
  assert.equal(isGroupIngestionOptedOut(key.sessionId, key.participantId, union), true);
  assert.equal(isGroupIngestionOptedOut(key.sessionId, 'alice', union), false);
  assert.throws(() => unionGroupOptOuts([{ sessionId: '', participantId: 'bob' }]), GroupRetentionPlanError);
  const optedOut = record({ seq: 1, id: 'g1', speaker: 'bob', rawText: 'hello world' });
  const plan = planGroupRetention({
    records: [optedOut], evidenceSpans: [span('g1', 0, 5, 'hello')], groupOptouts: union, nowUtc: NOW,
  });
  assert.deepEqual(plan.excerptOnly, []);
  assert.deepEqual(plan.delete, [{ seq: 1, expiresAtUtc: '2026-12-19T00:00:00.000Z', reason: 'opted_out' }]);
  assert.equal(plan.audit.retainedExcerpts, 0);
  assert.equal(plan.audit.optedOutArchiveRecords, 1);
});

test('Task B Stage 2 retention plan: group conversationSessions lose summaries with integer-only audit counts; owner-DM summaries survive', () => {
  const groupSummary = { sessionId: 'g', content: 'group summary secret', updatedAtUtc: NOW, writtenBy: 'model' as const };
  const dmSummary = { sessionId: 'd', content: 'owner summary', updatedAtUtc: NOW, writtenBy: 'owner' as const };
  const sessions: Record<string, ConversationSessionState> = {
    'aiocqhttp:GroupMessage:99': { sessionId: 'aiocqhttp:GroupMessage:99', updatedAtUtc: NOW, summary: groupSummary, lastUserText: 'group raw' },
    'aiocqhttp:FriendMessage:owner': { sessionId: 'aiocqhttp:FriendMessage:owner', updatedAtUtc: NOW, summary: dmSummary },
  };
  const planned = planGroupConversationSessions(sessions);
  assert.equal(planned.audit.groupSessionsSeen, 1);
  assert.equal(planned.audit.groupSummariesDropped, 1);
  assert.equal(Object.hasOwn(planned.sessions['aiocqhttp:GroupMessage:99'] ?? {}, 'summary'), false);
  assert.equal(planned.sessions['aiocqhttp:GroupMessage:99']?.lastUserText, 'group raw');
  assert.deepEqual(planned.sessions['aiocqhttp:FriendMessage:owner']?.summary, dmSummary);
  assert.equal(sessions['aiocqhttp:GroupMessage:99']?.summary, groupSummary);
  for (const value of Object.values(planned.audit)) assert.equal(Number.isInteger(value), true);
  assert.equal(JSON.stringify(planned.audit).includes('secret'), false);
});

test('Task B Stage 2 retention plan: invalid sequences, ids, now and record dates fail closed', () => {
  const noEvidence: EvidenceSpan[] = [];
  const assertCode = (input: Parameters<typeof planGroupRetention>[0], code: string) => {
    assert.throws(() => planGroupRetention(input), (error: unknown) => error instanceof GroupRetentionPlanError && error.code === code);
  };
  assertCode({ records: [], evidenceSpans: noEvidence, groupOptouts: [], nowUtc: 'bad' }, 'INVALID_NOW_UTC');
  const one = record({ seq: 1, id: 'g1', rawText: 'hello' });
  assertCode({ records: [{ ...one, seq: 0 }], evidenceSpans: noEvidence, groupOptouts: [], nowUtc: NOW }, 'INVALID_SEQUENCE');
  assertCode({ records: [one, { ...one, id: 'g2' }], evidenceSpans: noEvidence, groupOptouts: [], nowUtc: NOW }, 'DUPLICATE_SEQUENCE');
  assertCode({ records: [one, { ...one, seq: 2 }], evidenceSpans: noEvidence, groupOptouts: [], nowUtc: NOW }, 'DUPLICATE_RECORD_ID');
  assertCode({ records: [{ ...one, recordedAtUtc: 'bad' }], evidenceSpans: noEvidence, groupOptouts: [], nowUtc: NOW }, 'INVALID_RECORD');
});
