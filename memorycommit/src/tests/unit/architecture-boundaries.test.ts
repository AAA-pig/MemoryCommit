import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchMemoryItems } from '../../core/search.js';
import { validateEvidenceAndRelations } from '../../core/gate-write/evidence-guard.js';
import { makeCore, seedTwoDayFact } from '../helpers.js';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const read = (relative: string): string => readFileSync(path.join(repoRoot, relative), 'utf8');

test('architecture boundary: Python only forwards platform events to TS conversation operations', () => {
  const integration = read('ts_core_integration.py');
  assert.match(integration, /bridge\.conversation_request/);
  assert.match(integration, /bridge\.conversation_response/);
  assert.match(integration, /bridge\.conversation_propose/);
  assert.doesNotMatch(integration, /bridge\.egress\b/);
  assert.doesNotMatch(integration, /bridge\.(commit_proposal|capture_snapshot|observe_astrbot_event)\b/);
  assert.doesNotMatch(integration, /sqlite3|state\.json/);
  assert.doesNotMatch(read('ts_core_bridge.py'), /sqlite3/);
  assert.ok(read('main.py').split(/\r?\n/).length <= 65);
});

test('architecture boundary: ModelAdapter has no storage dependency and LegacyHistoryReader cannot import Core', () => {
  const model = read('memorycommit/src/model/model-adapter.ts');
  const modelImports = model.split(/\r?\n/).filter((line) => line.includes('import ')).join('\n');
  assert.doesNotMatch(modelImports, /memory-core|store\/|database|sqlite/i);
  const legacyReader = read('memorycommit/src/core/legacy-history/legacy-history-reader.ts');
  assert.doesNotMatch(legacyReader, /memory-core|store\/db/);
  assert.match(legacyReader, /readOnly: true/);
  assert.doesNotMatch(read('memorycommit/src/bridge/bridge.ts'), /readLegacyLedger/);
});

test('architecture boundary: default Active Memory search ignores legacy clue graph; explicit unit search can still use it', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core, { content: '用户喜欢苹果派' });
  const itemId = seeded.receipt.itemId as string;
  await core.setLegacyClueGraph({
    clues: [{ id: 'c-legacy', content: '冷气' }],
    memoryClues: [{ clueId: 'c-legacy', itemId, weight: 1 }],
    links: [],
  });
  const graph = core.readState().legacyClueGraph;
  assert.ok(graph !== undefined);
  const item = core.readState().items[itemId]!;
  const pureGraphHit = searchMemoryItems([item], '冷气', { nowUtc: core.nowUtc(), clueGraph: graph });
  assert.ok(pureGraphHit.length > 0);
  assert.equal(core.search('冷气', 5).length, 0);
  assert.equal(core.search('苹果派', 5)[0]?.item.id, itemId);
});

test('architecture boundary: legacy history is optional and does not block an empty Active Memory read', async () => {
  const core = makeCore();
  const result = await core.recordSource({ id: 'active-only', sessionId: 's', speaker: 'owner', rawText: 'hello' });
  assert.equal(result.id, 'active-only');
  assert.equal(core.search('hello', 5).length, 0);
  assert.equal(core.readState().legacyClueGraph, undefined);
});

test('architecture boundary: retrieval evaluation reads state only through read-only TS bridge operations', () => {
  const evaluation = read('retrieval_eval.py');
  assert.match(evaluation, /state_fingerprint/);
  assert.match(evaluation, /retrieval_eval_cases/);
  assert.doesNotMatch(evaluation, /json\.loads\(state_path|shutil\.copyfile\(state_path|state_path\.read_text/);
});

test('architecture boundary: legacy-imported material cannot enter Active retrieval, dreaming, relations or new evidence', async () => {
  const core = makeCore();
  const seeded = await seedTwoDayFact(core);
  const id = seeded.receipt.itemId as string;
  await core.store.transact((draft) => {
    draft.items[id] = { ...draft.items[id]!, migrationRunId: 'legacy-import-run' };
  });
  assert.equal(core.search('apples', 5).length, 0);
  const snapshot = await core.captureSnapshot({ runId: 'legacy-filter-check', cycle: 'manual' });
  assert.equal(snapshot.items.length, 0);
  assert.ok(snapshot.sources.every((source) => source.provenance !== 'legacy_import'));
  const legacySource = await core.recordSource({
    id: 'legacy-src-architecture', sessionId: 'session-1', speaker: 'owner', rawText: 'legacy evidence line', provenance: 'legacy_import',
  });
  const snap2 = await core.captureSnapshot({ runId: 'legacy-filter-check-2', cycle: 'manual' });
  const receipt = await core.commitProposal({
    runId: 'legacy-filter-check-2', actorId: 'model', actorType: 'model', inputSnapshotHash: snap2.snapshotHash,
    candidateKind: 'lesson', subject: 'owner', topicSlot: 'legacy-filter', content: 'legacy claim',
    evidenceSpans: [{ sourceId: legacySource.id, startOffset: 0, endOffset: 7, quotedText: 'legacy ' }],
    reason: 'should be rejected',
  });
  assert.equal(receipt.accepted, false);
  assert.equal(Object.keys(core.readState().items).length, 1);
  const guard = validateEvidenceAndRelations({
    runId: 'legacy-guard-unit', actorId: 'm', actorType: 'model', inputSnapshotHash: 'x', candidateKind: 'lesson',
    subject: 'owner', topicSlot: 'x', content: 'legacy claim', reason: 'r',
    evidenceSpans: [{ sourceId: legacySource.id, startOffset: 0, endOffset: 7, quotedText: 'legacy ' }],
  }, { sourcesById: new Map([[legacySource.id, legacySource]]), suppressedOrPurgedSourceIds: new Set(), snapshotSourceIds: new Set([legacySource.id]) });
  assert.equal(guard.reasonCode, 'LEGACY_HISTORY_NOT_EVIDENCE');
});

test('architecture boundary: forget is no longer model-facing or an unguarded bridge op', () => {
  const main = read('main.py');
  assert.match(main, /llm_tool\(name="memory_request_forget"/);
  assert.doesNotMatch(main, /llm_tool\(name="memory_forget"/);
  const bridge = read('memorycommit/src/bridge/bridge.ts');
  assert.doesNotMatch(bridge, /case 'forget_item'/);
  assert.doesNotMatch(bridge, /core\.forgetItem/);
  assert.match(bridge, /case 'request_forget'/);
  assert.match(bridge, /case 'confirm_forget_request'/);
  assert.match(bridge, /core\.confirmForgetRequest\(/);
  assert.doesNotMatch(bridge, /case 'add_tombstone'/);
  assert.doesNotMatch(bridge, /core\.addTombstone/);
  assert.match(bridge, /case 'request_forget_by_content'/);
  assert.doesNotMatch(read('memorycommit/src/core/memory-core.ts'), /async addTombstone\(/);
  assert.doesNotMatch(read('ts_core_bridge.py'), /def add_tombstone/);
  assert.doesNotMatch(read('ts_core_integration.py'), /bridge\.forget_item/);
  assert.doesNotMatch(read('ts_core_integration.py'), /bridge\.add_tombstone/);
  assert.match(read('ts_core_integration.py'), /request_forget_by_content/);
  assert.match(read('ts_core_integration.py'), /确认清除/);
});
