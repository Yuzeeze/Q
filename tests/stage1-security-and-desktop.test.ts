import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import type { SecurityAuditEvent } from '../server/app.ts';
import { acquireInstanceLock, InstanceLockError } from '../server/instanceLock.ts';
import { createStore } from '../server/store.ts';
import { transformKey } from '../server/windowsSecrets.ts';
import { createPlatformAdapter, sanitizeExternalUrl } from '../src/platform/adapter.ts';

const require = createRequire(import.meta.url);
const electronSecurity = require('../electron/security.cjs') as {
  isBlockedThirdPartyUrl: (url: string) => { blocked: boolean; reason?: string };
  isAllowedExternalUrl: (url: string) => boolean;
  isAllowedThirdPartyNavigationUrl: (url: string) => boolean;
};

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'mlw-stage1-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('single-writer instance lock prevents duplicate writers and recovers stale locks with backup', async () => {
  await withTempDir(async (dir) => {
    const store = createStore(dir);
    await store.load();

    const first = await acquireInstanceLock(dir, { mode: 'desktop', port: 5173, appVersion: '0.1.0', schemaVersion: 1 });
    await first.updatePort(55123);

    // Second live instance must be rejected
    await assert.rejects(
      () => acquireInstanceLock(dir, { mode: 'web', port: 5173, appVersion: '0.1.0', schemaVersion: 1 }),
      (error: unknown) => error instanceof InstanceLockError && error.code === 'instance_already_running' && error.holder?.port === 55123,
    );

    await first.release();

    // Simulate abnormal crash leaving a stale lock pointing to a non-existent PID
    await writeFile(join(dir, 'server.lock'), JSON.stringify({
      token: 'dead-token',
      pid: 99999999,
      port: 5173,
      mode: 'desktop',
      appVersion: '0.1.0',
      schemaVersion: 1,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
    }));

    const recovered = await acquireInstanceLock(dir, { mode: 'desktop', port: 55124, appVersion: '0.1.0', schemaVersion: 1 });
    assert.equal(recovered.recoveredStaleLock, true);
    assert.ok(recovered.backupPath, 'expected a pre-recovery workspace backup');

    const backups = await readdir(join(dir, 'backups'));
    assert.ok(backups.some((name) => name.includes('stale-recovery') && name.endsWith('.json')));
    await recovered.release();
  });
});

test('store refuses newer schemaVersion without overwriting existing data', async () => {
  await withTempDir(async (dir) => {
    const futurePayload = JSON.stringify({
      revision: '00000000-0000-4000-8000-000000000001',
      workspace: { schemaVersion: 99, courses: [], activeCourseId: null },
    });
    const target = join(dir, 'workspace.json');
    await writeFile(target, futurePayload, 'utf8');

    const store = createStore(dir);
    await assert.rejects(
      () => store.load(),
      (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: string }).code === 'newer_schema_version',
    );
    assert.equal(await readFile(target, 'utf8'), futurePayload);
  });
});

test('desktopToken enforces X-MLW-Token on all /api/* requests with zero unauthorized side effects', async () => {
  await withTempDir(async (dir) => {
    const events: SecurityAuditEvent[] = [];
    const token = 'a'.repeat(64);
    const app = createApp({
      dataDirectory: dir,
      hostForTests: '127.0.0.1:5173',
      desktopToken: token,
      runtimeMode: 'desktop',
      onSecurityEvent: (evt) => events.push(evt),
    });

    try {
      // Seed valid workspace via authenticated load
      const okLoad = await app.inject({
        method: 'GET',
        url: '/api/workspace',
        headers: { host: '127.0.0.1:5173', 'x-mlw-token': token },
      });
      assert.equal(okLoad.statusCode, 200);
      const snapshot = okLoad.json() as { revision: string; workspace: unknown };
      const beforeDisk = await readFile(join(dir, 'workspace.json'), 'utf8');

      // Missing token GET -> 401
      const noTokenGet = await app.inject({
        method: 'GET',
        url: '/api/workspace',
        headers: { host: '127.0.0.1:5173' },
      });
      assert.equal(noTokenGet.statusCode, 401);

      // Wrong token PUT -> 401 and zero disk mutation
      const wrongTokenPut = await app.inject({
        method: 'PUT',
        url: '/api/workspace',
        headers: {
          host: '127.0.0.1:5173',
          origin: 'http://127.0.0.1:5173',
          'content-type': 'application/json',
          'x-mlw-token': 'b'.repeat(64),
        },
        payload: { revision: snapshot.revision, workspace: {} },
      });
      assert.equal(wrongTokenPut.statusCode, 401);

      // Missing token AI POST -> 401
      const noTokenAi = await app.inject({
        method: 'POST',
        url: '/api/ai/chat',
        headers: {
          host: '127.0.0.1:5173',
          origin: 'http://127.0.0.1:5173',
          'content-type': 'application/json',
        },
        payload: { provider: 'chatgpt', messages: [{ role: 'user', content: 'test' }] },
      });
      assert.equal(noTokenAi.statusCode, 401);

      // Authenticated health check -> 200
      const health = await app.inject({
        method: 'GET',
        url: '/api/runtime/health',
        headers: { host: '127.0.0.1:5173', 'x-mlw-token': token },
      });
      assert.equal(health.statusCode, 200);
      assert.equal(health.json().mode, 'desktop');

      assert.equal(await readFile(join(dir, 'workspace.json'), 'utf8'), beforeDisk);
      assert.equal(events.filter((e) => e.kind === 'auth_rejected').length, 3);
    } finally {
      await app.close();
    }
  });
});

test('electron security module blocks loopback/private/mapped IPv6/unsafe protocols and allows public sites', () => {
  const mustBlock = [
    'http://127.0.0.1:5173/api/workspace',
    'http://localhost:5173/',
    'http://sub.localhost:5173/',
    'http://[::1]:5173/',
    'http://0x7f000001:5173/',
    'http://2130706433:5173/',
    'http://0177.0.0.1:5173/',
    'http://[::ffff:127.0.0.1]:5173/',
    'http://[::ffff:7f00:1]:5173/',
    'http://10.0.0.1/',
    'http://192.168.1.10/',
    'http://172.16.5.2/',
    'http://169.254.169.254/latest/meta-data/',
    'ws://127.0.0.1:5173/api/watch/events',
    'file:///C:/Windows/win.ini',
    'javascript:alert(1)',
  ];
  for (const url of mustBlock) {
    assert.equal(electronSecurity.isBlockedThirdPartyUrl(url).blocked, true, `expected blocked: ${url}`);
  }

  const mustAllow = [
    'https://www.bilibili.com/video/BV1XQ6mBWEoS/',
    'https://www.coursera.org/',
    'https://www.kdocs.cn/',
    'https://160.1.2.3/course',
  ];
  for (const url of mustAllow) {
    assert.equal(electronSecurity.isBlockedThirdPartyUrl(url).blocked, false, `expected allowed: ${url}`);
    assert.equal(electronSecurity.isAllowedThirdPartyNavigationUrl(url), true, `expected nav allowed: ${url}`);
  }
  assert.equal(electronSecurity.isAllowedExternalUrl('file:///C:/Windows/notepad.exe'), false);
  assert.equal(electronSecurity.isAllowedExternalUrl('javascript:alert(1)'), false);
});

test('platform adapter detects desktop/web/pages modes and blocks unsafe external URLs (XSS/protocol guard)', async () => {
  assert.equal(sanitizeExternalUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeExternalUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sanitizeExternalUrl('file:///C:/Windows/win.ini'), null);
  assert.equal(sanitizeExternalUrl('https://www.coursera.org/learn/c'), 'https://www.coursera.org/learn/c');

  const openedDesktop: string[] = [];
  const desktopAdapter = createPlatformAdapter({
    envMode: 'production',
    bridge: {
      mode: 'desktop',
      versions: { electron: '45.7.0', chrome: '156.0.0.0', node: '24.23.0' },
      openExternal: async (url) => { openedDesktop.push(url); return true; },
      getRuntimeInfo: async () => ({
        mode: 'desktop', electronVersion: '45.7.0', chromiumVersion: '156.0.0.0', nodeVersion: '24.23.0', appVersion: '0.1.0',
      }),
    },
  });
  assert.equal(desktopAdapter.mode, 'desktop');
  assert.equal(await desktopAdapter.openExternal('javascript:alert(1)'), false);
  assert.equal(await desktopAdapter.openExternal('https://www.bilibili.com/'), true);
  assert.deepEqual(openedDesktop, ['https://www.bilibili.com/']);

  const openedWeb: string[] = [];
  const webAdapter = createPlatformAdapter({
    envMode: 'production',
    bridge: undefined,
    openWindow: (url) => openedWeb.push(url),
  });
  assert.equal(webAdapter.mode, 'web');
  assert.equal(await webAdapter.openExternal('https://example.com'), true);
  assert.deepEqual(openedWeb, ['https://example.com/']);

  const pagesAdapter = createPlatformAdapter({ envMode: 'pages', bridge: undefined });
  assert.equal(pagesAdapter.mode, 'pages');
  assert.equal(pagesAdapter.isPagesDemo, true);
});

test('Windows DPAPI secret roundtrip remains compatible', { skip: process.platform !== 'win32' }, async () => {
  const payload = JSON.stringify({ provider: 'chatgpt', token: '测试凭据-' + Date.now() });
  const encrypted = await transformKey(payload, 'protect');
  assert.notEqual(encrypted, payload);
  const decrypted = await transformKey(encrypted, 'unprotect');
  assert.equal(decrypted, payload);
});
