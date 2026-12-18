import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeDispatcher, BRIDGE_PROTOCOL_VERSION } from '../../bridge/bridge.js';
import { ConversationArchive } from '../../core/archive/conversation-archive.js';
import { FIXED_NOW, makeCore } from '../helpers.js';

test('bridge contract: every response carries a protocol version and archive operations use the shared archive', async () => {
  const core = makeCore();
  const archive = new ConversationArchive();
  const dispatcher = new BridgeDispatcher(core, 'state.json', archive);
  const unknown = await dispatcher.handle({ id: 'x', op: 'nope' });
  assert.equal(unknown.protocolVersion, BRIDGE_PROTOCOL_VERSION);
  assert.equal(unknown.ok, false);
  const ping = await dispatcher.handle({ id: 1, op: 'ping' });
  assert.equal(ping.protocolVersion, BRIDGE_PROTOCOL_VERSION);
  assert.equal(ping.ok, true);
  archive.append({
    id: 'bridge-archive-1', sessionId: 's', speaker: 'owner', audience: ['owner'], rawText: 'Archived greeting',
    frame: 'literal', isRoleplaySegment: false, validTimeUtc: FIXED_NOW, timeQuality: 'exact', recordedAtUtc: FIXED_NOW,
    provenance: 'live',
  });
  const listed = await dispatcher.handle({ id: 2, op: 'list_archive', args: { query: 'greeting', limit: 5 } });
  assert.equal(listed.ok, true);
  const listedResult = listed.result as { records: { id: string }[]; total: number };
  assert.equal(listedResult.records[0]?.id, 'bridge-archive-1');
  assert.equal(listedResult.total, 1);
  const page = await dispatcher.handle({ id: 3, op: 'archive_read_after', args: { cursor: '0', limit: 1 } });
  const pageResult = page.result as { records: { id: string }[]; nextCursor: string; hasMore: boolean };
  assert.equal(pageResult.records[0]?.id, 'bridge-archive-1');
  assert.equal(pageResult.nextCursor, '1');
  assert.equal(pageResult.hasMore, false);
  const health = await dispatcher.handle({ id: 4, op: 'health' });
  assert.equal((health.result as { archiveRecordCount: number }).archiveRecordCount, 1);
});
