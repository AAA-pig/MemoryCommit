import test from 'node:test';
import assert from 'node:assert/strict';
import { createActiveMemoryRepositories } from '../../core/repositories/active-memory-repositories.js';
import { computeProposalDigest } from '../../core/gate-write/commit-pipeline.js';
import { addSource, buildProposal, FIXED_NOW, makeCore, seedTwoDayFact, spanOf } from '../helpers.js';

test('repositories: item, source, session, relationship and proposal reads share one Active Memory snapshot', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const itemId = seeded.receipt.itemId as string;
  const repos = createActiveMemoryRepositories(core.store);
  assert.equal(repos.items.list().length, 1);
  assert.equal(repos.items.get(itemId)?.id, itemId);
  assert.equal(repos.items.get('nope'), undefined);
  assert.equal(repos.sources.get(seeded.first.id)?.id, seeded.first.id);
  assert.equal(repos.sources.get('nope'), undefined);
  assert.ok(repos.sources.listBySession('session-1').length >= 2);
  assert.equal(repos.sources.listBySession('other').length, 0);
  await core.store.transact((draft) => {
    draft.conversationSessions['sess'] = { sessionId: 'sess', updatedAtUtc: FIXED_NOW };
    draft.relationships['rel-1'] = {
      id: 'rel-1', fromItemId: itemId, toItemId: itemId, type: 'related', createdAtUtc: FIXED_NOW,
      sourceIds: [], evidenceSpans: [], createdBy: 'system',
    };
  });
  assert.equal(repos.sessions.get('sess')?.sessionId, 'sess');
  assert.equal(repos.sessions.list().length, 1);
  assert.equal(repos.sessions.get('nope'), undefined);
  assert.equal(repos.relationships.list().length, 1);
  assert.equal(repos.relationships.list(itemId).length, 1);
  assert.equal(repos.relationships.list('other').length, 0);
  assert.equal(repos.relationships.traverse(itemId, { maxHops: 1 }).length, 0);
  const src = await addSource(core, { rawText: 'repository source' });
  const snap = await core.captureSnapshot({ runId: 'repo-run', cycle: 'manual' });
  const raw = buildProposal(snap, [spanOf(src)], { content: 'repository item', candidateKind: 'lesson', topicSlot: 'repo' });
  const digest = computeProposalDigest(raw);
  const receipt = await core.commitProposal(raw);
  assert.equal(repos.proposals.receiptByDigest(digest)?.proposalId, receipt.proposalId);
  assert.equal(repos.proposals.receiptByDigest('missing'), undefined);
  assert.equal(repos.proposals.recentReceipts(1).length, 1);
  assert.equal(repos.proposals.recentReceipts(0).length, 1);
  await core.commitProposal({});
  assert.equal(repos.proposals.rejections(1).length, 1);
  assert.equal(repos.proposals.rejections(0).length, 1);
});
