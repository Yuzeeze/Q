import assert from 'node:assert/strict';
import test from 'node:test';
import { chatSchema } from '../shared/ai.ts';

test('ChatGPT effort is optional, enumerated, and isolated from other providers', () => {
  const chat = { provider: 'chatgpt', model: 'mock', input: [{ role: 'user', content: 'test' }] };
  assert.ok(chatSchema.safeParse(chat).success);
  assert.ok(chatSchema.safeParse({ ...chat, reasoningEffort: 'high' }).success);
  assert.ok(!chatSchema.safeParse({ ...chat, reasoningEffort: 'unknown' }).success);
  assert.ok(!chatSchema.safeParse({ ...chat, provider: 'deepseek', reasoningEffort: 'high' }).success);
});

test('vendored client preserves model capabilities and sends only explicit effort', async t => {
  const dist = new URL('../node_modules/@siwc/local/dist/', import.meta.url);
  const { streamResponse } = await import(new URL('responses.js', dist).href);
  const { listModels } = await import(new URL('models.js', dist).href);
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (String(url).endsWith('/models')) return Response.json({ models: [
      { slug: 'mock', display_name: 'Mock', visibility: 'list', supported_reasoning_levels: [{ effort: 'high' }] },
    ] });
    requests.push(JSON.parse(String(init.body)));
    return new Response('data: {"type":"response.output_text.delta","delta":"OK"}\n\ndata: {"type":"response.completed"}\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  });
  const signal = new AbortController().signal;
  assert.deepEqual((await listModels('dummy', signal))[0].reasoningEfforts, ['high']);
  for (const reasoningEffort of [undefined, 'high']) {
    await streamResponse('dummy', { model: 'mock', input: 'test', reasoningEffort }, signal);
  }
  assert.equal('reasoning' in requests[0], false);
  assert.deepEqual(requests[1].reasoning, { effort: 'high' });
  assert.equal(requests[1].store, false);
});
