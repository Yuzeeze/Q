import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { defaultStudioState, studioStateSchema } from '../shared/studio.ts';
import { computeVideoFocusLayout } from '../src/features/studio/layoutPrefs.ts';

const require = createRequire(import.meta.url);
const electronBinary = require('electron') as string;

function electronSpawnEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}
const {
  detectSiteProfile,
  isKnownEmbedPlayerUrl,
  scoreVideoCandidate,
} = require('../electron/siteAdapters.cjs') as {
  detectSiteProfile: (url: string) => {
    id: string;
    label: string;
    cleanModeSupported: boolean;
    defaultCleanMode: boolean;
    cleanCss: string;
  };
  isKnownEmbedPlayerUrl: (url: string) => boolean;
  scoreVideoCandidate: (candidate: Record<string, unknown>, preferredFrameKey?: string | null) => number;
};

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'mlw-web-video-adapters-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('siteAdapters progressively enhance Bilibili/YouTube while strictly preserving course sites and Coursera', () => {
  const bili = detectSiteProfile('https://www.bilibili.com/video/BV1xx411c7mD?p=2');
  assert.equal(bili.id, 'bilibili');
  assert.equal(bili.cleanModeSupported, true);
  assert.match(bili.cleanCss, /\.recommend-list-v1/);
  assert.match(bili.cleanCss, /#biliMainHeader/);
  assert.match(bili.cleanCss, /\.up-panel-container/);
  assert.match(bili.cleanCss, /#danmukuBox/);
  assert.match(bili.cleanCss, /#commentapp/);
  assert.match(bili.cleanCss, /\.video-pod/);
  assert.match(bili.cleanCss, /#multi_page/);

  const yt = detectSiteProfile('https://www.youtube.com/watch?v=abc123&list=PL1&index=2');
  assert.equal(yt.id, 'youtube');
  assert.equal(yt.cleanModeSupported, true);
  assert.match(yt.cleanCss, /ytd-reel-shelf-renderer/);
  assert.match(yt.cleanCss, /ytd-playlist-panel-renderer/);

  const cs50 = detectSiteProfile('https://cs50.harvard.edu/x/2024/weeks/4/');
  assert.equal(cs50.id, 'course');
  assert.equal(cs50.cleanModeSupported, false);
  assert.equal(cs50.cleanCss, '');

  const cs61a = detectSiteProfile('https://cs61a.org/');
  assert.equal(cs61a.id, 'course');
  assert.equal(cs61a.cleanModeSupported, false);
  assert.equal(cs61a.cleanCss, '');

  const coursera = detectSiteProfile('https://www.coursera.org/learn/machine-learning');
  assert.equal(coursera.id, 'coursera');
  assert.equal(coursera.cleanModeSupported, false);
  assert.equal(coursera.cleanCss, '');

  const generic = detectSiteProfile('https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement');
  assert.equal(generic.id, 'generic');
  assert.equal(generic.cleanModeSupported, false);

  // Known embed player URL checks: real video embeds match, Coursera analytics/service-worker iframes must NOT match
  assert.equal(isKnownEmbedPlayerUrl('https://video.cs50.io/F9-yqoS7b8w'), true);
  assert.equal(isKnownEmbedPlayerUrl('https://www.youtube.com/embed/F9-yqoS7b8w'), true);
  assert.equal(isKnownEmbedPlayerUrl('https://tags.coursera.org/_/service_worker/6c10/sw_iframe.html'), false);
});

test('scoreVideoCandidate accurately picks the active user-watched video on multi-video pages', () => {
  const hiddenMutedPreview = {
    frameKey: '1:1',
    width: 100,
    height: 60,
    visibleArea: 0,
    inViewport: false,
    hidden: true,
    paused: true,
    ended: false,
    muted: true,
    volume: 0,
    readyState: 4,
    duration: 15,
    currentTime: 3,
  };
  const pausedEarlierLecture = {
    frameKey: '1:1',
    width: 640,
    height: 360,
    visibleArea: 50000,
    inViewport: true,
    hidden: false,
    paused: true,
    ended: false,
    muted: false,
    volume: 1,
    readyState: 4,
    duration: 1800,
    currentTime: 20,
  };
  const activePlayingLecture = {
    frameKey: '1:2',
    isIframe: true,
    frameUrl: 'https://www.youtube.com/embed/abc',
    width: 720,
    height: 405,
    visibleArea: 291600,
    inViewport: true,
    hidden: false,
    paused: false,
    ended: false,
    muted: false,
    volume: 1,
    readyState: 4,
    duration: 3600,
    currentTime: 134.5,
  };

  const hiddenPlayingPreview = {
    ...hiddenMutedPreview,
    paused: false,
    currentTime: 9,
  };
  const tinyMutedAutoplayPreview = {
    ...activePlayingLecture,
    width: 96,
    height: 54,
    muted: true,
    visibleArea: 5184,
  };

  const sPreview = scoreVideoCandidate(hiddenMutedPreview, null);
  const sPaused = scoreVideoCandidate(pausedEarlierLecture, null);
  const sActive = scoreVideoCandidate(activePlayingLecture, null);
  const sHiddenPlaying = scoreVideoCandidate(hiddenPlayingPreview, null);
  const sTinyAutoplay = scoreVideoCandidate(tinyMutedAutoplayPreview, null);

  assert.ok(sActive > sPaused, `active playing (${sActive}) must outrank paused (${sPaused})`);
  assert.ok(sPaused > sPreview, `visible paused (${sPaused}) must outrank hidden preview (${sPreview})`);
  assert.ok(sPaused > sHiddenPlaying, `visible paused (${sPaused}) must outrank a hidden player even while it reports playing (${sHiddenPlaying})`);
  assert.ok(sPaused > sTinyAutoplay, `visible paused (${sPaused}) must outrank a tiny muted autoplay preview (${sTinyAutoplay})`);

  // After pausing active lecture during crop, preferredFrameKey keeps it sticky over another paused video
  const pausedActiveAfterCrop = { ...activePlayingLecture, paused: true };
  assert.ok(
    scoreVideoCandidate(pausedActiveAfterCrop, '1:2') > scoreVideoCandidate(pausedEarlierLecture, '1:2'),
    'preferredFrameKey should keep previously watched iframe video sticky while paused',
  );
});

test('computeVideoFocusLayout expands reader while keeping right thinking canvas roomy and supports extraSources schema', () => {
  const focused1380 = computeVideoFocusLayout(1380);
  assert.equal(focused1380.dirOpen, false);
  assert.ok(focused1380.readerWidth >= 900, `expected wide focus reader >= 900, got ${focused1380.readerWidth}`);
  assert.ok(1380 - focused1380.readerWidth >= 380, 'right thinking canvas must remain >= 380px wide');

  const stateWithExtra = {
    ...defaultStudioState('cs50x'),
    cards: [
      {
        id: 'card-1',
        kind: 'qa' as const,
        provider: 'chatgpt' as const,
        model: 'gpt-6-luna',
        templateId: 'tpl-concept',
        title: '视频指针解析',
        color: '#0F766E',
        source: {
          surface: 'web' as const,
          resourceId: 'vid-1',
          url: 'https://www.youtube.com/watch?v=abc123',
          title: 'CS50x Week 4',
          quote: '视频 01:25 框选区域',
          contextSnippet: '',
          isVideo: true,
          timestampSec: 85,
        },
        extraSources: [
          {
            surface: 'pdf' as const,
            rootId: 'demo',
            path: '教材示例.pdf',
            title: '教材示例.pdf',
            page: 2,
            quote: 'A pointer stores a memory address.',
            contextSnippet: '',
          },
        ],
        messages: [{ role: 'user' as const, content: '解释这段指针代码' }],
        frame: { x: 20, y: 20, w: 420, h: 360, z: 2, collapsed: false, open: true },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  };
  assert.equal(studioStateSchema.safeParse(stateWithExtra).success, true);
});

test('Electron studyWebManager: iframe video control, multi-video active ranking, SPA timestamp reset, and honest degradation', { timeout: 120_000 }, async () => {
  await withTempDir(async (dir) => {
    const fixtureServer = createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });

      if (parsed.pathname === '/course-with-iframe') {
        res.end(`<!doctype html>
<html><head><meta charset="utf-8"><title>CS50x Embedded Lecture</title></head>
<body style="margin:0;padding:16px;font-family:system-ui">
  <h1>CS50x Week 4 · Memory</h1>
  <p id="note">Notes on pointers and heap allocation.</p>
  <iframe id="player-frame" src="/embed-player" width="640" height="360" style="border:0"></iframe>
</body></html>`);
        return;
      }

      if (parsed.pathname === '/embed-player') {
        res.end(`<!doctype html>
<html><head><meta charset="utf-8"><title>Embedded Player</title></head>
<body style="margin:0;background:#000">
  <video id="embed-v" width="640" height="360" controls></video>
  <script>
    const v = document.getElementById('embed-v');
    let t = 55.2;
    let paused = false;
    Object.defineProperty(v, 'readyState', { get: () => 4, configurable: true });
    Object.defineProperty(v, 'duration', { get: () => 2400, configurable: true });
    Object.defineProperty(v, 'currentTime', {
      get: () => t,
      set: (val) => { t = Number(val) || 0; window.__embedSeeks = (window.__embedSeeks || 0) + 1; },
      configurable: true,
    });
    Object.defineProperty(v, 'paused', { get: () => paused, configurable: true });
    v.pause = () => { paused = true; window.__embedPauses = (window.__embedPauses || 0) + 1; };
    v.play = () => { paused = false; window.__embedPlays = (window.__embedPlays || 0) + 1; return Promise.resolve(); };
    window.__embedStatus = () => ({ t, paused, seeks: window.__embedSeeks || 0, pauses: window.__embedPauses || 0, plays: window.__embedPlays || 0 });
  </script>
</body></html>`);
        return;
      }

      if (parsed.pathname === '/multi-video') {
        const vId = parsed.searchParams.get('v') || 'vidA';
        res.end(`<!doctype html>
<html><head><meta charset="utf-8"><title>Multi Video ${vId}</title></head>
<body style="margin:0;padding:12px;font-family:system-ui">
  <video id="v0" width="80" height="45" muted style="display:none"></video>
  <video id="v1" width="320" height="180" controls></video>
  <video id="v2" width="640" height="360" controls></video>
  <script>
    const mk = (id, initT, initPaused, initMuted) => {
      const el = document.getElementById(id);
      let t = initT;
      let paused = initPaused;
      Object.defineProperty(el, 'readyState', { get: () => 4, configurable: true });
      Object.defineProperty(el, 'duration', { get: () => 1800, configurable: true });
      Object.defineProperty(el, 'muted', { get: () => initMuted, configurable: true });
      Object.defineProperty(el, 'currentTime', { get: () => t, set: (val) => { t = Number(val) || 0; }, configurable: true });
      Object.defineProperty(el, 'paused', { get: () => paused, configurable: true });
      el.pause = () => { paused = true; el.__pauses = (el.__pauses || 0) + 1; };
      el.play = () => { paused = false; el.__plays = (el.__plays || 0) + 1; return Promise.resolve(); };
      return { get: () => ({ t, paused, pauses: el.__pauses || 0, plays: el.__plays || 0 }), setTime: (nt) => { t = nt; } };
    };
    window.__m0 = mk('v0', 10, true, true);
    window.__m1 = mk('v1', 20, true, false);
    window.__m2 = mk('v2', 134.5, false, false);
    window.__spaSwitchVideo = (nextV) => {
      // Simulate the real race: the URL changes before the new video resets/reloads.
      history.pushState({}, '', '/multi-video?v=' + nextV);
    };
    window.__resetVideoForNewEpisode = () => window.__m2.setTime(0);
  </script>
</body></html>`);
        return;
      }

      if (parsed.pathname === '/stuck-video') {
        res.end(`<!doctype html>
<html><head><meta charset="utf-8"><title>Player Refuses Pause</title></head>
<body style="margin:0;padding:12px">
  <video id="stuck" width="640" height="360" controls></video>
  <script>
    const v = document.getElementById('stuck');
    let t = 12.4;
    let paused = false;
    Object.defineProperty(v, 'readyState', { get: () => 4, configurable: true });
    Object.defineProperty(v, 'duration', { get: () => 600, configurable: true });
    Object.defineProperty(v, 'muted', { get: () => false, configurable: true });
    Object.defineProperty(v, 'currentTime', { get: () => t, set: (val) => { t = Number(val) || 0; }, configurable: true });
    Object.defineProperty(v, 'paused', { get: () => paused, configurable: true });
    // Simulates a site player that reports full HTML5 capabilities but ignores pause().
    v.pause = () => { window.__ignoredPauses = (window.__ignoredPauses || 0) + 1; };
    v.play = () => { paused = false; return Promise.resolve(); };
    window.__stuckStatus = () => ({ t, paused, ignoredPauses: window.__ignoredPauses || 0 });
  </script>
</body></html>`);
        return;
      }

      if (parsed.pathname === '/uncontrollable-facade') {
        res.end(`<!doctype html>
<html><head><meta charset="utf-8"><title>Unloaded Embed Page</title></head>
<body style="margin:0;padding:16px">
  <h1>Course Syllabus</h1>
  <iframe src="about:blank" data-fake="1"></iframe>
  <p>No HTML5 video element exists on this page.</p>
</body></html>`);
        return;
      }

      res.end('<html><body>OK</body></html>');
    });
    await new Promise<void>((resolveBind) => fixtureServer.listen(0, '127.0.0.1', resolveBind));
    const port = (fixtureServer.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const workerScript = join(dir, 'web-video-adapters-worker.cjs');
    const userDataDir = join(dir, 'electron-userdata');
    await writeFile(workerScript, `'use strict';
const { app, BaseWindow, session } = require('electron');
const { createStudyWebManager } = require(${JSON.stringify(resolve('electron/studyWebManager.cjs'))});

app.commandLine.appendSwitch('proxy-bypass-list', '127.0.0.1;localhost;[::1];<local>');
app.setPath('userData', ${JSON.stringify(userDataDir)});
app.on('window-all-closed', () => {});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const win = new BaseWindow({ width: 1280, height: 820, show: true });
  const webSes = session.fromPartition('persist:test-web-video-adapters-web');
  const baseUrl = ${JSON.stringify(baseUrl)};

  const events = [];
  const mgr = createStudyWebManager({
    getMainWindow: () => win,
    getShellView: () => null,
    getWebSession: () => webSes,
    onEvent: (evt) => events.push(evt),
    isAllowedUrl: (u) => typeof u === 'string' && u.startsWith(baseUrl),
  });

  const bounds = { x: 20, y: 60, width: 820, height: 640 };
  const waitLoaded = async (needle) => {
    for (let i = 0; i < 180; i++) {
      const hit = win.contentView.children.find((v) => v.webContents && !v.webContents.isDestroyed() && v.webContents.getURL().includes(needle));
      if (hit && !hit.webContents.isLoadingMainFrame()) return hit;
      await wait(100);
    }
    throw new Error('Timed out waiting for ' + needle);
  };

  // 1) Iframe embedded video: detect, pause on crop, resume on cancel, seek on locate!
  await mgr.attach({ key: 'course:iframe', url: baseUrl + '/course-with-iframe', bounds });
  const iframeHostView = await waitLoaded('/course-with-iframe');
  await wait(450);
  const iframeState = await mgr.getState('course:iframe');
  // Toolbar timestamp heartbeat: while a visible video plays, state events must arrive
  // even without an explicit getState() call from the React pane.
  const heartbeatBefore = events.filter((e) => e.type === 'state' && e.key === 'course:iframe').length;
  await wait(1700);
  const iframeHeartbeatStates = events
    .filter((e) => e.type === 'state' && e.key === 'course:iframe')
    .slice(heartbeatBefore);
  const iframeCrop = await mgr.beginCrop();
  const childFrame = iframeHostView.webContents.mainFrame.framesInSubtree.find((f) => f.url.includes('/embed-player'));
  const iframeDuringCrop = await childFrame.executeJavaScript('window.__embedStatus()');
  const iframeCancel = await mgr.endCrop({ resumeIfWasPlaying: true });
  const iframeAfterCancel = await childFrame.executeJavaScript('window.__embedStatus()');
  const iframeLocate = await mgr.locate({ key: 'course:iframe', url: baseUrl + '/course-with-iframe', timestampSec: 77.5 });
  const iframeAfterLocate = await childFrame.executeJavaScript('window.__embedStatus()');

  // 2) Multi-video page: must pick active playing #v2 (134.5s), NOT hidden #v0 or paused #v1!
  await mgr.attach({ key: 'course:multi', url: baseUrl + '/multi-video?v=vidA', bounds });
  const multiView = await waitLoaded('/multi-video');
  await wait(350);
  const multiState = await mgr.getState('course:multi');
  const multiCrop = await mgr.beginCrop();
  const multiDuringCrop = await multiView.webContents.executeJavaScript('({ m0: window.__m0.get(), m1: window.__m1.get(), m2: window.__m2.get() })');
  await mgr.endCrop({ resumeIfWasPlaying: true });
  const multiAfterCancel = await multiView.webContents.executeJavaScript('({ m0: window.__m0.get(), m1: window.__m1.get(), m2: window.__m2.get() })');

  // 3) SPA switch to ?v=vidB while the old player still reports 134.5s:
  //    must not leak the old timestamp (nor fall back to another already-loaded player).
  await multiView.webContents.executeJavaScript('window.__spaSwitchVideo("vidB")');
  await wait(450);
  const multiAfterSpa = await mgr.getState('course:multi');
  const multiSpaTimeline = [];
  for (let i = 0; i < 5; i++) {
    await wait(90);
    const probe = await mgr.getState('course:multi');
    multiSpaTimeline.push({ timestampSec: probe.timestampSec, hasVideo: probe.hasVideo, episode: probe.episode });
  }
  // Once the new episode player resets to its start, the new timestamp becomes usable again.
  await multiView.webContents.executeJavaScript('window.__resetVideoForNewEpisode()');
  await wait(350);
  const multiAfterSpaReset = await mgr.getState('course:multi');

  // 4) A player that advertises HTML5/full capability but ignores pause() must produce an
  //    honest pauseFailed result instead of a false "video paused" notice.
  await mgr.attach({ key: 'course:stuck', url: baseUrl + '/stuck-video', bounds });
  const stuckView = await waitLoaded('/stuck-video');
  await wait(350);
  const stuckCrop = await mgr.beginCrop();
  const stuckDuringCrop = await stuckView.webContents.executeJavaScript('window.__stuckStatus()');
  await mgr.endCrop({ resumeIfWasPlaying: false });

  // 5) Honest degradation on page without controllable video: must NOT fabricate timestamp or seek success!
  await mgr.attach({ key: 'course:none', url: baseUrl + '/uncontrollable-facade', bounds });
  await waitLoaded('/uncontrollable-facade');
  await wait(350);
  const noneState = await mgr.getState('course:none');
  const noneLocate = await mgr.locate({ key: 'course:none', url: baseUrl + '/uncontrollable-facade', timestampSec: 60 });

  await mgr.releaseAll({ clearCheckpoints: true });

  process.stdout.write('RESULT:' + JSON.stringify({
    iframeState,
    iframeCrop: {
      hasVideo: iframeCrop.hasVideo,
      wasPlaying: iframeCrop.wasPlaying,
      paused: iframeCrop.paused,
      pauseFailed: iframeCrop.pauseFailed,
      mediaSource: iframeCrop.mediaSource,
      mediaCapability: iframeCrop.mediaCapability,
    },
    iframeDuringCrop,
    iframeHeartbeatStates,
    iframeCancel,
    iframeAfterCancel,
    iframeLocate: { located: iframeLocate.located, seekVerified: iframeLocate.seekVerified },
    iframeAfterLocate,
    multiState,
    multiCrop: { hasVideo: multiCrop.hasVideo, wasPlaying: multiCrop.wasPlaying, timestampSec: multiCrop.state?.timestampSec },
    multiDuringCrop,
    multiAfterCancel,
    multiAfterSpa,
    multiSpaTimeline,
    multiAfterSpaReset,
    stuckCrop: {
      hasVideo: stuckCrop.hasVideo,
      wasPlaying: stuckCrop.wasPlaying,
      paused: stuckCrop.paused,
      pauseFailed: stuckCrop.pauseFailed,
      timestampSec: stuckCrop.state?.timestampSec,
    },
    stuckDuringCrop,
    noneState,
    noneLocate: { located: noneLocate.located, seekVerified: noneLocate.seekVerified, degradedReason: noneLocate.degradedReason },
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

      // 1) Iframe video assertions
      assert.equal(result.iframeState.hasVideo, true);
      assert.equal(result.iframeState.mediaSource, 'iframe');
      assert.equal(result.iframeState.mediaCapability, 'full');
      assert.equal(result.iframeState.timestampSec, 55.2);
      assert.equal(result.iframeCrop.mediaSource, 'iframe');
      assert.equal(result.iframeCrop.wasPlaying, true);
      assert.equal(result.iframeCrop.paused, true, 'crop result must report the actual paused state');
      assert.equal(result.iframeCrop.pauseFailed, false);
      assert.equal(result.iframeDuringCrop.paused, true, 'entering crop must pause iframe video');
      assert.ok(
        result.iframeHeartbeatStates.length > 0,
        'active video must emit automatic state heartbeat events for the toolbar timestamp',
      );
      assert.ok(
        result.iframeHeartbeatStates.some((e: { timestampSec?: number | null }) => typeof e.timestampSec === 'number' && e.timestampSec >= 55),
        'heartbeat state must carry the real playback timestamp',
      );
      assert.equal(result.iframeCancel.resumed, true, 'cancelling crop must resume iframe video');
      assert.equal(result.iframeAfterCancel.paused, false);
      assert.equal(result.iframeLocate.located, true);
      assert.equal(result.iframeLocate.seekVerified, true);
      assert.equal(result.iframeAfterLocate.t, 77.5);

      // 2) Multi-video active ranking assertions
      assert.equal(result.multiState.videoCount, 3);
      assert.equal(result.multiState.timestampSec, 134.5, 'must select active playing #v2 (134.5s)');
      assert.equal(result.multiCrop.wasPlaying, true);
      assert.equal(result.multiDuringCrop.m2.paused, true, 'active #v2 must be paused');
      assert.equal(result.multiDuringCrop.m1.pauses, 0, 'inactive #v1 must not be touched');
      assert.equal(result.multiAfterCancel.m2.paused, false, 'active #v2 must resume on crop cancel');
      assert.equal(result.multiAfterCancel.m1.plays, 0, 'inactive #v1 must stay untouched');

      // 3) SPA switch clears stale timestamp while the old player is still alive
      assert.match(result.multiAfterSpa.url, /\?v=vidB$/);
      assert.equal(result.multiAfterSpa.timestampSec, null, 'SPA video switch must not leak the old 134.5s timestamp or fall back to another old player');
      assert.equal(
        result.multiSpaTimeline.every((entry: { timestampSec: number | null }) => entry.timestampSec === null),
        true,
        'repeated probes during the SPA transition must never resurrect a stale timestamp',
      );
      assert.equal(result.multiAfterSpaReset.timestampSec, 0, 'once the new episode player resets, its fresh position is accepted');

      // 3b) A player that ignores pause() must be reported honestly.
      assert.equal(result.stuckCrop.wasPlaying, true);
      assert.equal(result.stuckCrop.paused, false);
      assert.equal(result.stuckCrop.pauseFailed, true, 'pauseFailed must be based on actual player state');
      assert.equal(result.stuckDuringCrop.paused, false);
      assert.ok(result.stuckDuringCrop.ignoredPauses >= 1, 'pause() was attempted but ignored');

      // 4) Honest degradation assertions (NEVER fake progress or seek success!)
      assert.equal(result.noneState.hasVideo, false);
      assert.equal(result.noneState.mediaCapability, 'unavailable');
      assert.equal(result.noneState.timestampSec, null);
      assert.equal(result.noneLocate.located, false);
      assert.equal(result.noneLocate.seekVerified, false);
      assert.ok(typeof result.noneLocate.degradedReason === 'string' && result.noneLocate.degradedReason.length > 0);
    } finally {
      fixtureServer.closeAllConnections?.();
      await new Promise<void>((r) => fixtureServer.close(() => r()));
    }
  });
});
