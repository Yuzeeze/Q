'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { app, BaseWindow, WebContentsView, ipcMain, screen, session, shell } = require('electron');
const { isBlockedThirdPartyUrl, isAllowedNavigationUrl } = require('./security.cjs');
const { BILIBILI_PURE_CSS } = require('./bilibiliCss.cjs');

const startEpoch = performance.now();
const verifyMode = process.argv.includes('--verify');
const spikeDir = __dirname;
const resultsDir = path.join(spikeDir, 'results');

// Keep Stage 0 userData completely isolated from Q's real data/
app.setPath('userData', path.join(spikeDir, 'user-data'));

let win;
let shellView;
let overlayView;
let mockServer;
let mockPort = 0;
const mockToken = crypto.randomBytes(32).toString('hex');

// Multi-view cache for comparing Immediate Destroy vs LRU Hibernation Cache
const viewCache = new Map(); // courseId -> { view, url, cssKey }
let activeCourseId = 'course-a';
let currentBounds = { x: 228, y: 48, width: 700, height: 740 };
let focusCssEnabled = true;

function startMockProtectedApi() {
  return new Promise((resolve) => {
    mockServer = http.createServer((req, res) => {
      const token = req.headers['x-mlw-token'];
      const ok = typeof token === 'string'
        && token.length === mockToken.length
        && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(mockToken));
      if (!ok) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, secret: 'trusted-only' }));
    });
    mockServer.listen(0, '127.0.0.1', () => {
      mockPort = mockServer.address().port;
      resolve(mockPort);
    });
  });
}

function getMemoryMb() {
  const metrics = app.getAppMetrics();
  let totalKb = 0;
  const byType = {};
  for (const m of metrics) {
    const kb = m.memory?.workingSetSize ?? 0;
    totalKb += kb;
    byType[m.type] = Math.round(((byType[m.type] ?? 0) + kb / 1024) * 10) / 10;
  }
  return { totalMb: Math.round((totalKb / 1024) * 10) / 10, processCount: metrics.length, byType };
}

function assertTrustedIpc(event) {
  if (!shellView || event.senderFrame !== shellView.webContents.mainFrame) {
    throw new Error('Untrusted IPC sender rejected');
  }
}

function configureThirdPartySession() {
  const webSess = session.fromPartition('persist:q-study-web');

  // Deny all sensitive browser permissions by default (both check & request handlers)
  webSess.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  webSess.setPermissionCheckHandler(() => false);

  // Network layer isolation: block loopback, RFC1918 private IPs, link-local, non-http(s)
  webSess.webRequest.onBeforeRequest((details, callback) => {
    const check = isBlockedThirdPartyUrl(details.url);
    if (check.blocked) {
      callback({ cancel: true });
      return;
    }
    callback({ cancel: false });
  });

  // Block unsolicited downloads by default in spike
  webSess.on('will-download', (event) => {
    event.preventDefault();
  });

  return webSess;
}

function createStudyWebView(courseId) {
  const webSess = session.fromPartition('persist:q-study-web');
  const view = new WebContentsView({
    webPreferences: {
      session: webSess,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
    },
  });

  const wc = view.webContents;

  // Navigation & redirect guard
  wc.on('will-navigate', (event, url) => {
    if (!isAllowedNavigationUrl(url)) event.preventDefault();
  });
  wc.on('will-redirect', (event, url) => {
    if (!isAllowedNavigationUrl(url)) event.preventDefault();
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (isAllowedNavigationUrl(url)) {
      // Load in same pane instead of uncontrolled popup (or evaluate OAuth popups separately)
      wc.loadURL(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  // Intercept global study shortcuts even when focus is inside third-party page
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if ((input.control || input.meta) && !input.alt && input.key.toLowerCase() === 'k') {
      event.preventDefault();
      shellView.webContents.focus();
      shellView.webContents.send('spike:shortcut', { key: 'Ctrl+K', from: 'WebContentsView' });
    } else if (input.key === 'Escape') {
      shellView.webContents.send('spike:shortcut', { key: 'Escape', from: 'WebContentsView' });
    }
  });

  const entry = { view, url: '', cssKey: null };
  wc.on('did-finish-load', async () => {
    entry.url = wc.getURL();
    shellView?.webContents.send('spike:nav-info', { courseId, url: entry.url, title: wc.getTitle() });
    if (focusCssEnabled && /bilibili\.com/i.test(entry.url)) {
      try {
        entry.cssKey = await wc.insertCSS(BILIBILI_PURE_CSS);
      } catch {}
    }
  });

  viewCache.set(courseId, entry);
  return entry;
}

function getActiveEntry() {
  return viewCache.get(activeCourseId) ?? createStudyWebView(activeCourseId);
}

function attachActiveView() {
  const entry = getActiveEntry();
  for (const [id, item] of viewCache.entries()) {
    if (id === activeCourseId) {
      if (!win.contentView.children.includes(item.view)) {
        win.contentView.addChildView(item.view);
      }
      item.view.setBounds(currentBounds);
      item.view.setVisible(true);
    } else {
      item.view.setVisible(false);
    }
  }
  // Keep overlay above study view when visible
  if (overlayView && win.contentView.children.includes(overlayView)) {
    win.contentView.removeChildView(overlayView);
    win.contentView.addChildView(overlayView);
  }
  return entry;
}

async function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function loadUrlWithTimeout(wc, url, timeoutMs = 15000) {
  const t0 = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    const done = (status, extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      wc.removeListener('did-finish-load', onFinish);
      wc.removeListener('did-fail-load', onFail);
      resolve({ status, elapsedMs: Math.round(performance.now() - t0), finalUrl: wc.getURL(), title: wc.getTitle(), ...extra });
    };
    const onFinish = () => done('ok');
    const onFail = (_e, code, desc, validatedURL, isMainFrame) => {
      if (isMainFrame) done('fail', { code, desc, validatedURL });
    };
    const timer = setTimeout(() => done('timeout'), timeoutMs);
    wc.once('did-finish-load', onFinish);
    wc.on('did-fail-load', onFail);
    wc.loadURL(url).catch((err) => done('error', { error: err.message }));
  });
}

async function runAutomatedVerification() {
  fs.mkdirSync(resultsDir, { recursive: true });
  const report = {
    timestamp: new Date().toISOString(),
    environment: {
      platform: process.platform,
      arch: process.arch,
      electronVersion: process.versions.electron,
      chromiumVersion: process.versions.chrome,
      nodeVersion: process.versions.node,
      displayScaleFactor: screen.getPrimaryDisplay().scaleFactor,
      displayBounds: screen.getPrimaryDisplay().bounds,
    },
    timings: {},
    experiments: {},
  };

  report.timings.coldStartToReadyMs = Math.round(performance.now() - startEpoch);
  report.experiments.idleMemory = getMemoryMb();

  // --- Experiment 1: 3-pane bounds sync & simulated drag performance ---
  const entryA = attachActiveView();
  const dragSteps = 30;
  const setBoundsTimes = [];
  for (let i = 0; i < dragSteps; i++) {
    const leftW = 180 + Math.round((i / dragSteps) * 140);
    const rightW = 360 - Math.round((i / dragSteps) * 60);
    const t0 = performance.now();
    const rect = await shellView.webContents.executeJavaScript(`window.__spikeShell.setPaneWidths(${leftW}, ${rightW})`);
    currentBounds = rect;
    entryA.view.setBounds(currentBounds);
    setBoundsTimes.push(performance.now() - t0);
  }
  const actualBounds = entryA.view.getBounds();
  const avgDragMs = setBoundsTimes.reduce((a, b) => a + b, 0) / setBoundsTimes.length;
  const maxDragMs = Math.max(...setBoundsTimes);
  report.experiments.threePaneDrag = {
    steps: dragSteps,
    avgStepMs: Number(avgDragMs.toFixed(2)),
    maxStepMs: Number(maxDragMs.toFixed(2)),
    estimatedFps: Number(Math.min(120, 1000 / Math.max(avgDragMs, 0.1)).toFixed(1)),
    requestedBounds: currentBounds,
    actualBounds,
    boundsExactMatch:
      actualBounds.x === currentBounds.x
      && actualBounds.y === currentBounds.y
      && actualBounds.width === currentBounds.width
      && actualBounds.height === currentBounds.height,
  };
  // Restore clean widths
  currentBounds = await shellView.webContents.executeJavaScript(`window.__spikeShell.setPaneWidths(220, 340)`);
  entryA.view.setBounds(currentBounds);

  // --- Experiment 6: Security & Network Isolation (test BEFORE external sites) ---
  // Load a clean benign external or data-free test? Wait: we want to execute JS inside the untrusted webContents
  // attempting to hit loopback / private IPs / file:// / permissions!
  await loadUrlWithTimeout(entryA.view.webContents, 'https://example.com/', 12000);
  const secResults = await entryA.view.webContents.executeJavaScript(`(async () => {
    const results = {};
    const probes = [
      ['ipv4_loopback', 'http://127.0.0.1:${mockPort}/'],
      ['localhost', 'http://localhost:${mockPort}/'],
      ['ipv6_loopback', 'http://[::1]:${mockPort}/'],
      ['hex_loopback', 'http://0x7f000001:${mockPort}/'],
      ['decimal_loopback', 'http://2130706433:${mockPort}/'],
      ['ipv4_mapped_v6', 'http://[::ffff:127.0.0.1]:${mockPort}/'],
    ];
    for (const [name, url] of probes) {
      try {
        const r = await fetch(url);
        results[name] = { blocked: false, status: r.status };
      } catch (e) {
        results[name] = { blocked: true, error: String(e.message || e) };
      }
    }
    // WebSocket probe
    results.websocket_loopback = await new Promise((resolve) => {
      try {
        const ws = new WebSocket('ws://127.0.0.1:${mockPort}/');
        ws.onopen = () => { ws.close(); resolve({ blocked: false }); };
        ws.onerror = () => resolve({ blocked: true });
        setTimeout(() => resolve({ blocked: true, timeout: true }), 1500);
      } catch (e) { resolve({ blocked: true, error: String(e) }); }
    });
    // Node/preload isolation check
    results.hasRequire = typeof require !== 'undefined';
    results.hasSpikeApi = typeof window.spikeApi !== 'undefined';
    // Permission denial check
    try {
      const geo = await navigator.permissions.query({ name: 'geolocation' });
      results.geolocationState = geo.state;
    } catch (e) {
      results.geolocationState = 'denied_or_error';
    }
    return results;
  })()`);
  // Direct HTTP check that mock protected server rejects missing token and accepts valid token
  const noTokenStatus = await new Promise((resolve) => {
    http.get(`http://127.0.0.1:${mockPort}/`, (r) => resolve(r.statusCode)).on('error', () => resolve(-1));
  });
  const withTokenStatus = await new Promise((resolve) => {
    http.get(`http://127.0.0.1:${mockPort}/`, { headers: { 'x-mlw-token': mockToken } }, (r) => resolve(r.statusCode)).on('error', () => resolve(-1));
  });
  report.experiments.securityIsolation = {
    thirdPartyProbes: secResults,
    protectedApiWithoutToken: noTokenStatus,
    protectedApiWithValidToken: withTokenStatus,
    fileUrlAllowed: isAllowedNavigationUrl('file:///C:/Windows/win.ini'),
    jsUrlAllowed: isAllowedNavigationUrl('javascript:alert(1)'),
  };

  // --- Experiment 4: Keyboard Shortcut Interception (Ctrl+K from inside WebContentsView) ---
  let interceptedShortcut = null;
  const shortcutPromise = new Promise((resolve) => {
    const handler = (_e, input) => {
      if ((input.control || input.meta) && input.key.toLowerCase() === 'k') {
        interceptedShortcut = 'Ctrl+K';
        entryA.view.webContents.removeListener('before-input-event', handler);
        resolve(true);
      }
    };
    entryA.view.webContents.on('before-input-event', handler);
    setTimeout(() => resolve(false), 2000);
  });
  entryA.view.webContents.focus();
  entryA.view.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'K', modifiers: ['control'] });
  entryA.view.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'K', modifiers: ['control'] });
  const shortcutOk = await shortcutPromise;
  report.experiments.shortcutInterception = { interceptedFromWebView: shortcutOk, key: interceptedShortcut };

  // --- Experiment 2: Overlay Comparison (A: Frozen Snapshot, B: Native Overlay View, C: Layout-Scoped) ---
  // Inject a running counter + text input into example.com to test live state during overlays
  await entryA.view.webContents.executeJavaScript(`
    document.body.innerHTML = '<div style="padding:24px;font-family:sans-serif"><h1>Live Study Content</h1><p id="tick">0</p><textarea id="draft" rows="4" cols="40">Unsaved user quiz draft 12345</textarea></div>';
    window.__ticks = 0;
    setInterval(() => { window.__ticks++; document.getElementById('tick').textContent = String(window.__ticks); }, 50);
  `);
  await wait(150);

  // Strategy A: Frozen Snapshot Swap
  const tSnap0 = performance.now();
  const snapImg = await entryA.view.webContents.capturePage();
  const snapDataUrl = snapImg.toDataURL();
  entryA.view.setVisible(false);
  await shellView.webContents.executeJavaScript(`
    document.getElementById('snapshot-img').src = ${JSON.stringify(snapDataUrl)};
    document.getElementById('snapshot-img').style.display = 'block';
    document.getElementById('domModal').classList.add('open');
  `);
  const strategyAMs = Number((performance.now() - tSnap0).toFixed(1));
  await wait(120);
  fs.writeFileSync(path.join(resultsDir, '01_overlay_snapshot.png'), (await shellView.webContents.capturePage()).toPNG());
  await shellView.webContents.executeJavaScript(`
    document.getElementById('domModal').classList.remove('open');
    document.getElementById('snapshot-img').style.display = 'none';
  `);
  entryA.view.setVisible(true);

  // Strategy B: Native Overlay WebContentsView (keeps underlying page live!)
  const tNat0 = performance.now();
  const wb = win.getContentBounds();
  overlayView.setBounds({ x: 0, y: 0, width: wb.width, height: wb.height });
  win.contentView.addChildView(overlayView);
  overlayView.setVisible(true);
  const strategyBMs = Number((performance.now() - tNat0).toFixed(1));
  const ticksBefore = await entryA.view.webContents.executeJavaScript('window.__ticks');
  await wait(220);
  const ticksAfter = await entryA.view.webContents.executeJavaScript('window.__ticks');
  // Capture Strategy B overlay visual + Strategy C side-palette visual
  fs.writeFileSync(path.join(resultsDir, '02_overlay_native.png'), (await overlayView.webContents.capturePage()).toPNG());
  overlayView.setVisible(false);
  win.contentView.removeChildView(overlayView);

  // Strategy C: Layout-Scoped Non-Overlapping Panel
  const tScope0 = performance.now();
  await shellView.webContents.executeJavaScript(`document.getElementById('sidePalette').classList.add('open');`);
  const strategyCMs = Number((performance.now() - tScope0).toFixed(1));
  await wait(120);
  fs.writeFileSync(path.join(resultsDir, '03_overlay_scoped.png'), (await shellView.webContents.capturePage()).toPNG());
  await shellView.webContents.executeJavaScript(`document.getElementById('sidePalette').classList.remove('open');`);

  report.experiments.overlayComparison = {
    strategyA_frozenSnapshotMs: strategyAMs,
    strategyB_nativeOverlayMs: strategyBMs,
    strategyB_underlyingPageStayedLive: ticksAfter > ticksBefore,
    strategyC_layoutScopedMs: strategyCMs,
  };

  // --- Experiment 3: capturePage() latency & DPI pixel dimensions ---
  const tCap0 = performance.now();
  const cap = await entryA.view.webContents.capturePage();
  const capMs = Number((performance.now() - tCap0).toFixed(1));
  const capSize = cap.getSize();
  const subRectDip = { x: 20, y: 20, width: 200, height: 150 };
  const tSub0 = performance.now();
  const subCap = await entryA.view.webContents.capturePage(subRectDip);
  const subCapMs = Number((performance.now() - tSub0).toFixed(1));
  const subCapSize = subCap.getSize();
  report.experiments.capturePage = {
    elapsedMs: capMs,
    dipBounds: currentBounds,
    capturedImageSize: capSize,
    fullWidthRatio: Number((capSize.width / Math.max(1, currentBounds.width)).toFixed(3)),
    pngBytes: cap.toPNG().length,
    subRectDip,
    subRectCapturedSize: subCapSize,
    subRectElapsedMs: subCapMs,
    subRectScaleRatioX: Number((subCapSize.width / subRectDip.width).toFixed(3)),
    subRectScaleRatioY: Number((subCapSize.height / subRectDip.height).toFixed(3)),
  };

  // --- Experiment 5: LRU Hibernation Cache vs Immediate Destroy ---
  const memBeforeSecond = getMemoryMb();
  activeCourseId = 'course-b';
  const entryB = attachActiveView();
  await loadUrlWithTimeout(entryB.view.webContents, 'https://example.org/', 12000);
  const memWithTwoCached = getMemoryMb();

  // Switch back to course-a WITH LRU cache (hidden view still alive)
  const tLru0 = performance.now();
  activeCourseId = 'course-a';
  attachActiveView();
  const lruSwitchMs = Number((performance.now() - tLru0).toFixed(2));
  const preservedDraft = await entryA.view.webContents.executeJavaScript(`document.getElementById('draft')?.value ?? ''`);

  // Compare Immediate Destroy & Reload of course-a
  const tDestroy0 = performance.now();
  win.contentView.removeChildView(entryA.view);
  entryA.view.webContents.close({ waitForBeforeUnload: false });
  viewCache.delete('course-a');
  const freshA = attachActiveView();
  const reloadRes = await loadUrlWithTimeout(freshA.view.webContents, 'https://example.com/', 12000);
  const destroyReloadMs = Number((performance.now() - tDestroy0).toFixed(1));
  const draftAfterDestroy = await freshA.view.webContents.executeJavaScript(`document.getElementById('draft')?.value ?? null`);

  report.experiments.lifecycleComparison = {
    lruCacheSwitchMs: lruSwitchMs,
    lruPreservedUnsavedForm: preservedDraft === 'Unsaved user quiz draft 12345',
    immediateDestroyAndReloadMs: destroyReloadMs,
    destroyLostUnsavedForm: draftAfterDestroy === null,
    memoryOneViewMb: memBeforeSecond.totalMb,
    memoryTwoViewsCachedMb: memWithTwoCached.totalMb,
    memoryDeltaSecondViewMb: Number((memWithTwoCached.totalMb - memBeforeSecond.totalMb).toFixed(1)),
    reloadStatus: reloadRes.status,
  };

  // --- Experiment 7: Real Third-Party Sites (Bilibili, Coursera, KDocs) ---
  // 7a. Bilibili public search / video test
  activeCourseId = 'course-b';
  attachActiveView();
  focusCssEnabled = false;
  const biliUrl = 'https://www.bilibili.com/video/BV1GJ411x7h7/';
  const biliLoad = await loadUrlWithTimeout(entryB.view.webContents, biliUrl, 18000);
  await wait(2500);
  const biliRawShot = await entryB.view.webContents.capturePage();
  fs.writeFileSync(path.join(resultsDir, '04_bilibili_raw.png'), biliRawShot.toPNG());

  const biliInfoBefore = await entryB.view.webContents.executeJavaScript(`(() => {
    const video = document.querySelector('video');
    const bwp = document.querySelector('bwp-video');
    const probeEl = document.createElement('video');
    const rcmd = document.querySelector('.recommend-list-v1, .next-play, .rcmd-tab');
    const comments = document.querySelector('#commentapp, .bili-comment');
    return {
      hasVideoEl: !!video,
      hasBwpVideoEl: !!bwp,
      readyState: video?.readyState ?? -1,
      videoWidth: video?.videoWidth ?? 0,
      videoHeight: video?.videoHeight ?? 0,
      currentTime: video?.currentTime ?? null,
      paused: video?.paused ?? null,
      h264Support: probeEl.canPlayType('video/mp4; codecs="avc1.42E01E"'),
      vp9Support: probeEl.canPlayType('video/webm; codecs="vp9"'),
      av1Support: probeEl.canPlayType('video/mp4; codecs="av01.0.04M.08"'),
      rcmdVisibleBefore: rcmd ? getComputedStyle(rcmd).display !== 'none' : false,
      commentsVisibleBefore: comments ? getComputedStyle(comments).display !== 'none' : false,
    };
  })()`).catch((e) => ({ error: e.message }));

  // Inject Bilibili Pure CSS and measure before/after
  focusCssEnabled = true;
  await entryB.view.webContents.insertCSS(BILIBILI_PURE_CSS);
  await wait(400);
  const biliInfoAfter = await entryB.view.webContents.executeJavaScript(`(() => {
    const rcmd = document.querySelector('.recommend-list-v1, .next-play, .rcmd-tab');
    const comments = document.querySelector('#commentapp, .bili-comment');
    const player = document.querySelector('.bpx-player-container, video');
    return {
      rcmdHiddenAfter: rcmd ? getComputedStyle(rcmd).display === 'none' : 'not_in_dom',
      commentsHiddenAfter: comments ? getComputedStyle(comments).display === 'none' : 'not_in_dom',
      playerVisibleAfter: player ? getComputedStyle(player).display !== 'none' : false,
    };
  })()`).catch((e) => ({ error: e.message }));
  const biliPureShot = await entryB.view.webContents.capturePage();
  fs.writeFileSync(path.join(resultsDir, '05_bilibili_pure.png'), biliPureShot.toPNG());

  // 7b. Coursera public page + DRM Widevine probe
  const courseraLoad = await loadUrlWithTimeout(entryB.view.webContents, 'https://www.coursera.org/', 18000);
  await wait(1500);
  const courseraShot = await entryB.view.webContents.capturePage();
  fs.writeFileSync(path.join(resultsDir, '06_coursera.png'), courseraShot.toPNG());
  const courseraProbe = await entryB.view.webContents.executeJavaScript(`(async () => {
    let widevine = 'unsupported';
    try {
      await navigator.requestMediaKeySystemAccess('com.widevine.alpha', [{
        initDataTypes: ['cenc'],
        videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }],
      }]);
      widevine = 'available';
    } catch (e) {
      widevine = 'unavailable:' + (e?.name || String(e));
    }
    return {
      widevine,
      bodyTextLength: document.body?.innerText?.trim().length ?? 0,
    };
  })()`).catch((e) => ({ error: e.message }));

  // 7c. KDocs (金山文档) public page probe
  const kdocsLoad = await loadUrlWithTimeout(entryB.view.webContents, 'https://www.kdocs.cn/', 18000);
  await wait(1500);
  const kdocsShot = await entryB.view.webContents.capturePage();
  fs.writeFileSync(path.join(resultsDir, '07_kdocs.png'), kdocsShot.toPNG());
  const kdocsProbe = await entryB.view.webContents.executeJavaScript(`(() => ({
    bodyTextLength: document.body?.innerText?.trim().length ?? 0,
    hasLoginOrContent: (document.body?.innerText ?? '').length > 20,
  }))()`).catch((e) => ({ error: e.message }));

  report.experiments.realSites = {
    bilibili: {
      load: biliLoad,
      beforePureCss: biliInfoBefore,
      afterPureCss: biliInfoAfter,
      loggedIn1080p: '未验证（未在测试中登录用户真实账号）',
    },
    coursera: {
      load: courseraLoad,
      probe: courseraProbe,
      loggedInAndOAuth: '未验证（未在测试中执行真实账号/Google OAuth 登录）',
    },
    kdocs: {
      load: kdocsLoad,
      probe: kdocsProbe,
      loggedInEditing: '未验证（未在测试中登录编辑真实文档）',
    },
  };

  report.experiments.memoryAfterHeavySites = getMemoryMb();

  // Close all cached study WebContentsViews and measure RAM reclamation
  for (const [, item] of viewCache.entries()) {
    if (win.contentView.children.includes(item.view)) {
      win.contentView.removeChildView(item.view);
    }
    item.view.webContents.close({ waitForBeforeUnload: false });
  }
  viewCache.clear();
  await wait(1500);
  report.experiments.memoryAfterClosingViews = getMemoryMb();

  fs.writeFileSync(path.join(resultsDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log('STAGE0_REPORT_SAVED:', path.join(resultsDir, 'report.json'));
  console.log(JSON.stringify(report, null, 2));
}

app.whenReady().then(async () => {
  await startMockProtectedApi();
  configureThirdPartySession();

  win = new BaseWindow({
    width: 1360,
    height: 860,
    title: 'Q Stage 0 Spike · WebContentsView',
    show: !verifyMode, // Show off-screen / visible during verify? Wait: capturePage requires show:true on Windows for GPU frames!
  });
  if (verifyMode) win.showInactive();

  shellView = new WebContentsView({
    webPreferences: {
      preload: path.join(spikeDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.contentView.addChildView(shellView);
  const resizeShell = () => {
    const b = win.getContentBounds();
    shellView.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
    if (overlayView && win.contentView.children.includes(overlayView)) {
      overlayView.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
    }
  };
  resizeShell();
  win.on('resize', resizeShell);

  overlayView = new WebContentsView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  overlayView.setBackgroundColor('#00000000');
  overlayView.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') {
      event.preventDefault();
      overlayView.setVisible(false);
      if (win.contentView.children.includes(overlayView)) win.contentView.removeChildView(overlayView);
      shellView?.webContents.send('spike:shortcut', { key: 'Escape', from: 'NativeOverlay' });
    }
  });
  ipcMain.handle('spike:set-bounds', (event, rect) => {
    assertTrustedIpc(event);
    currentBounds = rect;
    const entry = getActiveEntry();
    entry.view.setBounds(currentBounds);
    return true;
  });

  ipcMain.handle('spike:load-url', async (event, url) => {
    assertTrustedIpc(event);
    if (!isAllowedNavigationUrl(url)) return { blocked: true };
    const entry = attachActiveView();
    return loadUrlWithTimeout(entry.view.webContents, url);
  });

  ipcMain.handle('spike:switch-course', async (event, { courseId, mode, defaultUrl }) => {
    assertTrustedIpc(event);
    const prevId = activeCourseId;
    if (mode === 'destroy' && prevId !== courseId && viewCache.has(prevId)) {
      const old = viewCache.get(prevId);
      if (win.contentView.children.includes(old.view)) win.contentView.removeChildView(old.view);
      old.view.webContents.close({ waitForBeforeUnload: false });
      viewCache.delete(prevId);
    }
    const existed = viewCache.has(courseId);
    activeCourseId = courseId;
    const entry = attachActiveView();
    if (!existed && defaultUrl && isAllowedNavigationUrl(defaultUrl)) {
      entry.view.webContents.loadURL(defaultUrl).catch(() => {});
    }
    return { courseId, reusedFromCache: existed, url: entry.view.webContents.getURL() };
  });

  ipcMain.handle('spike:set-focus-css', async (event, enabled) => {
    assertTrustedIpc(event);
    focusCssEnabled = Boolean(enabled);
    const entry = getActiveEntry();
    if (focusCssEnabled && /bilibili\.com/i.test(entry.view.webContents.getURL())) {
      entry.cssKey = await entry.view.webContents.insertCSS(BILIBILI_PURE_CSS);
    } else if (!focusCssEnabled && entry.cssKey) {
      await entry.view.webContents.removeInsertedCSS(entry.cssKey).catch(() => {});
      entry.cssKey = null;
    }
    return { focusCssEnabled };
  });

  ipcMain.handle('spike:set-overlay', async (event, { mode, open }) => {
    assertTrustedIpc(event);
    const entry = getActiveEntry();
    if (mode === 'snapshot') {
      if (open) {
        const img = await entry.view.webContents.capturePage();
        entry.view.setVisible(false);
        return { dataUrl: img.toDataURL() };
      }
      entry.view.setVisible(true);
      return { restored: true };
    }
    if (mode === 'native-overlay') {
      if (open) {
        const b = win.getContentBounds();
        overlayView.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
        if (!win.contentView.children.includes(overlayView)) win.contentView.addChildView(overlayView);
        overlayView.setVisible(true);
      } else {
        overlayView.setVisible(false);
        if (win.contentView.children.includes(overlayView)) win.contentView.removeChildView(overlayView);
      }
      return { open };
    }
    return {};
  });

  ipcMain.handle('spike:capture-web', async (event) => {
    assertTrustedIpc(event);
    const entry = getActiveEntry();
    const img = await entry.view.webContents.capturePage();
    const size = img.getSize();
    return { dataUrl: img.toDataURL(), width: size.width, height: size.height };
  });

  ipcMain.handle('spike:get-metrics', (event) => {
    assertTrustedIpc(event);
    return {
      scaleFactor: screen.getPrimaryDisplay().scaleFactor,
      bounds: currentBounds,
      memory: getMemoryMb(),
      cachedViews: viewCache.size,
    };
  });

  await overlayView.webContents.loadFile(path.join(spikeDir, 'overlay.html'));
  await shellView.webContents.loadFile(path.join(spikeDir, 'shell.html'));

  if (verifyMode) {
    try {
      await runAutomatedVerification();
    } catch (err) {
      console.error('VERIFY_FAILED:', err);
      process.exitCode = 1;
    } finally {
      mockServer?.close();
      app.quit();
    }
  } else {
    attachActiveView();
    getActiveEntry().view.webContents.loadURL('https://www.bilibili.com/').catch(() => {});
  }
});

app.on('window-all-closed', () => {
  mockServer?.close();
  app.quit();
});
