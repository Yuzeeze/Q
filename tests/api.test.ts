import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api, requestRoots } from '../src/services/api.ts';

test('successful API responses with HTML or null report invalid data', async (t) => {
  const fetchResponse = t.mock.method(globalThis, 'fetch', async () => new Response('<!doctype html>'));
  await assert.rejects(api('/api/roots'), { code: 'invalid_response', status: 200 });
  fetchResponse.mock.mockImplementation(async () => Response.json(null));
  await assert.rejects(api('/api/roots'), { code: 'invalid_response', status: 200 });
});

test('HTTP failures preserve their API codes or use a fallback for non-JSON bodies', async (t) => {
  const fetchResponse = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ code: 'stale_revision', message: '版本冲突' }, { status: 409 }));
  await assert.rejects(api('/api/workspace'), { code: 'stale_revision', message: '版本冲突', status: 409 });
  fetchResponse.mock.mockImplementation(async () => new Response('<!doctype html>', { status: 404 }));
  await assert.rejects(api('/api/roots'), { code: 'request_failed', status: 404 });
});

test('roots responses require a list of valid directory grants', async (t) => {
  const fetchResponse = t.mock.method(globalThis, 'fetch', async () => Response.json({ roots: [] }));
  await assert.rejects(requestRoots(), { code: 'invalid_response' });
  fetchResponse.mock.mockImplementation(async () => Response.json([null]));
  await assert.rejects(requestRoots(), { code: 'invalid_response' });
  const roots = [{ id: 'demo', label: '演示资料', directory: 'C:\\Example', writable: false }];
  fetchResponse.mock.mockImplementation(async () => Response.json(roots));
  assert.deepEqual(await requestRoots(), roots);
});
