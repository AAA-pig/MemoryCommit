import test from 'node:test';
import assert from 'node:assert/strict';
import { completeWithTimeout, MockModelAdapter, ModelAdapterError } from '../../model/model-adapter.js';

test('model adapter: mock records requests, returns scripted text and JSON, and exposes capabilities', async () => {
  const adapter = new MockModelAdapter([{ text: 'plain answer' }, { text: '{"ok":true}' }, { text: '{bad json' }]);
  assert.equal(adapter.id, 'mock-model');
  assert.equal(adapter.capabilities().supportsStructuredOutput, true);
  assert.deepEqual(await adapter.health(), { ok: true });
  const request = { messages: [{ role: 'user' as const, content: 'hi' }] };
  const first = await adapter.complete(request);
  assert.equal(first.text, 'plain answer');
  assert.equal(adapter.requests.length, 1);
  const json = await adapter.complete({ ...request, responseFormat: 'json' });
  assert.deepEqual(json.parsed, { ok: true });
  await assert.rejects(() => adapter.complete({ ...request, responseFormat: 'json' }), (error: unknown) => {
    return error instanceof ModelAdapterError && error.code === 'MODEL_INVALID_RESPONSE';
  });
});

test('model adapter: scripted parsed values, errors, no replies and health state stay explicit', async () => {
  const adapter = new MockModelAdapter([
    { text: 'ignored', parsed: { explicit: true } },
    { text: 'bad', error: { code: 'MODEL_PROVIDER_ERROR', message: 'upstream down' } },
  ]);
  const request = { messages: [{ role: 'user' as const, content: 'x' }] };
  const parsed = await adapter.complete({ ...request, responseFormat: 'json' });
  assert.deepEqual(parsed.parsed, { explicit: true });
  await assert.rejects(() => adapter.complete(request), /upstream down/);
  await assert.rejects(() => adapter.complete(request), /no scripted reply/);
  adapter.setHealthy(false);
  assert.equal((await adapter.health()).ok, false);
  await assert.rejects(() => adapter.complete(request), (error: unknown) => {
    return error instanceof ModelAdapterError && error.code === 'MODEL_UNAVAILABLE';
  });
  adapter.setHealthy(true);
  assert.equal((await adapter.health()).ok, true);
  assert.equal(new MockModelAdapter([], { healthy: false }).capabilities().maxOutputTokens, 2048);
});

test('model adapter: timeout helper rejects hung calls with typed timeout and success passes through', async () => {
  const fast = new MockModelAdapter([{ text: 'ok' }]);
  assert.equal((await completeWithTimeout(fast, { messages: [] }, 1000)).text, 'ok');
  const slow = new MockModelAdapter([{ text: 'later', delayMs: 50 }]);
  await assert.rejects(() => completeWithTimeout(slow, { messages: [] }, 5), (error: unknown) => {
    return error instanceof ModelAdapterError && error.code === 'MODEL_TIMEOUT';
  });
  const aborted = new AbortController();
  aborted.abort();
  const aborter = new MockModelAdapter([{ text: 'never' }]);
  await assert.rejects(() => aborter.complete({ messages: [] }, { signal: aborted.signal }), /aborted/);
});
