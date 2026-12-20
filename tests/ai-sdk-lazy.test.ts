import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { registerHooks } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Track every resolution of the heavy AI SDKs (and their internal files) so we can
// assert they stay out of the server boot graph. node --test isolates this file in
// its own process, and app.ts is imported dynamically after the hook is installed.
const heavySpecifier = /^(openai|@siwc\/local|jose|proper-lockfile)(\/|$)/;
const heavyParent = /node_modules\/(openai|jose|proper-lockfile|@siwc\/local)\//;
const heavyLoads = new Set<string>();
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (heavySpecifier.test(specifier) || (context.parentURL && heavyParent.test(context.parentURL))) {
      heavyLoads.add(specifier);
    }
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

const host = '127.0.0.1:4553';
async function setup(t: import('node:test').TestContext) {
  const { createApp } = await import('../server/app.ts');
  const directory = await mkdtemp(join(tmpdir(), 'q-ai-lazy-'));
  const app = createApp({ dataDirectory: directory, hostForTests: host });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const post = (url: string, payload: object) => app.inject({
    method: 'POST', url: '/api/ai/' + url, headers: { host, origin: 'http://' + host }, payload,
  });
  return { post };
}

test('server boot and keyless AI routes keep SDKs unloaded until first account use', async t => {
  const { post } = await setup(t);
  assert.deepEqual([...heavyLoads], [], 'boot must not resolve AI SDKs');
  assert.equal((await post('status', { provider: 'deepseek' })).json().status, 'disconnected');
  assert.equal((await post('models', { provider: 'deepseek' })).statusCode, 409);
  assert.deepEqual([...heavyLoads], [], 'keyless status/models must not load SDKs');

  assert.equal((await post('status', { provider: 'chatgpt' })).json().status, 'disconnected');
  assert.ok(heavyLoads.has('@siwc/local'), 'first ChatGPT use loads the SDK');
  assert.ok([...heavyLoads].some(s => s === 'openai' || s.startsWith('openai/')),
    'openai error classes load alongside the SDK');
});

test('lazily loaded OpenAI adapter streams and classifies API errors', { skip: process.platform !== 'win32' }, async t => {
  const { post } = await setup(t);
  const secret = 'test-key-0123456789';
  let deny = false;
  t.mock.method(globalThis, 'fetch', async (request: RequestInfo | URL, init?: RequestInit) => {
    const url = String(request);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + secret);
    if (deny) return Response.json({ error: { message: 'bad key' } }, { status: 401 });
    if (url.endsWith('/models')) return Response.json({ data: [{ id: 'test-model' }] });
    const event = JSON.stringify({ choices: [{ index: 0, delta: { content: 'Q_OK' }, finish_reason: 'stop' }] });
    return new Response('data: ' + event + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  assert.equal((await post('key', { provider: 'deepseek', key: secret })).statusCode, 200);
  assert.deepEqual((await post('models', { provider: 'deepseek' })).json(), [{ slug: 'test-model', displayName: 'test-model' }]);
  const response = await post('chat', { provider: 'deepseek', model: 'test-model', input: [{ role: 'user', content: 'explain' }] });
  assert.deepEqual(response.body.trim().split('\n').map(s => JSON.parse(s)), [{ delta: 'Q_OK' }, { done: true, text: 'Q_OK' }]);

  deny = true;
  const denied = await post('models', { provider: 'deepseek' });
  assert.equal(denied.statusCode, 502);
  assert.equal(denied.json().message, '授权、套餐或模型不可用，请检查连接和使用权限。');
});