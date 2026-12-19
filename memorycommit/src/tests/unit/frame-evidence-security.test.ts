import test from 'node:test';
import assert from 'node:assert/strict';
import { ITEM_KINDS } from '../../core/types/constitution.js';
import { addSource, commitOnSnapshot, makeCore, spanOf } from '../helpers.js';

const NON_LITERAL_FRAMES = ['joke', 'roleplay', 'fiction', 'quote', 'unknown'] as const;

test('frame restriction: every non-literal frame is rejected for every formal memory kind', async () => {
  for (const frame of NON_LITERAL_FRAMES) {
    const core = makeCore();
    const src = await addSource(core, { rawText: 'I like apples.', frame, isRoleplaySegment: frame === 'roleplay' });
    const snap = await core.captureSnapshot({ runId: `frame-${frame}`, cycle: 'manual' });
    for (const candidateKind of ITEM_KINDS) {
      const receipt = await commitOnSnapshot(core, snap, [spanOf(src)], {
        candidateKind, content: `claim about apples from ${frame}`, topicSlot: `frame.${frame}.${candidateKind}`,
      });
      assert.equal(receipt.accepted, false, `${frame}/${candidateKind}`);
      assert.equal(receipt.reasonCode, 'FRAME_ESCALATION_FORBIDDEN', `${frame}/${candidateKind}`);
    }
    assert.equal(Object.keys(core.readState().items).length, 0);
  }
});

test('frame restriction: explicit user_confirmation source permits evaluation without rewriting the original', async () => {
  const core = makeCore();
  const roleplay = await addSource(core, { rawText: 'I am an alien.', frame: 'roleplay', isRoleplaySegment: true });
  const confirmation = await addSource(core, {
    rawText: 'I am an alien.', frame: 'literal', provenance: 'user_confirmation', confirmedFromSourceId: roleplay.id,
  });
  const snap = await core.captureSnapshot({ runId: 'frame-confirm', cycle: 'manual' });
  for (const candidateKind of ['lesson', 'opinion', 'experience'] as const) {
    const receipt = await commitOnSnapshot(core, snap, [spanOf(confirmation)], {
      candidateKind, content: `confirmed ${candidateKind}`, topicSlot: `confirmed.${candidateKind}`,
    });
    assert.equal(receipt.accepted, true, candidateKind);
  }
  const state = core.readState();
  assert.equal(state.sources[roleplay.id]?.frame, 'roleplay');
  assert.equal(state.sources[roleplay.id]?.isRoleplaySegment, true);
  assert.equal(state.sources[roleplay.id]?.rawText, 'I am an alien.');
  assert.equal(state.sources[confirmation.id]?.provenance, 'user_confirmation');
  assert.equal(state.sources[confirmation.id]?.confirmedFromSourceId, roleplay.id);
});

test('frame restriction: an unbound user_confirmation marker is rejected, and a still-nonliteral confirmation is rejected', async () => {
  const core = makeCore();
  const unbound = await addSource(core, { rawText: 'I like apples.', frame: 'literal', provenance: 'user_confirmation' });
  const snap = await core.captureSnapshot({ runId: 'frame-unbound', cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snap, [spanOf(unbound)], { candidateKind: 'lesson', topicSlot: 'x' });
  assert.equal(receipt.accepted, false);
  assert.equal(receipt.reasonCode, 'USER_CONFIRMATION_UNBOUND');
  const missing = await addSource(core, {
    rawText: 'I like apples.', frame: 'literal', provenance: 'user_confirmation', confirmedFromSourceId: 'missing-original',
  });
  const snap2 = await core.captureSnapshot({ runId: 'frame-unbound2', cycle: 'manual' });
  assert.equal((await commitOnSnapshot(core, snap2, [spanOf(missing)], { candidateKind: 'opinion', topicSlot: 'x' })).reasonCode, 'USER_CONFIRMATION_UNBOUND');
  const nonliteralConfirmed = await addSource(core, {
    rawText: 'I like apples.', frame: 'quote', provenance: 'user_confirmation', confirmedFromSourceId: missing.id,
  });
  const snap3 = await core.captureSnapshot({ runId: 'frame-unbound3', cycle: 'manual' });
  assert.equal((await commitOnSnapshot(core, snap3, [spanOf(nonliteralConfirmed)], { candidateKind: 'opinion', topicSlot: 'x' })).reasonCode, 'FRAME_ESCALATION_FORBIDDEN');
});
