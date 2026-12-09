import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/app.ts';

test('directory stream publishes authorized changes, limits connections, and closes with the app', { timeout: 15_000 }, async () => {
  const base = await mkdtemp(join(tmpdir(), 'mlw-watch-http-'));
  const directory = join(base, 'notes');
  await mkdir(directory);
  const app = createApp({ dataDirectory: join(base, 'data') });
  const controller = new AbortController();
  let closed = false;
  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const endpoint = origin + '/api/watch/events';
    const response = await fetch(endpoint, { signal: controller.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/u);
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    async function waitForFrame(predicate: (frame: string) => boolean) {
      while (true) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (predicate(frame)) return frame;
          continue;
        }
        const chunk = await reader.read();
        assert.ok(!chunk.done, 'directory stream closed before the expected event');
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    }
    const headers = { origin, 'content-type': 'application/json' };
    await waitForFrame((frame) => frame.startsWith(': connected'));
    const granted = await fetch(origin + '/api/roots', { method: 'POST', headers, body: JSON.stringify({
      id: 'watched', label: 'Watch', directory, writable: false,
    }) });
    assert.equal(granted.status, 200);
    await granted.json();
    await waitForFrame((frame) => frame.startsWith('event: roots-changed') && frame.includes('"watched"'));
    const stats = (await fetch(origin + '/api/vault/stats?rootId=watched'));
    assert.equal((await stats.json()).markdownCount, 0);
    await writeFile(join(directory, 'fresh.md'), '# New note');
    const change = await waitForFrame((frame) => frame.startsWith('event: root-change') && frame.includes('fresh.md'));
    assert.ok(!change.includes(directory));
    assert.equal((await (await fetch(origin + '/api/vault/stats?rootId=watched')).json()).markdownCount, 1);
    const others = await Promise.all(Array.from({ length: 15 }, () => fetch(endpoint, { signal: controller.signal })));
    assert.ok(others.every(({ status }) => status === 200));
    assert.equal((await fetch(endpoint, { signal: controller.signal })).status, 429);
    const removed = await fetch(origin + '/api/roots', { method: 'DELETE', headers, body: JSON.stringify('watched') });
    assert.equal(removed.status, 200);
    await removed.json();
    await waitForFrame((frame) => frame.startsWith('event: root-revoked') && frame.includes('"watched"'));
    assert.equal((await fetch(origin + '/api/vault/stats?rootId=watched')).status, 403);
    const before = performance.now();
    await app.close();
    closed = true;
    assert.ok(performance.now() - before < 500, 'app.close should release live streams immediately');
  } finally {
    controller.abort();
    if (!closed) await app.close();
    await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
