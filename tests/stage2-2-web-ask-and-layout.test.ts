import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createApp } from '../server/app.ts';
import {
  buildFollowUpWithStagedContext,
  buildTemplatePrompt,
  DEFAULT_STUDIO_TEMPLATES,
  defaultStudioState,
  extractEpisodeFromUrl,
  formatMediaTimestamp,
  sanitizeWebUrlForStorage,
  studioStateSchema,
  type StudioSource,
} from '../shared/studio.ts';
import {
  classifyReadingScene,
  getDefaultSceneLayout,
  loadStudioLayoutPrefs,
  resolveSceneLayout,
  saveStudioLayoutPrefs,
  type StudioLayoutPrefsMap,
} from '../src/features/studio/layoutPrefs.ts';

const require = createRequire(import.meta.url);
const electronBinary = require('electron') as string;

function electronSpawnEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'mlw-stage2-2-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('scene layout preferences optimize video first-open width/sidebar and never overwrite manual user adjustments', () => {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
  };

  assert.equal(classifyReadingScene({ kind: 'pdf' }), 'doc');
  assert.equal(classifyReadingScene({ kind: 'markdown' }), 'doc');
  assert.equal(classifyReadingScene({ kind: 'web', url: 'https://cs50.harvard.edu/x/', title: 'CS50x 主页' }), 'web');
  assert.equal(classifyReadingScene({ kind: 'web', url: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2', title: 'CS50x 课程' }), 'video');
  assert.equal(classifyReadingScene({ kind: 'web', url: 'https://www.youtube.com/watch?v=abc123', title: 'Lecture 4' }), 'video');

  // First open on 1380px viewport: video collapses directory and gets generous width for coding courses
  const videoDef = getDefaultSceneLayout('video', 1380);
  const docDef = getDefaultSceneLayout('doc', 1380);
  const webDef = getDefaultSceneLayout('web', 1380);
  assert.equal(videoDef.dirOpen, false, 'video scene should collapse directory by default');
  assert.ok(videoDef.readerWidth >= 760, `video default width should be generous, got ${videoDef.readerWidth}`);
  assert.equal(docDef.dirOpen, true, 'doc scene should keep directory open by default');
  assert.ok(videoDef.readerWidth > docDef.readerWidth, 'video default width should exceed doc default width');
  assert.ok(webDef.readerWidth > docDef.readerWidth, 'web default width should exceed doc default width');

  // User manually opens directory & resizes reader on video scene -> must persist and NEVER be forced back
  const saved: StudioLayoutPrefsMap = {
    video: { dirOpen: true, dirWidth: 220, readerWidth: 670, userCustomized: true },
    doc: { dirOpen: true, dirWidth: 260, readerWidth: 500, userCustomized: true },
  };
  saveStudioLayoutPrefs(saved, mockStorage);
  const reloaded = loadStudioLayoutPrefs(mockStorage);

  const resolvedVideo = resolveSceneLayout('video', reloaded, 1380);
  assert.equal(resolvedVideo.dirOpen, true, 'user manual dirOpen=true on video must not be overridden');
  assert.equal(resolvedVideo.readerWidth, 670, 'user manual readerWidth on video must not be overridden');

  const resolvedDoc = resolveSceneLayout('doc', reloaded, 1380);
  assert.equal(resolvedDoc.readerWidth, 500);
  assert.equal(resolvedDoc.dirWidth, 260);

  // Narrow viewport clamping still protects the thinking canvas
  const narrowVideo = resolveSceneLayout('video', reloaded, 960);
  assert.ok(narrowVideo.readerWidth <= 960 - 220 - 240, 'narrow viewport must preserve canvas space');
});

test('URL sanitization, episode extraction, schema compatibility, and AI prompt privacy boundaries', () => {
  const dirtyBiliUrl = 'https://user:pass@www.bilibili.com/video/BV1cs50x/?p=3&SESSDATA=secret123&bili_jct=csrf999&vd_source=abc&spm_id_from=333.788&token=xyz&t=125';
  const cleanBiliUrl = sanitizeWebUrlForStorage(dirtyBiliUrl);
  assert.equal(cleanBiliUrl, 'https://www.bilibili.com/video/BV1cs50x/?p=3&t=125');
  assert.equal(extractEpisodeFromUrl(cleanBiliUrl), 'P3');
  assert.equal(extractEpisodeFromUrl('https://www.youtube.com/watch?v=abc&list=PL99&index=7'), 'P7');
  assert.equal(formatMediaTimestamp(85), '01:25');
  assert.equal(formatMediaTimestamp(3665), '1:01:05');

  // Dangerous protocols rejected
  assert.equal(sanitizeWebUrlForStorage('file:///C:/Users/secret.txt'), undefined);
  assert.equal(sanitizeWebUrlForStorage('javascript:alert(1)'), undefined);

  // Privacy: buildTemplatePrompt for web source must NEVER include url, local path, or unselected contextSnippet
  const webSource: StudioSource = {
    surface: 'web',
    resourceId: 'res-cs50',
    url: 'https://www.bilibili.com/video/BV1cs50x/?p=3&token=SHOULD_NEVER_LEAK',
    title: 'CS50x Lecture 4',
    quote: 'int *p = &n;',
    contextSnippet: 'UNSELECTED_WHOLE_PAGE_TEXT_MUST_NOT_BE_SENT',
    isVideo: true,
    episode: 'P3',
    timestampSec: 125,
    textPrefix: 'before ',
    textSuffix: ' after',
  };
  const prompt = buildTemplatePrompt(DEFAULT_STUDIO_TEMPLATES[1], webSource);
  assert.match(prompt, /int \*p = &n;/);
  assert.doesNotMatch(prompt, /SHOULD_NEVER_LEAK/);
  assert.doesNotMatch(prompt, /bilibili\.com/);
  assert.doesNotMatch(prompt, /UNSELECTED_WHOLE_PAGE_TEXT/);

  // Follow-up staged context also omits paths/URLs
  const followUp = buildFollowUpWithStagedContext('这和指针有什么关系？', {
    quote: 'A pointer stores the memory address of another variable.',
    label: '教材示例.pdf 第 2 页',
  });
  assert.match(followUp, /A pointer stores the memory address/);
  assert.match(followUp, /这和指针有什么关系？/);

  // Backward-compatible v1 studioStateSchema accepts web/video cards while still rejecting version 2
  const validState = {
    ...defaultStudioState('cs50x'),
    cards: [
      {
        id: 'c1',
        kind: 'qa' as const,
        provider: 'chatgpt' as const,
        model: 'gpt-6-luna',
        templateId: 'tpl-concept',
        title: '概念 · int *p = &n;',
        color: '#0F766E',
        source: { ...webSource, url: cleanBiliUrl, contextSnippet: '' },
        messages: [{ role: 'user' as const, content: prompt }],
        frame: { x: 20, y: 20, w: 420, h: 360, z: 2, collapsed: false, open: true },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  };
  assert.equal(studioStateSchema.safeParse(validState).success, true);
  assert.equal(studioStateSchema.safeParse({ ...validState, version: 2 }).success, false);
});

test('Electron studyWebManager Stage 2.2: LRU episode/time/URL recovery, CDP boundaries, web selection, crop pause/restore, and source jump-back', { timeout: 120_000 }, async () => {
  await withTempDir(async (dir) => {
    const fixtureServer = createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const p = parsed.searchParams.get('p') || '1';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
      if (parsed.pathname.startsWith('/article')) {
        const filler = Array.from({ length: 30 }, (_, i) => `<p style="margin:28px 0">Background paragraph ${i + 1} for scroll testing.</p>`).join('');
        res.end(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>CS50x Web Notes</title>
<style>body{margin:0;padding:24px;font-family:system-ui;font-size:18px;line-height:1.8;background:#ffffff;color:#0f172a}</style>
</head><body>
  <h1>Memory and Pointers</h1>
  <p id="top-sel">Pointer arithmetic depends on the size of the pointed type.</p>
  ${filler}
  <h2>Heap Allocation</h2>
  <p id="deep-target">TARGET_UNIQUE_CONCEPT_SENTENCE: malloc allocates contiguous bytes on the heap and returns NULL on failure.</p>
</body></html>`);
        return;
      }

      res.end(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>CS50x Video P${p}</title>
<style>body{margin:0;padding:18px;font-family:system-ui;background:#0f172a;color:#f8fafc}</style>
</head><body>
  <h1 id="ep-heading">CS50x Lecture <span id="ep-badge">P${p}</span></h1>
  <div class="video-pod">
    <div class="video-pod__item ${p === '1' ? 'active' : ''}" data-episode="P1">P1 C Basics</div>
    <div class="video-pod__item ${p === '2' ? 'active' : ''}" data-episode="P2">P2 Memory & Pointers</div>
  </div>
  <p id="code-desc" style="margin:12px 0;font-size:18px">Selectable course note: malloc returns a pointer to heap memory.</p>
  <video id="v" width="480" height="270" muted playsinline controls></video>
  <script>
    const v = document.getElementById('v');
    let fakeTime = 0;
    let fakePaused = false;
    let fakeReadyState = 4;
    let fakeSrc = '/media/lecture-p1.mp4';
    Object.defineProperty(v, 'readyState', { get: () => fakeReadyState, configurable: true });
    Object.defineProperty(v, 'currentSrc', { get: () => fakeSrc, configurable: true });
    Object.defineProperty(v, 'duration', { get: () => 3600, configurable: true });
    Object.defineProperty(v, 'currentTime', {
      get: () => fakeTime,
      set: (val) => { fakeTime = Number(val) || 0; window.__seekCalls = (window.__seekCalls || 0) + 1; },
      configurable: true,
    });
    Object.defineProperty(v, 'paused', { get: () => fakePaused, configurable: true });
    v.pause = () => { fakePaused = true; window.__pauseCount = (window.__pauseCount || 0) + 1; };
    v.play = () => { fakePaused = false; window.__playCount = (window.__playCount || 0) + 1; return Promise.resolve(); };
    window.__setTime = (t, playing = true) => { fakeTime = t; fakePaused = !playing; };
    window.__switchEpisodeSpa = (nextP) => {
      history.pushState({}, '', location.pathname + '?p=' + nextP);
      fakeSrc = '/media/lecture-p' + nextP + '.mp4';
      document.title = 'CS50x Video P' + nextP;
      document.getElementById('ep-badge').textContent = 'P' + nextP;
      document.querySelectorAll('.video-pod__item').forEach((el) => {
        el.classList.toggle('active', el.getAttribute('data-episode') === 'P' + nextP);
      });
    };
    window.__getStatus = () => ({
      href: location.href,
      time: fakeTime,
      paused: fakePaused,
      pauseCount: window.__pauseCount || 0,
      playCount: window.__playCount || 0,
      seekCalls: window.__seekCalls || 0,
    });
  </script>
</body></html>`);
    });
    await new Promise<void>((resolveBind) => fixtureServer.listen(0, '127.0.0.1', resolveBind));
    const port = (fixtureServer.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const workerScript = join(dir, 'stage2-2-worker.cjs');
    const userDataDir = join(dir, 'electron-userdata');
    await writeFile(workerScript, `'use strict';
const { app, BaseWindow, session } = require('electron');
const { createStudyWebManager, CDP_SCREENSHOT_POLICY } = require(${JSON.stringify(resolve('electron/studyWebManager.cjs'))});

app.commandLine.appendSwitch('proxy-bypass-list', '127.0.0.1;localhost;[::1];<local>');
app.setPath('userData', ${JSON.stringify(userDataDir)});
app.on('window-all-closed', () => {});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const win = new BaseWindow({ width: 1280, height: 820, show: true });
  win.moveTop();
  const webSes = session.fromPartition('persist:test-stage22-web');
  const baseUrl = ${JSON.stringify(baseUrl)};
  const events = [];

  const mgr = createStudyWebManager({
    getMainWindow: () => win,
    getShellView: () => null,
    getWebSession: () => webSes,
    onEvent: (evt) => events.push(evt),
    isAllowedUrl: (u) => typeof u === 'string' && u.startsWith(baseUrl),
  });

  const bounds = { x: 20, y: 60, width: 780, height: 620 };
  const findViewByUrl = (needle) =>
    win.contentView.children.find((v) => v.webContents && !v.webContents.isDestroyed() && v.webContents.getURL().includes(needle));
  const waitForView = async (needle, timeoutMs = 10000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = findViewByUrl(needle);
      if (hit && !hit.webContents.isLoadingMainFrame()) return hit;
      await wait(80);
    }
    throw new Error('Timed out waiting for view ' + needle);
  };

  // 1) Open Web A (video ?p=1) -> SPA switch to ?p=2 -> advance to 96.4s (playing)
  await mgr.attach({ key: 'cs50x:videoA', url: baseUrl + '/video/BV1CS50?p=1', bounds });
  let viewA = await waitForView('/video/BV1CS50');
  await wait(250);
  await viewA.webContents.executeJavaScript('window.__switchEpisodeSpa(2); window.__setTime(96.4, true);');
  await wait(250);

  // 2) Web selection via the native mouseUp input event.
  // sendInputEvent does not synthesize Chromium's native drag-selection, so seed the DOM
  // selection (what a real drag produces) and then exercise the actual input-event hook.
  viewA.webContents.focus();
  await wait(120);
  const selRect = await viewA.webContents.executeJavaScript(\`(() => {
    const node = document.getElementById('code-desc').firstChild;
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, Math.min(32, node.nodeValue.length));
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const r = document.getElementById('code-desc').getBoundingClientRect();
    return { x: Math.round(r.left + 24), y: Math.round(r.top + r.height / 2) };
  })()\`);
  viewA.webContents.sendInputEvent({ type: 'mouseUp', x: selRect.x, y: selRect.y, button: 'left', clickCount: 1 });
  for (let i = 0; i < 30; i++) {
    if (events.some((e) => e.type === 'selection' && e.key === 'cs50x:videoA')) break;
    await wait(60);
  }
  const selectionEvent = events.find((e) => e.type === 'selection' && e.key === 'cs50x:videoA') || null;
  await mgr.clearSelection();

  // 3) Video crop pause & cancel-restore (playing -> pause -> cancel -> resume)
  const cropWhilePlaying = await mgr.beginCrop();
  const statusDuringCrop = await viewA.webContents.executeJavaScript('window.__getStatus()');
  const cancelCropRes = await mgr.endCrop({ resumeIfWasPlaying: true });
  const statusAfterCancelCrop = await viewA.webContents.executeJavaScript('window.__getStatus()');

  // 4) Video crop when ALREADY paused -> cancel must KEEP paused!
  await viewA.webContents.executeJavaScript('window.__setTime(96.4, false)');
  const cropWhilePaused = await mgr.beginCrop();
  const cancelPausedCropRes = await mgr.endCrop({ resumeIfWasPlaying: true });
  const statusAfterCancelPaused = await viewA.webContents.executeJavaScript('window.__getStatus()');

  // 5) Video crop COMMITTED (playing -> pause -> ask -> stays paused while reading answer)
  await viewA.webContents.executeJavaScript('window.__setTime(96.4, true)');
  await mgr.beginCrop();
  const commitCropRes = await mgr.endCrop({ resumeIfWasPlaying: false });
  const statusAfterCommitCrop = await viewA.webContents.executeJavaScript('window.__getStatus()');

  // 6) CDP fallback boundary verification:
  // 6a) Force capturePage failure -> CDP Page.captureScreenshot succeeds & unconditionally detaches debugger
  const origCapturePage = viewA.webContents.capturePage.bind(viewA.webContents);
  viewA.webContents.capturePage = () => Promise.reject(new Error('Simulated DWM unavailable'));
  const cdpFreeze = await mgr.freezeFrame();
  const debugAfterCdp = mgr.getDebugInfo();
  const debuggerAttachedAfterCdp = viewA.webContents.debugger.isAttached();
  await mgr.unfreeze();

  // 6b) Pre-attached external debugger -> manager must NOT hijack or detach it!
  viewA.webContents.debugger.attach('1.3');
  const cdpWhenExternalAttached = await mgr.freezeFrame();
  const externalStillAttached = viewA.webContents.debugger.isAttached();
  await mgr.unfreeze();
  viewA.webContents.debugger.detach();
  viewA.webContents.capturePage = origCapturePage;

  // 7) LRU eviction full recovery: open Web B (article) and Web C (video C) -> evicts Web A
  await mgr.attach({ key: 'cs50x:articleB', url: baseUrl + '/article', bounds });
  await waitForView('/article');
  await mgr.attach({ key: 'cs50x:videoC', url: baseUrl + '/video/BV1OTHER?p=1', bounds });
  await waitForView('/video/BV1OTHER');
  const evictedStateA = await mgr.getState('cs50x:videoA');

  // Re-open Web A -> must reload ACTUAL ?p=2 URL, episode P2, and seek back to 96.4s!
  const reloadedA = await mgr.attach({ key: 'cs50x:videoA', url: baseUrl + '/video/BV1CS50?p=1', bounds });
  let viewAReloaded = null;
  let reloadedStatusA = null;
  for (let i = 0; i < 80; i++) {
    viewAReloaded = findViewByUrl('/video/BV1CS50');
    if (viewAReloaded) {
      const st = await viewAReloaded.webContents.executeJavaScript('window.__getStatus ? window.__getStatus() : null').catch(() => null);
      if (st && st.seekCalls >= 1) {
        reloadedStatusA = st;
        break;
      }
    }
    await wait(100);
  }
  const stateAfterReloadA = await mgr.getState('cs50x:videoA');

  // 8) Source jump-back: switch video A to ?p=1 t=5s, then locate card pointing to ?p=2 t=96.4s!
  await viewAReloaded.webContents.loadURL(baseUrl + '/video/BV1CS50?p=1');
  await wait(600);
  await viewAReloaded.webContents.executeJavaScript('window.__setTime(5, false)');
  const locateCrossEp = await mgr.locate({
    key: 'cs50x:videoA',
    url: baseUrl + '/video/BV1CS50?p=2',
    timestampSec: 96.4,
    episode: 'P2',
  });
  let statusAfterLocateCrossEp = null;
  for (let i = 0; i < 80; i++) {
    const cur = findViewByUrl('/video/BV1CS50?p=2');
    if (cur) {
      const st = await cur.webContents.executeJavaScript('window.__getStatus ? window.__getStatus() : null').catch(() => null);
      if (st && st.seekCalls >= 1 && Math.abs(st.time - 96.4) <= 1.0) {
        statusAfterLocateCrossEp = st;
        break;
      }
    }
    await wait(100);
  }

  // Same-episode jump-back (instant in-page seek, no reload!)
  const locateSameEp = await mgr.locate({
    key: 'cs50x:videoA',
    url: baseUrl + '/video/BV1CS50?p=2',
    timestampSec: 42.0,
    episode: 'P2',
  });
  const statusAfterLocateSameEp = await findViewByUrl('/video/BV1CS50?p=2').webContents.executeJavaScript('window.__getStatus()');

  // 9) Web article text jump-back & non-destructive transient highlight overlay
  await mgr.attach({ key: 'cs50x:articleB', url: baseUrl + '/article', bounds });
  const articleView = await waitForView('/article');
  await wait(150);
  await articleView.webContents.executeJavaScript('window.scrollTo(0, 0)');
  const locateArticle = await mgr.locate({
    key: 'cs50x:articleB',
    url: baseUrl + '/article',
    quote: 'TARGET_UNIQUE_CONCEPT_SENTENCE: malloc allocates contiguous bytes',
  });
  const articleAfterLocate = await articleView.webContents.executeJavaScript('({ scrollY: window.scrollY, hasOverlay: Boolean(document.getElementById("__q_locate_overlay")) })');

  await mgr.releaseAll({ clearCheckpoints: true });
  const finalDebug = mgr.getDebugInfo();

  process.stdout.write('RESULT:' + JSON.stringify({
    policy: CDP_SCREENSHOT_POLICY,
    selectionEvent,
    cropWhilePlaying: {
      hasPng: typeof cropWhilePlaying.dataUrl === 'string' && cropWhilePlaying.dataUrl.startsWith('data:image/png;base64,'),
      hasVideo: cropWhilePlaying.hasVideo,
      wasPlaying: cropWhilePlaying.wasPlaying,
      episode: cropWhilePlaying.episode,
      episodeTitle: cropWhilePlaying.episodeTitle,
      timestampSec: cropWhilePlaying.state?.timestampSec,
      url: cropWhilePlaying.state?.url,
    },
    statusDuringCrop,
    cancelCropRes,
    statusAfterCancelCrop,
    cropWhilePaused: { wasPlaying: cropWhilePaused.wasPlaying },
    cancelPausedCropRes,
    statusAfterCancelPaused,
    commitCropRes,
    statusAfterCommitCrop,
    cdpFreezeHasPng: typeof cdpFreeze.dataUrl === 'string' && cdpFreeze.dataUrl.startsWith('data:image/png;base64,'),
    debugAfterCdp,
    debuggerAttachedAfterCdp,
    cdpWhenExternalAttachedNull: cdpWhenExternalAttached.dataUrl === null,
    externalStillAttached,
    evictedStateA,
    reloadedAReused: reloadedA.reused,
    reloadedStatusA,
    stateAfterReloadA,
    locateCrossEpReloaded: locateCrossEp.reloaded,
    statusAfterLocateCrossEp,
    locateSameEpReloaded: locateSameEp.reloaded,
    statusAfterLocateSameEp,
    locateArticle,
    articleAfterLocate,
    finalDebug,
  }) + '\\n');

  win.destroy();
  app.exit(0);
}).catch((err) => {
  process.stderr.write(String(err?.stack || err) + '\\n');
  app.exit(1);
});
`, 'utf8');

    try {
      const result = await new Promise<Record<string, any>>((resolveRun, rejectRun) => {
        const child = spawn(electronBinary, [workerScript], { stdio: ['ignore', 'pipe', 'pipe'], env: electronSpawnEnv() });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += String(chunk); });
        child.stderr.on('data', (chunk) => { stderr += String(chunk); });
        child.on('error', rejectRun);
        child.on('exit', (code) => {
          const line = stdout.split(/\r?\n/).find((l) => l.startsWith('RESULT:'));
          if (code === 0 && line) resolveRun(JSON.parse(line.slice('RESULT:'.length)));
          else rejectRun(new Error(`Electron worker failed (code=${code}): ${stderr || stdout}`));
        });
      });

      // 1) Web text selection via native input-event
      assert.ok(result.selectionEvent, 'selection event should fire on mouseUp selection');
      assert.match(result.selectionEvent.text, /Selectable|course|note|malloc/i);
      assert.ok(result.selectionEvent.rect.left >= 20, 'selection rect should be translated to shell window coordinates');
      assert.ok(result.selectionEvent.rect.top >= 60);

      // 2) Video crop pause & cancel-restore + metadata
      assert.equal(result.cropWhilePlaying.hasPng, true);
      assert.equal(result.cropWhilePlaying.hasVideo, true);
      assert.equal(result.cropWhilePlaying.wasPlaying, true);
      assert.equal(result.cropWhilePlaying.episode, 'P2');
      assert.match(result.cropWhilePlaying.episodeTitle || '', /P2 Memory/);
      assert.equal(result.cropWhilePlaying.timestampSec, 96.4);
      assert.match(result.cropWhilePlaying.url, /\?p=2$/);
      assert.equal(result.statusDuringCrop.paused, true, 'entering crop must pause playing video');
      assert.equal(result.cancelCropRes.resumed, true, 'cancelling crop must resume previously playing video');
      assert.equal(result.statusAfterCancelCrop.paused, false);

      // Already paused -> cancel must keep paused
      assert.equal(result.cropWhilePaused.wasPlaying, false);
      assert.equal(result.cancelPausedCropRes.resumed, false);
      assert.equal(result.statusAfterCancelPaused.paused, true);

      // Committed crop -> stays paused while reading AI response
      assert.equal(result.commitCropRes.resumed, false);
      assert.equal(result.statusAfterCommitCrop.paused, true);

      // 3) CDP fallback boundaries
      assert.equal(result.policy.memoryOnly, true);
      assert.equal(result.policy.captureBeyondViewport, false);
      assert.equal(result.policy.disallowWhenDebuggerPreAttached, true);
      assert.equal(result.cdpFreezeHasPng, true, 'CDP fallback should succeed when capturePage throws');
      assert.equal(result.debugAfterCdp.ownedDebuggerCount, 0, 'owned debugger count must return to 0 immediately');
      assert.ok(result.debugAfterCdp.cdpFallbackCount >= 1);
      assert.equal(result.debuggerAttachedAfterCdp, false, 'debugger must be detached unconditionally');
      assert.equal(result.cdpWhenExternalAttachedNull, true, 'must refuse CDP fallback when external debugger is attached');
      assert.equal(result.externalStillAttached, true, 'must never detach an externally attached debugger');

      // 4) LRU eviction full recovery: actual URL (?p=2), episode (P2), timestamp (96.4s)
      assert.equal(result.evictedStateA.mounted, false);
      assert.match(result.evictedStateA.url, /\?p=2$/);
      assert.equal(result.evictedStateA.episode, 'P2');
      assert.equal(result.evictedStateA.timestampSec, 96.4);
      assert.equal(result.reloadedAReused, false);
      assert.ok(result.reloadedStatusA, 'reloaded evicted video A must seek back');
      assert.match(result.reloadedStatusA.href, /\?p=2$/, 'reloaded Web A must restore actual episode URL ?p=2');
      assert.equal(result.reloadedStatusA.time, 96.4, 'reloaded Web A must restore playback time 96.4s');
      assert.equal(result.stateAfterReloadA.episode, 'P2');

      // 5) Card jump-back: cross-episode & same-episode video + web article text highlight
      assert.equal(result.locateCrossEpReloaded, true);
      assert.ok(result.statusAfterLocateCrossEp);
      assert.match(result.statusAfterLocateCrossEp.href, /\?p=2$/);
      assert.equal(result.statusAfterLocateCrossEp.time, 96.4);

      assert.equal(result.locateSameEpReloaded, false, 'same-episode jump must seek in-page without reload');
      assert.equal(result.statusAfterLocateSameEp.time, 42.0);

      assert.equal(result.locateArticle.located, true);
      assert.ok(result.articleAfterLocate.scrollY > 300, 'article jump-back must scroll to matched text');
      assert.equal(result.articleAfterLocate.hasOverlay, true, 'article jump-back must render transient highlight overlay');

      assert.equal(result.finalDebug.instanceCount, 0);
      assert.equal(result.finalDebug.ownedDebuggerCount, 0);
    } finally {
      fixtureServer.closeAllConnections?.();
      await new Promise<void>((r) => fixtureServer.close(() => r()));
    }
  });
});

test('StudyStudio E2E: minimal append-to-existing-card flow, privacy-clean AI payload, and scene layout persistence', { timeout: 90_000 }, async () => {
  await withTempDir(async (dir) => {
    const app = createApp({ dataDirectory: dir, staticDirectory: resolve('dist'), deferBackgroundInit: true });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      await fetch(`${address}/api/workspace`);
      browser = await chromium.launch({ channel: 'msedge', headless: true });
      const context = await browser.newContext({ viewport: { width: 1380, height: 880 } });
      const page = await context.newPage();

      // Mock AI status, models, and chat streaming so we can inspect exact outbound AI payloads without network calls
      const capturedAiRequests: Array<Record<string, any>> = [];
      await page.route('**/api/ai/status', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'connected', sharing: true, label: 'test-user' }),
        });
      });
      await page.route('**/api/ai/models', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([{ slug: 'gpt-6-luna', displayName: 'GPT-6 Luna (Mock)' }]),
        });
      });
      await page.route('**/api/ai/chat', async (route) => {
        const body = route.request().postDataJSON();
        capturedAiRequests.push(body);
        const ndjson = [
          JSON.stringify({ delta: '根据你提供的片段，' }),
          JSON.stringify({ done: true, text: '根据你提供的片段，矩阵的秩等于列空间的维数。' }),
        ].join('\n') + '\n';
        await route.fulfill({ status: 200, contentType: 'application/x-ndjson', body: ndjson });
      });

      await page.goto(address);
      await page.getByRole('heading', { name: '习惯打卡' }).waitFor({ timeout: 10_000 });

      // Enter 线性代数 course -> open StudyStudio
      await page.getByRole('navigation', { name: '课程列表' }).getByRole('link', { name: '线性代数', exact: true }).click();
      await page.getByRole('heading', { name: '线性代数', exact: true }).waitFor({ timeout: 8000 });
      await page.getByRole('button', { name: '精读画布', exact: true }).first().click();
      await page.locator('.studio-shell').waitFor({ timeout: 8000 });

      // Resize reader pane via keyboard on separator and verify preference persists in localStorage
      const readerResizer = page.getByRole('separator', { name: /调整原文阅读区宽度/ });
      await readerResizer.focus();
      const widthBefore = await page.locator('.studio-reader-pane').evaluate((el) => Math.round(el.getBoundingClientRect().width));
      await page.keyboard.press('Shift+ArrowRight');
      const widthAfter = await page.locator('.studio-reader-pane').evaluate((el) => Math.round(el.getBoundingClientRect().width));
      assert.ok(widthAfter > widthBefore, `expected reader width to grow (${widthBefore} -> ${widthAfter})`);
      const storedPrefs = await page.evaluate(() => localStorage.getItem('q.studio.layoutPrefs.v1'));
      assert.ok(storedPrefs && storedPrefs.includes('"userCustomized":true'), 'manual resize must save userCustomized pref');

      // Spawn a QA card and ask an initial question
      await page.getByRole('button', { name: '自由问答' }).click();
      await page.locator('.studio-qa-window').first().waitFor({ timeout: 5000 });
      const composer = page.locator('.studio-qa-window').first().getByLabel('卡片追问输入');
      await composer.fill('先解释一下矩阵的秩');
      await composer.press('Enter');
      await page.locator('.studio-qa-answer').getByText(/列空间的维数/).waitFor({ timeout: 5000 });
      assert.equal(capturedAiRequests.length, 1);

      // Select text inside Markdown note -> open AskTemplateMenu -> click「追加到卡片」
      await page.locator('.studio-reader-scroll .markdown-preview').waitFor({ timeout: 8000 });
      await page.evaluate(() => {
        const host = document.querySelector('.studio-reader-scroll .markdown-preview');
        if (!host) return;
        const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          if (node.nodeValue && node.nodeValue.trim().length >= 4) {
            const range = document.createRange();
            range.selectNodeContents(node);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
            host.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            break;
          }
        }
      });

      const askMenu = page.getByRole('menu', { name: '划词提问模板菜单' });
      await askMenu.waitFor({ timeout: 5000 });
      await askMenu.getByRole('menuitem', { name: /追加到卡片/ }).click();

      // Staged quote chip must appear on the existing QA card WITHOUT auto-sending!
      await page.locator('.studio-qa-staged-chip').waitFor({ timeout: 5000 });
      assert.equal(capturedAiRequests.length, 1, 'appending to card must NEVER auto-send to AI');

      // User types follow-up and sends -> staged chip clears, payload contains quote + question, NO local paths!
      await composer.fill('结合刚才补充的笔记继续说明');
      await composer.press('Enter');
      await page.waitForFunction(() => document.querySelectorAll('.studio-qa-answer').length >= 2, { timeout: 5000 });
      assert.equal(await page.locator('.studio-qa-staged-chip').count(), 0, 'staged chip must clear after send');
      assert.equal(capturedAiRequests.length, 2);
      const secondPayloadStr = JSON.stringify(capturedAiRequests[1]);
      assert.match(secondPayloadStr, /补充引用/);
      assert.match(secondPayloadStr, /结合刚才补充的笔记继续说明/);
      assert.doesNotMatch(secondPayloadStr, /rootId|C:\\\\|线性代数\.md/i, 'AI payload must never contain local paths or rootId');
    } finally {
      if (browser) await browser.close();
      await app.close();
    }
  });
});
