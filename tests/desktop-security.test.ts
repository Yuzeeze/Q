import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createApp } from '../server/app.ts';
import type { SecurityAuditEvent } from '../server/app.ts';
import { acquireDataDirectoryLock, DataDirectoryLockError } from '../server/dataDirectoryLock.ts';
import { createStore } from '../server/store.ts';
import { transformKey } from '../server/windowsSecrets.ts';
import { createPlatformAdapter, sanitizeExternalUrl } from '../src/platform/adapter.ts';

const require = createRequire(import.meta.url);
const electronSecurity = require('../electron/security.cjs') as {
  deriveStableLoopbackPort: (dataDirectory: string) => number;
  isBlockedThirdPartyUrl: (url: string) => { blocked: boolean; reason?: string };
  isAllowedExternalUrl: (url: string) => boolean;
  isExternalAppProtocolUrl: (url: string) => boolean;
  isAllowedThirdPartyNavigationUrl: (url: string) => boolean;
  isTrustedShellOrigin: (url: string, trustedOrigin: string) => boolean;
  isTrustedShellSubframeUrl: (url: string, trustedOrigin: string) => boolean;
  stripHeaderCaseInsensitive: (headers: Record<string, string>, targetLowerName: string) => Record<string, string>;
  evaluateDesktopTokenInjection: (
    details: Record<string, unknown>,
    context: Record<string, unknown>,
  ) => { inject: boolean; reason: string };
};

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'mlw-desktop-security-'));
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

    const first = await acquireDataDirectoryLock(dir, { mode: 'desktop', port: 5173, appVersion: '0.1.0', schemaVersion: 1 });
    await first.updatePort(55123);

    // Second live instance must be rejected
    await assert.rejects(
      () => acquireDataDirectoryLock(dir, { mode: 'web', port: 5173, appVersion: '0.1.0', schemaVersion: 1 }),
      (error: unknown) => error instanceof DataDirectoryLockError && error.code === 'instance_already_running' && error.holder?.port === 55123,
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

    const recovered = await acquireDataDirectoryLock(dir, { mode: 'desktop', port: 55124, appVersion: '0.1.0', schemaVersion: 1 });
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
  assert.equal(electronSecurity.isAllowedExternalUrl('obsidian://open?vault=Notes&file=a.md'), true);
  assert.equal(electronSecurity.isAllowedExternalUrl('vscode://file/C:/project/a.ts'), true);
  assert.equal(electronSecurity.isExternalAppProtocolUrl('obsidian://open?vault=Notes&file=a.md'), true);
  assert.equal(electronSecurity.isExternalAppProtocolUrl('vscode://file/C:/project/a.ts'), true);
  assert.equal(electronSecurity.isExternalAppProtocolUrl('https://example.com/'), false);
  assert.equal(electronSecurity.isExternalAppProtocolUrl('http://127.0.0.1:5173/'), false);
  assert.equal(electronSecurity.isExternalAppProtocolUrl('file:///C:/Windows/notepad.exe'), false);
  assert.equal(electronSecurity.isExternalAppProtocolUrl('javascript:alert(1)'), false);

  const p1 = electronSecurity.deriveStableLoopbackPort('C:\\Users\\demo\\Q\\data');
  const p2 = electronSecurity.deriveStableLoopbackPort('c:\\users\\demo\\q\\data');
  const p3 = electronSecurity.deriveStableLoopbackPort('C:\\Users\\demo\\other\\data');
  assert.ok(p1 >= 41000 && p1 < 49000, `expected port in [41000, 49000), got ${p1}`);
  assert.equal(p1, p2, 'same data directory should keep stable loopback origin across restarts');
  assert.notEqual(p1, p3, 'distinct data directories should map to distinct preferred ports');
});

test('platform adapter detects desktop/web/pages modes and blocks unsafe external URLs (XSS/protocol guard)', async () => {
  assert.equal(sanitizeExternalUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeExternalUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sanitizeExternalUrl('file:///C:/Windows/win.ini'), null);
  assert.equal(sanitizeExternalUrl('https://www.coursera.org/learn/c'), 'https://www.coursera.org/learn/c');

  const openedDesktop: string[] = [];
  let desktopCloseRequests = 0;
  const desktopAdapter = createPlatformAdapter({
    envMode: 'production',
    bridge: {
      mode: 'desktop',
      versions: { electron: '45.7.0', chrome: '156.0.0.0', node: '24.23.0' },
      openExternal: async (url) => { openedDesktop.push(url); return true; },
      getRuntimeInfo: async () => ({
        mode: 'desktop', electronVersion: '45.7.0', chromiumVersion: '156.0.0.0', nodeVersion: '24.23.0', appVersion: '0.1.0',
      }),
      closeWindow: async () => { desktopCloseRequests++; return true; },
    },
  });
  assert.equal(desktopAdapter.mode, 'desktop');
  assert.equal(await desktopAdapter.openExternal('javascript:alert(1)'), false);
  assert.equal(await desktopAdapter.openExternal('https://www.bilibili.com/'), true);
  assert.equal(await desktopAdapter.openExternal('obsidian://open?vault=Test&file=a.md'), true);
  assert.equal(await desktopAdapter.openExternal('vscode://file/C:/a.ts'), true);
  assert.deepEqual(openedDesktop, [
    'https://www.bilibili.com/',
    'obsidian://open?vault=Test&file=a.md',
    'vscode://file/C:/a.ts',
  ]);
  assert.equal(await desktopAdapter.closeWindow(), true);
  assert.equal(desktopCloseRequests, 1);

  const openedWeb: string[] = [];
  const webAdapter = createPlatformAdapter({
    envMode: 'production',
    bridge: undefined,
    openWindow: (url) => openedWeb.push(url),
  });
  assert.equal(webAdapter.mode, 'web');
  assert.equal(await webAdapter.openExternal('https://example.com'), true);
  assert.deepEqual(openedWeb, ['https://example.com/']);
  assert.equal(await webAdapter.closeWindow(), false);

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

test('progressive startup enforces token auth and file root authorization BEFORE background watchers start', async () => {
  await withTempDir(async (dir) => {
    const token = 'c'.repeat(64);
    let bgCallbackFired = false;
    const app = createApp({
      dataDirectory: dir,
      desktopToken: token,
      runtimeMode: 'desktop',
      deferBackgroundInit: true,
      onBackgroundServicesReady: () => { bgCallbackFired = true; },
    });

    try {
      const origin = await app.listen({ host: '127.0.0.1', port: 0 });

      // Immediately after listen() — BEFORE startBackgroundServices() is called:
      // 1) Health shows securityReady=true and backgroundWatchersReady=false
      const healthBefore = await fetch(`${origin}/api/runtime/health`, {
        headers: { 'X-MLW-Token': token },
      });
      assert.equal(healthBefore.status, 200);
      const healthJson = await healthBefore.json() as { securityReady: boolean; backgroundWatchersReady: boolean };
      assert.equal(healthJson.securityReady, true);
      assert.equal(healthJson.backgroundWatchersReady, false);

      // 2) Unauthorized API request MUST be rejected with 401 immediately
      const unauth = await fetch(`${origin}/api/workspace`);
      assert.equal(unauth.status, 401);

      // 3) Unauthorized root file access MUST be rejected with 403 immediately
      const unauthRoot = await fetch(`${origin}/api/note?rootId=ungranted-root&path=secret.md`, {
        headers: { 'X-MLW-Token': token },
      });
      assert.equal(unauthRoot.status, 403);

      // 4) Start background directory watchers asynchronously
      await app.startBackgroundServices();
      assert.equal(bgCallbackFired, true);
      const healthAfter = await fetch(`${origin}/api/runtime/health`, {
        headers: { 'X-MLW-Token': token },
      });
      const afterJson = await healthAfter.json() as { backgroundWatchersReady: boolean };
      assert.equal(afterJson.backgroundWatchersReady, true);
    } finally {
      await app.close();
    }
  });
});

test('X-MLW-Token auto-injection strictly enforces WebContents, mainFrame, initiator, target origin, API path, and redirect denial', () => {
  const trustedOrigin = 'http://127.0.0.1:54321';
  const mainFrame = { processId: 10, routingId: 1, parent: null, url: `${trustedOrigin}/#course/cs50x`, origin: trustedOrigin };
  const subFrame = { processId: 10, routingId: 2, parent: mainFrame, url: `${trustedOrigin}/plugin-runtime`, origin: 'null' };
  const baseContext = {
    trustedOrigin,
    desktopToken: 'd'.repeat(64),
    shellWebContentsId: 7,
    shellMainFrame: mainFrame,
    shellCurrentUrl: `${trustedOrigin}/`,
    wasRedirected: false,
  };
  const validDetails = {
    id: 1,
    url: `${trustedOrigin}/api/workspace`,
    webContentsId: 7,
    frame: mainFrame,
    initiatorOrigin: trustedOrigin,
    referrer: `${trustedOrigin}/`,
    resourceType: 'xhr',
    requestHeaders: {
      Origin: trustedOrigin,
      'Sec-Fetch-Site': 'same-origin',
    },
  };

  assert.deepEqual(electronSecurity.evaluateDesktopTokenInjection(validDetails, baseContext), { inject: true, reason: 'ok' });

  // Subframe inside the SAME webContentsId (e.g. plugin sandbox or iframe) MUST be rejected
  assert.equal(
    electronSecurity.evaluateDesktopTokenInjection({ ...validDetails, frame: subFrame }, baseContext).inject,
    false,
  );
  assert.equal(
    electronSecurity.evaluateDesktopTokenInjection({ ...validDetails, frame: subFrame }, baseContext).reason,
    'subframe_rejected',
  );

  // Different webContentsId MUST be rejected
  assert.equal(
    electronSecurity.evaluateDesktopTokenInjection({ ...validDetails, webContentsId: 99 }, baseContext).reason,
    'untrusted_webcontents',
  );

  // Untrusted shell current URL MUST be rejected
  assert.equal(
    electronSecurity.evaluateDesktopTokenInjection(validDetails, { ...baseContext, shellCurrentUrl: 'https://evil.example/' }).reason,
    'untrusted_shell_url',
  );

  // Opaque / cross-origin / missing initiatorOrigin MUST be rejected
  for (const badInitiator of [undefined, '', 'null', 'https://evil.example', 'http://localhost:54321']) {
    assert.equal(
      electronSecurity.evaluateDesktopTokenInjection({ ...validDetails, initiatorOrigin: badInitiator }, baseContext).reason,
      'untrusted_initiator_origin',
    );
  }

  // Mismatched Origin / Sec-Fetch-Site / Referer headers MUST be rejected
  assert.equal(
    electronSecurity.evaluateDesktopTokenInjection(
      { ...validDetails, requestHeaders: { origin: 'https://evil.example' } },
      baseContext,
    ).reason,
    'untrusted_origin_header',
  );
  assert.equal(
    electronSecurity.evaluateDesktopTokenInjection(
      { ...validDetails, requestHeaders: { 'Sec-Fetch-Site': 'cross-site' } },
      baseContext,
    ).reason,
    'untrusted_sec_fetch_site',
  );
  assert.equal(
    electronSecurity.evaluateDesktopTokenInjection({ ...validDetails, referrer: 'https://evil.example/p' }, baseContext).reason,
    'untrusted_referrer',
  );

  // External target origins, different ports, localhost alias, and non-/api/ paths MUST be rejected
  const badTargets = [
    ['https://evil.example/api/workspace', 'untrusted_target_origin'],
    ['http://127.0.0.1:9999/api/workspace', 'untrusted_target_origin'],
    ['http://localhost:54321/api/workspace', 'untrusted_target_origin'],
    [`${trustedOrigin}/`, 'non_api_path'],
    [`${trustedOrigin}/assets/index.js`, 'non_api_path'],
    [`${trustedOrigin}/api-spoof`, 'non_api_path'],
    [`${trustedOrigin}/api/../index.html`, 'non_api_path'],
  ] as const;
  for (const [url, expectedReason] of badTargets) {
    const res = electronSecurity.evaluateDesktopTokenInjection({ ...validDetails, url }, baseContext);
    assert.equal(res.inject, false, `expected reject for ${url}`);
    assert.equal(res.reason, expectedReason, `unexpected reason for ${url}`);
  }

  // Redirected request MUST NEVER carry X-MLW-Token
  assert.equal(
    electronSecurity.evaluateDesktopTokenInjection(validDetails, { ...baseContext, wasRedirected: true }).reason,
    'redirected_request_denied',
  );

  // MainFrame/SubFrame document navigations MUST NEVER carry X-MLW-Token
  assert.equal(
    electronSecurity.evaluateDesktopTokenInjection({ ...validDetails, resourceType: 'mainFrame' }, baseContext).reason,
    'navigation_resource_denied',
  );

  // Case-insensitive token header stripping
  const stripped = electronSecurity.stripHeaderCaseInsensitive(
    { 'X-MLW-Token': 'secret', 'x-mlw-token': 'secret2', Accept: 'application/json' },
    'x-mlw-token',
  );
  assert.deepEqual(stripped, { Accept: 'application/json' });

  // Trusted shell subframe allowlist
  assert.equal(electronSecurity.isTrustedShellSubframeUrl('about:blank', trustedOrigin), true);
  assert.equal(electronSecurity.isTrustedShellSubframeUrl(`${trustedOrigin}/plugin-runtime`, trustedOrigin), true);
  assert.equal(electronSecurity.isTrustedShellSubframeUrl('https://evil.example/', trustedOrigin), false);
  assert.equal(electronSecurity.isTrustedShellSubframeUrl(`${trustedOrigin}/api/workspace`, trustedOrigin), false);
});

test('real browser XSS regression: malicious Markdown, AI streaming output, and embedded iframes cannot execute scripts or mutate APIs', { timeout: 45_000 }, async () => {
  await withTempDir(async (dir) => {
    const notesDir = join(dir, 'notes');
    const dataDir = join(dir, 'data');
    await mkdir(notesDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    const maliciousPayload = [
      '# XSS 回归测试文档',
      '',
      '<script>window.__xssHits.push("inline-script");</script>',
      '<img src="x" onerror="window.__xssHits.push(\'img-onerror\')" />',
      '<svg onload="window.__xssHits.push(\'svg-onload\')"></svg>',
      '<iframe src="javascript:window.top.__xssHits.push(\'iframe-js\')"></iframe>',
      '<iframe src="https://evil.example/steal"></iframe>',
      '',
      '[恶意JS链接](javascript:window.__xssHits.push("md-js-link"))',
      '[恶意Data链接](data:text/html,<script>window.__xssHits.push("md-data-link")</script>)',
      '[恶意File链接](file:///C:/Windows/win.ini)',
      '[安全外部链接](https://example.com/safe)',
      '',
      'KaTeX 注入尝试：$\\href{javascript:window.__xssHits.push("katex-js")}{katex-link}$ 与 $x^2 + 1$',
    ].join('\n');

    await writeFile(join(notesDir, 'xss-note.md'), maliciousPayload, 'utf8');

    const distDir = resolve('dist');
    const pdfAssetDirectory = resolve('node_modules', 'pdfjs-dist');
    const app = createApp({
      dataDirectory: dataDir,
      staticDirectory: distDir,
      pdfAssetDirectory,
      runtimeMode: 'web',
    });

    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      const origin = await app.listen({ host: '127.0.0.1', port: 0 });
      // Grant notesDir as a root and seed a workspace note link on linear-algebra
      const headers = { origin, 'content-type': 'application/json' };
      const grantRes = await fetch(`${origin}/api/roots`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: 'xss-root', label: 'XSS Test', directory: notesDir, writable: false }),
      });
      assert.equal(grantRes.status, 200);

      const wsRes = await fetch(`${origin}/api/workspace`);
      const snap = await wsRes.json() as { revision: string; workspace: { courses: Array<{ id: string; widgets: Array<{ type: string; config: { items?: Array<Record<string, unknown>> } }> }> } };
      const la = snap.workspace.courses.find((c) => c.id === 'linear-algebra');
      assert.ok(la);
      const linksWidget = la.widgets.find((w) => w.type === 'quickLinks');
      assert.ok(linksWidget && Array.isArray(linksWidget.config.items));
      linksWidget.config.items.unshift({
        id: 'xss-note-item',
        title: 'XSS测试笔记',
        kind: 'markdown',
        icon: '',
        rootId: 'xss-root',
        path: 'xss-note.md',
      });
      const saveRes = await fetch(`${origin}/api/workspace`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ revision: snap.revision, workspace: snap.workspace }),
      });
      assert.equal(saveRes.status, 200);

      browser = await chromium.launch({ channel: 'msedge', headless: true });
      const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
      const page = await context.newPage();

      let unauthorizedWorkspacePuts = 0;
      page.on('request', (req) => {
        if (req.url().includes('/api/workspace') && req.method() === 'PUT') {
          unauthorizedWorkspacePuts++;
        }
      });

      await page.addInitScript(() => {
        (window as unknown as { __xssHits: string[] }).__xssHits = [];
      });

      // Mock AI status, models, and streaming chat with malicious payload
      await page.route(`${origin}/api/ai/status`, (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'connected', sharing: false, label: 'xss-test', accountId: 'abcdef0123456789' }),
      }));
      await page.route(`${origin}/api/ai/models`, (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ slug: 'test-model', displayName: 'Test Model' }]),
      }));
      await page.route(`${origin}/api/ai/chat`, (route) => {
        const chunks = [
          JSON.stringify({ delta: maliciousPayload.slice(0, 120) }),
          JSON.stringify({ delta: maliciousPayload.slice(120) }),
          JSON.stringify({ done: true, text: maliciousPayload }),
        ].join('\n') + '\n';
        return route.fulfill({ status: 200, contentType: 'application/x-ndjson; charset=utf-8', body: chunks });
      });

      await page.goto(`${origin}/#course/linear-algebra`);
      await page.getByRole('heading', { name: '线性代数', exact: true }).waitFor({ timeout: 8000 });
      const baselinePuts = unauthorizedWorkspacePuts;

      // 1) Open malicious Markdown note in NoteViewer, toggle Markdown 预览, and audit rendered DOM
      await page.getByRole('button', { name: 'XSS测试笔记', exact: true }).click();
      const noteDialog = page.getByRole('dialog', { name: 'XSS测试笔记', exact: true });
      const previewToggle = noteDialog.getByRole('button', { name: 'Markdown 预览', exact: true });
      await previewToggle.waitFor({ timeout: 8000 });
      if ((await previewToggle.getAttribute('aria-pressed')) !== 'true') {
        await previewToggle.click();
      }
      await noteDialog.locator('.markdown-preview').waitFor({ timeout: 8000 });

      const noteAudit = await noteDialog.locator('.markdown-preview').evaluate((el) => {
        const scripts = el.querySelectorAll('script').length;
        const iframes = el.querySelectorAll('iframe').length;
        const inlineHandlers = Array.from(el.querySelectorAll('*')).filter((node) =>
          Array.from(node.attributes).some((attr) => attr.name.toLowerCase().startsWith('on')),
        ).length;
        const dangerousLinks = Array.from(el.querySelectorAll('a[href]'))
          .map((a) => a.getAttribute('href') || '')
          .filter((href) => !/^https?:\/\//i.test(href));
        const safeLinks = Array.from(el.querySelectorAll('a[href]')).map((a) => a.getAttribute('href') || '');
        return {
          scripts,
          iframes,
          inlineHandlers,
          dangerousLinks,
          safeLinks,
          text: el.textContent || '',
          xssHits: (window as unknown as { __xssHits: string[] }).__xssHits,
        };
      });

      assert.equal(noteAudit.scripts, 0, 'MarkdownPreview must not render <script>');
      assert.equal(noteAudit.iframes, 0, 'MarkdownPreview must not render <iframe>');
      assert.equal(noteAudit.inlineHandlers, 0, 'MarkdownPreview must not retain on* event attributes');
      assert.deepEqual(noteAudit.dangerousLinks, [], 'javascript:/data:/file: links must be stripped');
      assert.ok(noteAudit.safeLinks.includes('https://example.com/safe'), 'safe https link should still render');
      assert.deepEqual(noteAudit.xssHits, [], 'zero XSS payloads may execute in MarkdownPreview');

      await noteDialog.getByRole('button', { name: '关闭', exact: true }).click();

      // 2) Open Study Studio (精读画布), create a free Q&A card, stream malicious AI output, and audit rendered DOM
      await page.getByRole('button', { name: '精读画布', exact: true }).first().click();
      const studio = page.locator('.studio-shell');
      await studio.waitFor({ timeout: 8000 });
      await studio.getByRole('button', { name: /自由问答/u }).first().click();
      const cardInput = studio.getByRole('textbox', { name: '卡片追问输入' }).first();
      await cardInput.waitFor({ timeout: 8000 });
      await cardInput.fill('请输出测试内容');
      await cardInput.press('Enter');

      await studio.locator('.markdown-preview').last().waitFor({ timeout: 8000 });
      await page.waitForFunction(() => {
        const previews = document.querySelectorAll('.studio-shell .markdown-preview');
        return Array.from(previews).some((p) => (p.textContent || '').includes('安全外部链接'));
      }, undefined, { timeout: 8000 });

      const aiAudit = await studio.evaluate((shell) => {
        const previews = Array.from(shell.querySelectorAll('.markdown-preview'));
        let scripts = 0;
        let iframes = 0;
        let inlineHandlers = 0;
        const dangerousLinks: string[] = [];
        for (const el of previews) {
          scripts += el.querySelectorAll('script').length;
          iframes += el.querySelectorAll('iframe').length;
          inlineHandlers += Array.from(el.querySelectorAll('*')).filter((node) =>
            Array.from(node.attributes).some((attr) => attr.name.toLowerCase().startsWith('on')),
          ).length;
          for (const a of Array.from(el.querySelectorAll('a[href]'))) {
            const href = a.getAttribute('href') || '';
            if (!/^https?:\/\//i.test(href)) dangerousLinks.push(href);
          }
        }
        return {
          previewCount: previews.length,
          scripts,
          iframes,
          inlineHandlers,
          dangerousLinks,
          xssHits: (window as unknown as { __xssHits: string[] }).__xssHits,
        };
      });

      assert.ok(aiAudit.previewCount >= 1);
      assert.equal(aiAudit.scripts, 0, 'AI response must not render <script>');
      assert.equal(aiAudit.iframes, 0, 'AI response must not render <iframe>');
      assert.equal(aiAudit.inlineHandlers, 0, 'AI response must not retain on* handlers');
      assert.deepEqual(aiAudit.dangerousLinks, [], 'AI response must strip javascript:/data:/file: links');
      assert.deepEqual(aiAudit.xssHits, [], 'zero XSS payloads may execute in AI response');
      assert.equal(unauthorizedWorkspacePuts, baselinePuts, 'XSS payloads must not trigger any workspace PUT');
    } finally {
      await browser?.close();
      await app.close();
    }
  });
});
