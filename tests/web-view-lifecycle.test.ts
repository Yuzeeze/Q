import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createApp } from '../server/app.ts';
import { transformKey } from '../server/windowsSecrets.ts';
import { defaultStudioState } from '../shared/studio.ts';
import { rectsOverlap } from '../src/features/studio/rectOverlap.ts';

const require = createRequire(import.meta.url);
const electronBinary = require('electron') as string;

function electronSpawnEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'mlw-web-view-lifecycle-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('geometric overlap helper only flags real physical intersections', () => {
  const webRect = { left: 260, top: 96, right: 780, bottom: 860, width: 520, height: 764 };

  // A popover outside the native viewport keeps the live view.
  const rightCanvasPopover = { left: 1020, top: 58, right: 1330, bottom: 380, width: 310, height: 322 };
  assert.equal(rectsOverlap(webRect, rightCanvasPopover), false);

  // A floating menu outside the native viewport does not trigger freezing.
  const rightAskMenu = { left: 820, top: 240, right: 1088, bottom: 480, width: 268, height: 240 };
  assert.equal(rectsOverlap(webRect, rightAskMenu), false);

  // A popover intersecting the maximized native viewport requires a frozen frame.
  const maximizedWebRect = { left: 260, top: 96, right: 1360, bottom: 860, width: 1100, height: 764 };
  assert.equal(rectsOverlap(maximizedWebRect, rightCanvasPopover), true);

  // A centered modal intersecting the native viewport also requires a frozen frame.
  const centeredModal = { left: 420, top: 140, right: 960, bottom: 620, width: 540, height: 480 };
  assert.equal(rectsOverlap(webRect, centeredModal), true);

  // Zero-area rect never triggers freeze
  assert.equal(rectsOverlap(webRect, { left: 400, top: 200, right: 400, bottom: 200, width: 0, height: 0 }), false);
  assert.equal(rectsOverlap(null, centeredModal), false);
});

test('studio encrypted storage refuses to overwrite future/incompatible schema and keeps .bak backup on valid writes', async () => {
  await withTempDir(async (dir) => {
    const token = 'web-view-test-token';
    const app = createApp({
      dataDirectory: dir,
      staticDirectory: resolve('dist'),
      desktopToken: token,
      hostForTests: '127.0.0.1:5173',
      deferBackgroundInit: true,
    });
    await app.ready();
    try {
      const studioDir = join(dir, 'ai', 'studio');
      await mkdir(studioDir, { recursive: true });
      const headers = {
        host: '127.0.0.1:5173',
        origin: 'http://127.0.0.1:5173',
        'x-mlw-token': token,
        'content-type': 'application/json',
      };

      // 1) Write a valid v1 studio state, then update it -> .protected.bak should capture previous ciphertext
      const v1Payload = {
        ...defaultStudioState('cs50x'),
        viewport: { x: 12, y: 24 },
      };
      const put1 = await app.inject({ method: 'POST', url: '/api/studio/save', headers, payload: { state: v1Payload } });
      assert.equal(put1.statusCode, 200);
      const firstFilePath = join(studioDir, 'cs50x.protected');
      const firstCipher = await readFile(firstFilePath, 'utf8');

      const put2 = await app.inject({
        method: 'POST',
        url: '/api/studio/save',
        headers,
        payload: { state: { ...v1Payload, viewport: { x: 88, y: 99 } } },
      });
      assert.equal(put2.statusCode, 200);
      const backupCipher = await readFile(firstFilePath + '.bak', 'utf8');
      assert.equal(backupCipher, firstCipher, '.protected.bak must preserve previous encrypted bytes');

      // Cached validation must never mask an external replacement on disk.
      const external = Buffer.from('invalid-replacement');
      await writeFile(firstFilePath, external);
      for (const [url, payload] of [
        ['/api/studio/load', {courseId: 'cs50x'}],
        ['/api/studio/save', {state: v1Payload}],
      ] as const) {
        const result = await app.inject({method:'POST', url, headers, payload});
        assert.equal(result.statusCode,409);
        assert.deepEqual(await readFile(firstFilePath),external);
      }

      // 2) Simulate a future version (v2 with web source surface) already on disk
      const futureFile = join(studioDir, 'future_course.protected');
      const futurePlain = JSON.stringify({
        ...defaultStudioState('future_course'),
        version: 2,
        cards: [
          {
            id: 'card-web-1',
            kind: 'qa',
            title: 'Web timestamp card',
            color: '#2563eb',
            source: { surface: 'web', title: 'CS50x Lecture', url: 'https://www.bilibili.com/video/BV1xx', timestampSec: 125 },
            messages: [],
            frame: { x: 20, y: 20, w: 420, h: 360, z: 2, open: true, collapsed: false },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      });
      const futureCipher = await transformKey(futurePlain, 'protect');
      await writeFile(futureFile, futureCipher, 'utf8');

      // Loading future schema must return 409 studio_incompatible (not silently return empty default state)
      const loadRes = await app.inject({ method: 'POST', url: '/api/studio/load', headers, payload: { courseId: 'future_course' } });
      assert.equal(loadRes.statusCode, 409);
      assert.equal(loadRes.json().code, 'studio_incompatible');

      // Attempting to save v1 state over future schema must ALSO be refused with 409 and leave disk bytes intact
      const overwriteRes = await app.inject({
        method: 'POST',
        url: '/api/studio/save',
        headers,
        payload: { state: defaultStudioState('future_course') },
      });
      assert.equal(overwriteRes.statusCode, 409);
      assert.equal(overwriteRes.json().code, 'studio_incompatible');

      const diskAfter = await readFile(futureFile, 'utf8');
      assert.equal(diskAfter, futureCipher, 'future studio encrypted file must remain byte-for-byte untouched');
    } finally {
      await app.close();
    }
  });
});

test('Electron studyWebManager enforces security boundaries, max-2 LRU eviction, pause-on-hide, freeze-frame, and releaseAll', { timeout: 90_000 }, async () => {
  await withTempDir(async (dir) => {
    // Serve deterministic pages with a controllable real video element.
    const fixtureServer = createServer((req, res) => {
      const pathName = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      const pageId = pathName.replace(/^\//, '') || 'video-1';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
      res.end(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Web fixture ${pageId}</title>
<style>body{margin:0;padding:18px;font-family:system-ui;background:#0f172a;color:#f8fafc}</style>
</head>
<body>
  <h1 id="page-id">${pageId}</h1>
  <video id="v" width="320" height="180" muted playsinline controls></video>
  <script>
    // Provide a deterministic controllable video mock on the real <video> element for playback time assertions
    const v = document.getElementById('v');
    let fakeTime = 0;
    let fakePaused = false;
    Object.defineProperty(v, 'duration', { get: () => 3600, configurable: true });
    Object.defineProperty(v, 'currentTime', {
      get: () => fakeTime,
      set: (val) => { fakeTime = Number(val) || 0; window.__seekCalls = (window.__seekCalls || 0) + 1; },
      configurable: true,
    });
    Object.defineProperty(v, 'paused', { get: () => fakePaused, configurable: true });
    v.pause = () => { fakePaused = true; window.__pauseCount = (window.__pauseCount || 0) + 1; };
    v.play = () => { fakePaused = false; return Promise.resolve(); };
    window.__setTime = (t) => { fakeTime = t; fakePaused = false; };
    window.__getStatus = () => ({ time: fakeTime, paused: fakePaused, pauseCount: window.__pauseCount || 0, seekCalls: window.__seekCalls || 0 });
  </script>
</body>
</html>`);
    });
    await new Promise<void>((resolveBind) => fixtureServer.listen(0, '127.0.0.1', resolveBind));
    const port = (fixtureServer.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const workerScript = join(dir, 'study-web-worker.cjs');
    const userDataDir = join(dir, 'electron-userdata');
    await writeFile(workerScript, `'use strict';
const { app, BaseWindow, session } = require('electron');
const path = require('node:path');
const { createStudyWebManager } = require(${JSON.stringify(resolve('electron/studyWebManager.cjs'))});

app.setPath('userData', ${JSON.stringify(userDataDir)});
app.on('window-all-closed', () => {});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const win = new BaseWindow({ width: 1200, height: 800, show: true });
  win.moveTop();
  const webSes = session.fromPartition('persist:test-study-web');

  // 1) Verify default production security predicate rejects loopback/private/file/javascript URLs
  const prodMgr = createStudyWebManager({
    getMainWindow: () => win,
    getShellView: () => null,
    getWebSession: () => webSes,
    onEvent: () => {},
  });
  const blockedUrls = [
    'http://127.0.0.1:5173/api/workspace',
    'http://localhost:5173/',
    'file:///C:/Windows/win.ini',
    'javascript:alert(1)',
  ];
  const blockedResults = [];
  for (const u of blockedUrls) {
    try {
      await prodMgr.attach({ key: 'bad', url: u, bounds: { x: 0, y: 0, width: 400, height: 300 } });
      blockedResults.push({ url: u, blocked: false });
    } catch {
      blockedResults.push({ url: u, blocked: true });
    }
  }
  await prodMgr.releaseAll({ clearCheckpoints: true });

  // 2) Verify full 2-instance LRU pool, pause-on-hide, race-free A->B switch, freezeFrame/unfreeze, releaseAll
  const baseUrl = ${JSON.stringify(baseUrl)};
  const mgr = createStudyWebManager({
    getMainWindow: () => win,
    getShellView: () => null,
    getWebSession: () => webSes,
    onEvent: () => {},
    isAllowedUrl: (u) => typeof u === 'string' && u.startsWith(baseUrl),
  });

  const bounds = { x: 240, y: 80, width: 640, height: 520 };
  const a1 = await mgr.attach({ key: 'course:webA', url: baseUrl + '/video-A', bounds });
  await wait(700);

  // Advance video A to 42.5s while playing
  const stateA = await mgr.getState('course:webA');
  const winViews = win.contentView.children;
  const viewA = winViews[winViews.length - 1];
  await viewA.webContents.executeJavaScript('window.__setTime(42.5)');

  // Hide A with pauseVideo: true -> must pause & capture timestampSec = 42.5 while keeping warm in pool
  const hiddenA = await mgr.hide({ key: 'course:webA', pauseVideo: true });
  const statusAfterHideA = await viewA.webContents.executeJavaScript('window.__getStatus()');

  // Re-attach A -> must reuse warm instance (reused === true) without reload
  const aReused = await mgr.attach({ key: 'course:webA', url: baseUrl + '/video-A', bounds });
  await wait(400);

  // Freeze returns a PNG data URL and hides the view; unfreeze restores it.
  const stale = await mgr.freezeFrame(true);
  await mgr.unfreeze();
  if (await mgr.frameReady(stale.frameId)) throw new Error('cancelled frame hid the page');
  const frozenRes = await mgr.freezeFrame(true);
  if (mgr.getDebugInfo().frozen) throw new Error('page hidden before shell paint');
  if (await mgr.frameReady(stale.frameId)) throw new Error('old frame replaced new capture');
  if (!await mgr.frameReady(frozenRes.frameId)) throw new Error('painted frame rejected');
  const debugWhileFrozen = mgr.getDebugInfo();
  await mgr.unfreeze();
  const debugAfterUnfreeze = mgr.getDebugInfo();

  // Direct Web A -> Web B concurrent unmount hide(A) + mount attach(B) race check
  const [raceHideA, b1] = await Promise.all([
    mgr.hide({ key: 'course:webA', pauseVideo: true }),
    mgr.attach({ key: 'course:webB', url: baseUrl + '/video-B', bounds }),
  ]);
  await wait(600);
  const debugAfterAB = mgr.getDebugInfo();

  // Attach Web C -> triggers LRU eviction of Web A (keeping instanceCount === 2, keys = [webB, webC])
  const c1 = await mgr.attach({ key: 'course:webC', url: baseUrl + '/video-C', bounds });
  await wait(600);
  const debugAfterC = mgr.getDebugInfo();

  // Evicted Web A still retains its lightweight checkpoint (url + timestampSec = 42.5)
  const evictedStateA = await mgr.getState('course:webA');

  // Re-attaching Web A reloads it (reused === false) and seeks back to 42.5s via pendingSeekSec!
  const aReloaded = await mgr.attach({ key: 'course:webA', url: baseUrl + '/video-A', bounds });
  let viewAReloaded = null;
  for (let i = 0; i < 120; i++) {
    viewAReloaded = win.contentView.children.find((v) => v.webContents && !v.webContents.isDestroyed() && v.webContents.getURL().includes('/video-A'));
    if (viewAReloaded) {
      const st = await viewAReloaded.webContents.executeJavaScript('window.__getStatus ? window.__getStatus() : null').catch(() => null);
      if (st && st.seekCalls >= 1) break;
    }
    await wait(100);
  }
  const reloadedStatusA = viewAReloaded
    ? await viewAReloaded.webContents.executeJavaScript('window.__getStatus()')
    : { error: 'not-found', urls: win.contentView.children.map((v) => v.webContents?.getURL?.()) };
  const debugAfterReloadA = mgr.getDebugInfo();

  // Exit cleanup: releaseAll destroys all WebContentsViews
  const released = await mgr.releaseAll({ clearCheckpoints: true });
  const debugAfterRelease = mgr.getDebugInfo();

  process.stdout.write('RESULT:' + JSON.stringify({
    blockedResults,
    a1Reused: a1.reused,
    stateAMounted: stateA.mounted,
    hiddenATime: hiddenA?.timestampSec,
    statusAfterHideA,
    aReusedFlag: aReused.reused,
    frozenHasPng: typeof frozenRes.dataUrl === 'string' && frozenRes.dataUrl.startsWith('data:image/png;base64,') && frozenRes.dataUrl.length > 200,
    debugWhileFrozen,
    debugAfterUnfreeze,
    raceHideAKey: raceHideA?.key,
    b1Key: b1.key,
    debugAfterAB,
    c1Key: c1.key,
    debugAfterC,
    evictedStateA,
    aReloadedFlag: aReloaded.reused,
    reloadedStatusA,
    debugAfterReloadA,
    released,
    debugAfterRelease,
  }) + '\\n');

  win.destroy();
  app.exit(0);
}).catch((err) => {
  process.stderr.write(String(err?.stack || err) + '\\n');
  app.exit(1);
});
`, 'utf8');

    try {
      const result = await new Promise<Record<string, unknown>>((resolveRun, rejectRun) => {
        const child = spawn(electronBinary, [workerScript], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: electronSpawnEnv(),
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += String(chunk); });
        child.stderr.on('data', (chunk) => { stderr += String(chunk); });
        child.on('error', rejectRun);
        child.on('exit', (code) => {
          const line = stdout.split(/\r?\n/).find((l) => l.startsWith('RESULT:'));
          if (code === 0 && line) {
            resolveRun(JSON.parse(line.slice('RESULT:'.length)));
          } else {
            rejectRun(new Error(`Electron worker failed (code=${code}): ${stderr || stdout}`));
          }
        });
      });

      const blockedResults = result.blockedResults as Array<{ url: string; blocked: boolean }>;
      assert.equal(blockedResults.every((r) => r.blocked), true, 'all loopback/file/js URLs must be blocked');
      assert.equal(result.a1Reused, false);
      assert.equal(result.hiddenATime, 42.5);
      const statusAfterHideA = result.statusAfterHideA as { paused: boolean; pauseCount: number };
      assert.equal(statusAfterHideA.paused, true, 'hide() must pause playing video');
      assert.ok(statusAfterHideA.pauseCount >= 1);
      assert.equal(result.aReusedFlag, true, 're-attaching warm pool entry must reuse without reload');
      assert.equal(result.frozenHasPng, true, 'freezeFrame must produce a non-empty PNG data URL');
      assert.equal((result.debugWhileFrozen as { frozen: boolean }).frozen, true);
      assert.equal((result.debugAfterUnfreeze as { frozen: boolean; visible: boolean }).frozen, false);
      assert.equal((result.debugAfterUnfreeze as { visible: boolean }).visible, true);

      // Direct A->B switch race verification
      const debugAfterAB = result.debugAfterAB as { activeKey: string; visible: boolean; instanceCount: number };
      assert.equal(debugAfterAB.activeKey, 'course:webB');
      assert.equal(debugAfterAB.visible, true, 'concurrent hide(A)+attach(B) must leave B visible');
      assert.equal(debugAfterAB.instanceCount, 2);

      // Max 2 LRU eviction verification
      const debugAfterC = result.debugAfterC as { activeKey: string; instanceCount: number; keys: string[] };
      assert.equal(debugAfterC.activeKey, 'course:webC');
      assert.equal(debugAfterC.instanceCount, 2, 'pool must never exceed MAX_WEB_INSTANCES = 2');
      assert.deepEqual(debugAfterC.keys, ['course:webB', 'course:webC']);

      // Checkpoint retained & restored on re-attach of evicted Web A
      const evictedStateA = result.evictedStateA as { mounted: boolean; timestampSec: number; url: string };
      assert.equal(evictedStateA.mounted, false);
      assert.equal(evictedStateA.timestampSec, 42.5);
      assert.match(evictedStateA.url, /\/video-A$/);
      assert.equal(result.aReloadedFlag, false);
      const reloadedStatusA = result.reloadedStatusA as { time: number; seekCalls: number };
      assert.equal(reloadedStatusA.time, 42.5, 're-attaching evicted web view must seek back to saved checkpoint');
      assert.ok(reloadedStatusA.seekCalls >= 1);
      assert.equal((result.debugAfterReloadA as { instanceCount: number }).instanceCount, 2);

      // Exit releaseAll cleanup
      assert.equal((result.released as { releasedCount: number; instanceCount: number }).releasedCount, 2);
      assert.equal((result.debugAfterRelease as { instanceCount: number; activeKey: string | null }).instanceCount, 0);
      assert.equal((result.debugAfterRelease as { activeKey: string | null }).activeKey, null);
    } finally {
      fixtureServer.closeAllConnections?.();
      await new Promise<void>((r) => fixtureServer.close(() => r()));
    }
  });
});

test('StudyStudio preserves Markdown unsaved draft/scroll, PDF page/zoom, canvas cards, and enforces exit/course-switch guards', { timeout: 90_000 }, async () => {
  await withTempDir(async (dir) => {
    const app = createApp({ dataDirectory: dir, staticDirectory: resolve('dist'), deferBackgroundInit: true });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      // Trigger demo bootstrap and resolve exact demo root directory
      await fetch(`${address}/api/workspace`);
      const rootsRes = await fetch(`${address}/api/roots`);
      const rootsJson = (await rootsRes.json()) as Array<{ id: string; directory: string }>;
      const demoRoot = rootsJson.find((r) => r.id === 'demo');
      assert.ok(demoRoot, 'expected demo root');
      const demoNotePath = join(demoRoot.directory, '线性代数.md');
      const filler = Array.from({ length: 45 }, (_, i) => `## 第 ${i + 1} 节 线性变换与特征值\n\n这是用于验证精读画布切文档时滚动位置保留的测试段落 ${i + 1}。\n`).join('\n');
      await writeFile(demoNotePath, `# 线性代数精读笔记\n\n${filler}`, 'utf8');

      browser = await chromium.launch({ channel: 'msedge', headless: true });
      const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      const page = await context.newPage();

      await page.goto(address);
      await page.getByRole('heading', { name: '习惯打卡' }).waitFor({ timeout: 10_000 });

      // Navigate into 线性代数 course and open StudyStudio
      await page.getByRole('navigation', { name: '课程列表' }).getByRole('link', { name: '线性代数', exact: true }).click();
      await page.getByRole('heading', { name: '线性代数', exact: true }).waitFor({ timeout: 8000 });
      await page.getByRole('button', { name: '精读画布', exact: true }).first().click();
      await page.locator('.studio-shell').waitFor({ timeout: 8000 });

      const sidebar = page.locator('.studio-sidebar');
      const divider = sidebar.getByRole('separator');
      const width = Number(await divider.getAttribute('aria-valuenow'));
      const step = width <= 404 ? 16 : -16;
      await divider.press(step > 0 ? 'ArrowRight' : 'ArrowLeft');
      assert.equal(Number(await divider.getAttribute('aria-valuenow')), width + step);
      await divider.press(step > 0 ? 'ArrowLeft' : 'ArrowRight');
      await sidebar.getByRole('tab', { name: /卡片/ }).click();
      const search = sidebar.getByPlaceholder('搜索问答与便签…');
      await search.fill('临时筛选');
      const toggle = page.getByTitle(/切换资料与卡片目录/);
      await toggle.click();
      await sidebar.waitFor({ state: 'detached' });
      await toggle.click();
      assert.equal(await search.inputValue(), '临时筛选');
      await search.clear();
      await sidebar.getByRole('tab', { name: '资料' }).click();
      await page.locator('.studio-topbar').getByRole('button', { name: '模板', exact: true }).click();
      const templates = page.getByRole('region', { name: '划词提问模板设置' });
      await templates.waitFor();
      await page.locator('.studio-model-pill').click();
      await templates.waitFor({ state: 'detached' });
      await page.getByRole('region', { name: 'AI 模型与账号连接' }).getByRole('button', { name: '关闭' }).click();

      // Create a QA card on the right-hand canvas so we can prove it persists across doc switches
      const canvasBox = await page.locator('.studio-canvas').boundingBox();
      assert.ok(canvasBox);
      const scene = page.locator('.studio-canvas-scene');
      const beforePan = await scene.getAttribute('style');
      await page.mouse.move(canvasBox.x + 30, canvasBox.y + 40);
      await page.mouse.down();
      await page.mouse.move(canvasBox.x + 60, canvasBox.y + 64, { steps: 3 });
      await page.mouse.up();
      assert.notEqual(await scene.getAttribute('style'), beforePan);
      await page.getByRole('button', { name: '自由问答' }).click();
      await page.locator('.studio-window').first().waitFor({ timeout: 5000 });
      const initialCardCount = await page.locator('.studio-window').count();
      assert.equal(initialCardCount, 1);

      // 1) Open 线性代数.md -> scroll down -> edit unsaved draft in CodeMirror -> return to reading view
      await page.locator('.studio-sidebar').getByRole('button', { name: /示例笔记/ }).click();
      const readerScroll = page.locator('.studio-reader-scroll');
      await readerScroll.waitFor({ timeout: 8000 });
      await readerScroll.evaluate((el) => {
        el.scrollTop = 420;
        el.dispatchEvent(new Event('scroll'));
      });
      await page.getByRole('button', { name: '编辑原文' }).click();
      await page.locator('.cm-content').waitFor({ timeout: 5000 });
      await page.locator('.cm-content').click();
      await page.keyboard.type('WEB_VIEW_UNSAVED_DRAFT_MARKER ');
      await page.getByRole('button', { name: '阅读视图' }).click();
      await readerScroll.waitFor({ timeout: 5000 });
      await readerScroll.evaluate((el) => {
        el.scrollTop = 420;
        el.dispatchEvent(new Event('scroll'));
      });

      // Sidebar should immediately display · 未保存 marker on the dirty note
      await page.locator('.studio-sidebar').getByText('· 未保存').first().waitFor({ timeout: 5000 });

      // 2) Switch to PDF -> advance to page 2 -> zoom in (110% -> 125%)
      await page.locator('.studio-sidebar').getByRole('button', { name: /示例教材/ }).click();
      await page.locator('.studio-pdf-pages').getByText('1 / 2').waitFor({ timeout: 10_000 });
      const pdfStage = page.locator('.pdf-page-stage');
      await pdfStage.locator('canvas').waitFor();
      const pdfBox = await pdfStage.boundingBox();
      assert.ok(pdfBox);
      await page.getByRole('button', { name: '框选提问', exact: true }).click();
      await page.locator('.pdf-crop-overlay').waitFor();
      assert.deepEqual(await pdfStage.boundingBox(), pdfBox);
      await page.keyboard.press('Escape');
      await page.locator('.pdf-crop-overlay').waitFor({ state: 'detached' });
      assert.deepEqual(await pdfStage.boundingBox(), pdfBox);
      await page.getByRole('button', { name: '下一页' }).click();
      await page.locator('.studio-pdf-pages').getByText('2 / 2').waitFor({ timeout: 8000 });
      await page.getByRole('button', { name: '放大', exact: true }).click();
      await page.locator('.studio-pdf-pages').getByText('125%').waitFor({ timeout: 5000 });

      // Right-hand canvas card must remain completely untouched
      assert.equal(await page.locator('.studio-window').count(), 1);

      // 3) Switch back to Markdown -> unsaved draft & scrollTop must BOTH be preserved!
      await page.locator('.studio-sidebar').getByRole('button', { name: /示例笔记/ }).click();
      await readerScroll.waitFor({ timeout: 8000 });
      await page.getByText('WEB_VIEW_UNSAVED_DRAFT_MARKER').waitFor({ timeout: 5000 });
      await page.waitForFunction(() => {
        const el = document.querySelector('.studio-reader-scroll');
        return Boolean(el && el.scrollTop >= 350);
      }, { timeout: 5000 });

      // 4) Switch back to PDF -> page 2 & 125% zoom must BOTH be preserved!
      await page.locator('.studio-sidebar').getByRole('button', { name: /示例教材/ }).click();
      await page.locator('.studio-pdf-pages').getByText('2 / 2').waitFor({ timeout: 8000 });
      await page.locator('.studio-pdf-pages').getByText('125%').waitFor({ timeout: 5000 });
      assert.equal(await page.locator('.studio-window').count(), 1);

      // 5) Unsaved draft exit guard: dismiss confirm -> stays in StudyStudio; accept confirm -> exits cleanly
      let dialogMessages: string[] = [];
      page.once('dialog', async (dialog) => {
        dialogMessages.push(dialog.message());
        await dialog.dismiss();
      });
      await page.getByRole('button', { name: '返回课程' }).click();
      assert.equal(dialogMessages.length, 1);
      assert.match(dialogMessages[0], /未保存/);
      assert.equal(await page.locator('.studio-shell').count(), 1, 'dismissing confirm must keep StudyStudio open');

      // 6) Course switch via Ctrl+K QuickJump while dirty draft exists: dismiss -> stays
      await page.keyboard.press('Control+k');
      const jumpDialog = page.getByRole('dialog', { name: /快速跳转/ });
      await jumpDialog.waitFor({ timeout: 5000 });
      page.once('dialog', async (dialog) => {
        dialogMessages.push(dialog.message());
        await dialog.dismiss();
      });
      await jumpDialog.getByRole('option', { name: /CS50x/ }).first().click();
      assert.equal(dialogMessages.length, 2);
      assert.match(dialogMessages[1], /切换课程/);
      // Still on 线性代数 with the 1 card intact
      assert.equal(await page.locator('.studio-window').count(), 1);
      await page.locator('.studio-heading').getByText(/线性代数/).waitFor({ timeout: 3000 });

      // 7) Accept course switch via Ctrl+K -> courseKey changes cleanly, activeDoc resets, zero card leak
      await page.keyboard.press('Control+k');
      await jumpDialog.waitFor({ timeout: 5000 });
      page.once('dialog', async (dialog) => {
        dialogMessages.push(dialog.message());
        await dialog.accept();
      });
      await jumpDialog.getByRole('option', { name: /CS50x/ }).first().click();
      assert.equal(dialogMessages.length, 3);
      await page.locator('.studio-heading').getByText(/CS50x/).waitFor({ timeout: 5000 });
      await page.waitForFunction(() => document.querySelectorAll('.studio-window').length === 0, { timeout: 5000 });
      // Active doc reset so reader pane shows empty prompt instead of leaking 线性代数's PDF
      await page.locator('.studio-reader-title').getByText('选择资料开始精读').waitFor({ timeout: 5000 });

      // Exit StudyStudio cleanly (no dirty notes on CS50x, so exits immediately without confirm)
      await page.getByRole('button', { name: '返回课程' }).click();
      await page.locator('.studio-shell').waitFor({ state: 'detached', timeout: 5000 });
    } finally {
      if (browser) await browser.close();
      await app.close();
    }
  });
});
