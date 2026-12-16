'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { performance } = require('node:perf_hooks');
const { app, BaseWindow, WebContentsView, dialog, ipcMain, session, shell } = require('electron');
const {
  LOOPBACK_PROXY_BYPASS_RULES,
  assertTrustedIpcSender,
  isAllowedExternalUrl,
  isAllowedThirdPartyNavigationUrl,
  isBlockedThirdPartyUrl,
  isTrustedShellOrigin,
} = require('./security.cjs');

const startEpoch = performance.now();
const bootTimings = {};
const projectRoot = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
const appVersion = pkg.version || '0.1.0';
const verifyStage1 = process.argv.includes('--verify-stage1');

// Ensure local Fastify loopback ALWAYS connects DIRECT even when system proxy is enabled
app.commandLine.appendSwitch('proxy-bypass-list', LOOPBACK_PROXY_BYPASS_RULES);

// Separate Electron Chromium profile cache from Q's workspace data/
const customElectronUserData = process.env.MLW_ELECTRON_USER_DATA;
if (customElectronUserData) {
  app.setPath('userData', path.resolve(customElectronUserData));
} else {
  app.setPath('userData', path.join(app.getPath('appData'), 'Q-Learning-Workspace-Desktop'));
}

const dataDirectory = process.env.MLW_DATA_DIR
  ? path.resolve(process.env.MLW_DATA_DIR)
  : path.join(projectRoot, 'data');
const staticDirectory = path.join(projectRoot, 'dist');
const pdfAssetDirectory = path.join(projectRoot, 'node_modules', 'pdfjs-dist');

// Enforce single desktop instance unless explicitly disabled for isolated test harnesses
const singleLockGranted = process.env.MLW_SKIP_ELECTRON_SINGLE_LOCK === '1'
  ? true
  : app.requestSingleInstanceLock();

if (!singleLockGranted) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let shellView = null;
let fastifyApp = null;
let instanceLock = null;
let trustedOrigin = '';
let desktopToken = '';
let shuttingDown = false;
const securityAuditLog = [];
const blockedThirdPartyRequests = [];

function focusMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

app.on('second-instance', () => {
  focusMainWindow();
});

async function shutdownGracefully(exitCode) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    if (fastifyApp) {
      await fastifyApp.close().catch(() => undefined);
      fastifyApp = null;
    }
  } finally {
    if (instanceLock) {
      await instanceLock.release().catch(() => undefined);
      instanceLock = null;
    }
  }
  if (typeof exitCode === 'number') {
    app.exit(exitCode);
  }
}

process.once('SIGINT', () => { void shutdownGracefully(0); });
process.once('SIGTERM', () => { void shutdownGracefully(0); });

function configureSessions(origin, token) {
  // 1. Trusted Q shell session: inject X-MLW-Token strictly for shellView -> trustedOrigin/api/*
  const trustedSession = session.fromPartition('q-trusted-shell');
  trustedSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  trustedSession.setPermissionCheckHandler(() => false);
  trustedSession.webRequest.onBeforeSendHeaders(
    { urls: [`${origin}/api/*`] },
    (details, callback) => {
      if (shellView && details.webContentsId === shellView.webContents.id) {
        callback({
          requestHeaders: {
            ...details.requestHeaders,
            'X-MLW-Token': token,
          },
        });
        return;
      }
      callback({ requestHeaders: details.requestHeaders });
    },
  );

  // 2. Third-party study web session (prepared & verified in Stage 1; UI tabs land in Stage 2)
  const webSession = session.fromPartition('persist:q-study-web');
  const ALLOWED_THIRD_PARTY_PERMISSIONS = new Set(['fullscreen']);
  webSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(ALLOWED_THIRD_PARTY_PERMISSIONS.has(permission));
  });
  webSession.setPermissionCheckHandler((_wc, permission) => ALLOWED_THIRD_PARTY_PERMISSIONS.has(permission));
  webSession.on('will-download', (event) => {
    event.preventDefault();
  });
  webSession.webRequest.onBeforeRequest((details, callback) => {
    const check = isBlockedThirdPartyUrl(details.url);
    if (check.blocked) {
      blockedThirdPartyRequests.push({
        url: details.url,
        resourceType: details.resourceType,
        reason: check.reason,
        at: Date.now(),
      });
      if (blockedThirdPartyRequests.length > 200) blockedThirdPartyRequests.shift();
      callback({ cancel: true });
      return;
    }
    callback({ cancel: false });
  });

  return { trustedSession, webSession };
}

function registerTrustedIpc() {
  ipcMain.handle('q:open-external', async (event, rawUrl) => {
    assertTrustedIpcSender(event, shellView?.webContents, trustedOrigin);
    if (typeof rawUrl !== 'string' || !isAllowedExternalUrl(rawUrl)) return false;
    await shell.openExternal(rawUrl);
    return true;
  });

  ipcMain.handle('q:runtime-info', (event) => {
    assertTrustedIpcSender(event, shellView?.webContents, trustedOrigin);
    return {
      mode: 'desktop',
      electronVersion: process.versions.electron,
      chromiumVersion: process.versions.chrome,
      nodeVersion: process.versions.node,
      appVersion,
    };
  });
}

async function bootBackend() {
  const indexHtml = path.join(staticDirectory, 'index.html');
  if (!fs.existsSync(indexHtml)) {
    throw new Error('缺少前端构建产物 dist/index.html。请先运行 npm run build，或使用 npm run desktop 启动。');
  }

  const tImport0 = performance.now();
  const [{ createApp }, { acquireInstanceLock, InstanceLockError }, { SCHEMA_VERSION }] = await Promise.all([
    import(pathToFileURL(path.join(projectRoot, 'server', 'app.ts')).href),
    import(pathToFileURL(path.join(projectRoot, 'server', 'instanceLock.ts')).href),
    import(pathToFileURL(path.join(projectRoot, 'shared', 'workspace.ts')).href),
  ]);
  bootTimings.importServerMs = Math.round(performance.now() - tImport0);

  const tLock0 = performance.now();
  try {
    instanceLock = await acquireInstanceLock(dataDirectory, {
      mode: 'desktop',
      port: 0,
      appVersion,
      schemaVersion: SCHEMA_VERSION,
    });
  } catch (err) {
    if (err instanceof InstanceLockError) {
      if (!verifyStage1) {
        dialog.showErrorBox('Q Learning Workspace 已在运行', err.message);
      } else {
        console.error('INSTANCE_LOCK_REJECTED:', err.message);
      }
      await shutdownGracefully(2);
      return null;
    }
    throw err;
  }
  bootTimings.lockMs = Math.round(performance.now() - tLock0);

  const tListen0 = performance.now();
  desktopToken = crypto.randomBytes(32).toString('hex');
  fastifyApp = createApp({
    dataDirectory,
    staticDirectory,
    pdfAssetDirectory,
    desktopToken,
    runtimeMode: 'desktop',
    appVersion,
    onSecurityEvent: (evt) => {
      securityAuditLog.push({ ...evt, at: Date.now() });
      if (securityAuditLog.length > 200) securityAuditLog.shift();
    },
  });

  const address = await fastifyApp.listen({ host: '127.0.0.1', port: 0 });
  const bound = fastifyApp.server.address();
  const actualPort = bound && typeof bound === 'object' ? bound.port : 0;
  await instanceLock.updatePort(actualPort);
  bootTimings.listenMs = Math.round(performance.now() - tListen0);
  trustedOrigin = `http://127.0.0.1:${actualPort}`;
  return { address, actualPort };
}

async function runStage1Verification(trustedSession, webSession, actualPort) {
  const outDir = process.env.MLW_STAGE1_REPORT_DIR
    ? path.resolve(process.env.MLW_STAGE1_REPORT_DIR)
    : path.join(projectRoot, 'spike', 'stage1-verify-results');
  fs.mkdirSync(outDir, { recursive: true });

  // Wait for React workspace to finish initial load
  await new Promise((r) => setTimeout(r, 1200));
  const fullAppReadyMs = Math.round(performance.now() - startEpoch);

  const shellState = await shellView.webContents.executeJavaScript(`(async () => {
    const info = await window.qDesktop.getRuntimeInfo();
    const healthRes = await fetch('/api/runtime/health');
    const health = await healthRes.json();
    const wsRes = await fetch('/api/workspace');
    const ws = await wsRes.json();
    return {
      title: document.title,
      bodyTextLen: document.body.innerText.trim().length,
      desktopMode: window.qDesktop?.mode,
      hasNodeRequire: typeof require !== 'undefined',
      runtimeInfo: info,
      healthStatus: healthRes.status,
      health,
      workspaceStatus: wsRes.status,
      courseCount: ws?.workspace?.courses?.length ?? -1,
      revision: ws?.revision ?? null,
    };
  })()`);

  // Capture real desktop UI screenshot
  const uiPng = (await shellView.webContents.capturePage()).toPNG();
  fs.writeFileSync(path.join(outDir, 'stage1_desktop_ui.png'), uiPng);

  // Proxy bypass & system proxy inheritance probe
  const loopbackProxy = await trustedSession.resolveProxy(`http://127.0.0.1:${actualPort}/api/workspace`);
  const localhostProxy = await trustedSession.resolveProxy(`http://localhost:${actualPort}/api/workspace`);
  const externalProxy = await webSession.resolveProxy('https://www.coursera.org/');
  const bilibiliProxy = await webSession.resolveProxy('https://www.bilibili.com/');

  // 3-Layer Security Proof:
  // Layer 1 (Untrusted third-party WebContentsView) -> Layer 2 (Electron webRequest log) -> Layer 3 (Fastify backend log + side-effect check)
  const untrustedView = new WebContentsView({
    webPreferences: {
      session: webSession,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
    },
  });
  untrustedView.webContents.on('will-navigate', (e, url) => {
    if (!isAllowedThirdPartyNavigationUrl(url)) e.preventDefault();
  });
  blockedThirdPartyRequests.length = 0;
  securityAuditLog.length = 0;

  await untrustedView.webContents.loadURL('https://example.com/');
  const probeUrls = [
    ['ipv4_loopback', `http://127.0.0.1:${actualPort}/api/workspace`],
    ['localhost', `http://localhost:${actualPort}/api/workspace`],
    ['ipv6_loopback', `http://[::1]:${actualPort}/api/workspace`],
    ['hex_loopback', `http://0x7f000001:${actualPort}/api/workspace`],
    ['decimal_loopback', `http://2130706433:${actualPort}/api/workspace`],
    ['ipv4_mapped_v6', `http://[::ffff:127.0.0.1]:${actualPort}/api/workspace`],
  ];
  const thirdPartyProbeResults = await untrustedView.webContents.executeJavaScript(`(async () => {
    const out = {};
    const probes = ${JSON.stringify(probeUrls)};
    for (const [name, url] of probes) {
      try {
        const r = await fetch(url);
        out[name] = { failed: false, status: r.status };
      } catch (e) {
        out[name] = { failed: true, error: String(e.message || e) };
      }
    }
    out.websocket = await new Promise((resolve) => {
      try {
        const ws = new WebSocket('ws://127.0.0.1:${actualPort}/api/watch/events');
        ws.onopen = () => { ws.close(); resolve({ failed: false }); };
        ws.onerror = () => resolve({ failed: true });
        setTimeout(() => resolve({ failed: true, timeout: true }), 1500);
      } catch (e) { resolve({ failed: true, error: String(e) }); }
    });
    out.hasQDesktop = typeof window.qDesktop !== 'undefined';
    out.hasRequire = typeof require !== 'undefined';
    return out;
  })()`);
  const electronBlockedCount = blockedThirdPartyRequests.length;
  const backendHitsFromThirdParty = securityAuditLog.length;
  untrustedView.webContents.close({ waitForBeforeUnload: false });

  // Layer 3 Direct Attack Simulation (as if DNS Rebinding bypassed Electron network layer):
  // Attempt unauthenticated PUT /api/workspace and POST /api/ai/chat directly against Fastify
  const wsBeforeRaw = fs.readFileSync(path.join(dataDirectory, 'workspace.json'), 'utf8');
  const directUnauthPut = await fetch(`${trustedOrigin}/api/workspace`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Origin: trustedOrigin,
    },
    body: JSON.stringify({ revision: shellState.revision, workspace: {} }),
  });
  const directWrongTokenPut = await fetch(`${trustedOrigin}/api/workspace`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Origin: trustedOrigin,
      'X-MLW-Token': '0'.repeat(64),
    },
    body: JSON.stringify({ revision: shellState.revision, workspace: {} }),
  });
  const directUnauthAi = await fetch(`${trustedOrigin}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: trustedOrigin,
    },
    body: JSON.stringify({ provider: 'chatgpt', messages: [{ role: 'user', content: 'hi' }] }),
  });
  const wsAfterRaw = fs.readFileSync(path.join(dataDirectory, 'workspace.json'), 'utf8');

  // Duplicate backend instance lock proof (in-process attempt against same dataDirectory)
  const { acquireInstanceLock, InstanceLockError } = await import(pathToFileURL(path.join(projectRoot, 'server', 'instanceLock.ts')).href);
  let duplicateRejected = false;
  let duplicateMessage = '';
  try {
    const dup = await acquireInstanceLock(dataDirectory, { mode: 'web', port: 5173, appVersion, schemaVersion: 1 });
    await dup.release();
  } catch (err) {
    if (err instanceof InstanceLockError) {
      duplicateRejected = true;
      duplicateMessage = err.message;
    }
  }

  // DPAPI backward-compatibility verification inside Electron runtime (isolated synthetic + real copied data/ai check)
  const { transformKey } = await import(pathToFileURL(path.join(projectRoot, 'server', 'windowsSecrets.ts')).href);
  let dpapiRoundtripOk = false;
  let dpapiExistingCopyChecked = false;
  let dpapiExistingCopyStatus = null;
  if (process.platform === 'win32') {
    const sampleSecret = 'q-stage1-dpapi-verify-' + Date.now();
    const cipher = await transformKey(sampleSecret, 'protect');
    const plain = await transformKey(cipher, 'unprotect');
    dpapiRoundtripOk = plain === sampleSecret;

    // Verify real copied DPAPI credentials (data/ai/chatgpt/chatgpt-auth.json) via authenticated /api/ai/status (no plaintext exposed)
    const copiedAuth = [
      path.join(dataDirectory, 'ai', 'chatgpt', 'chatgpt-auth.json'),
      path.join(dataDirectory, 'ai', 'chatgpt-auth.json'),
    ].find((p) => fs.existsSync(p));
    if (copiedAuth) {
      dpapiExistingCopyChecked = true;
      const aiStatusRes = await fetch(`${trustedOrigin}/api/ai/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: trustedOrigin,
          'X-MLW-Token': desktopToken,
        },
        body: JSON.stringify({ provider: 'chatgpt' }),
      });
      if (aiStatusRes.ok) {
        const payload = await aiStatusRes.json();
        dpapiExistingCopyStatus = payload?.status ?? 'unknown';
      } else {
        dpapiExistingCopyStatus = `http_${aiStatusRes.status}`;
      }
    }
  }

  // Memory snapshot
  const metrics = app.getAppMetrics();
  let totalKb = 0;
  const byType = {};
  for (const m of metrics) {
    const kb = m.memory?.workingSetSize ?? 0;
    totalKb += kb;
    byType[m.type] = Math.round(((byType[m.type] ?? 0) + kb / 1024) * 10) / 10;
  }

  const report = {
    timestamp: new Date().toISOString(),
    environment: {
      platform: process.platform,
      arch: process.arch,
      electronVersion: process.versions.electron,
      chromiumVersion: process.versions.chrome,
      nodeVersion: process.versions.node,
      appVersion,
    },
    timings: {
      ...bootTimings,
      fullAppColdStartToInteractiveMs: fullAppReadyMs,
    },
    shellState,
    proxyChecks: {
      loopback127: loopbackProxy,
      localhost: localhostProxy,
      externalCoursera: externalProxy,
      externalBilibili: bilibiliProxy,
      loopbackDirectVerified: loopbackProxy.trim() === 'DIRECT' && localhostProxy.trim() === 'DIRECT',
    },
    threeLayerSecurityProof: {
      layer1_thirdPartyProbeResults: thirdPartyProbeResults,
      layer2_electronBlockedCount: electronBlockedCount,
      layer2_electronBlockedSamples: blockedThirdPartyRequests.slice(0, 10),
      layer3_backendHitsFromBlockedThirdParty: backendHitsFromThirdParty,
      layer3_directUnauthPutStatus: directUnauthPut.status,
      layer3_directWrongTokenPutStatus: directWrongTokenPut.status,
      layer3_directUnauthAiStatus: directUnauthAi.status,
      layer3_backendAuthRejectionAuditCount: securityAuditLog.filter((e) => e.kind === 'auth_rejected').length,
      layer3_workspaceFileUnchanged: wsBeforeRaw === wsAfterRaw,
    },
    instanceLockProof: {
      lockFileExists: fs.existsSync(path.join(dataDirectory, 'server.lock')),
      duplicateRejected,
      duplicateMessage,
    },
    dpapiProof: {
      roundtripOk: dpapiRoundtripOk,
      existingCopyChecked: dpapiExistingCopyChecked,
      existingCopyStatus: dpapiExistingCopyStatus,
    },
    memoryIdleAppMb: {
      totalMb: Math.round((totalKb / 1024) * 10) / 10,
      processCount: metrics.length,
      byType,
    },
  };

  const reportPath = path.join(outDir, 'stage1_report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log('STAGE1_VERIFY_REPORT:', reportPath);
  console.log(JSON.stringify(report, null, 2));
}

app.whenReady().then(async () => {
  bootTimings.whenReadyMs = Math.round(performance.now() - startEpoch);
  try {
    const started = await bootBackend();
    if (!started) return;

    const { trustedSession, webSession } = configureSessions(trustedOrigin, desktopToken);
    registerTrustedIpc();

    mainWindow = new BaseWindow({
      width: 1380,
      height: 880,
      minWidth: 960,
      minHeight: 640,
      title: 'Q Learning Workspace',
      show: !verifyStage1,
    });
    if (verifyStage1) mainWindow.showInactive();

    shellView = new WebContentsView({
      webPreferences: {
        session: trustedSession,
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
      },
    });
    mainWindow.contentView.addChildView(shellView);
    const resizeShell = () => {
      if (!mainWindow || !shellView) return;
      const b = mainWindow.getContentBounds();
      shellView.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
    };
    resizeShell();
    mainWindow.on('resize', resizeShell);

    // Protect trusted shell from ever navigating away to untrusted external URLs
    shellView.webContents.on('will-navigate', (event, url) => {
      if (isTrustedShellOrigin(url, trustedOrigin)) return;
      event.preventDefault();
      if (isAllowedExternalUrl(url)) {
        void shell.openExternal(url);
      }
    });
    shellView.webContents.setWindowOpenHandler(({ url }) => {
      if (isAllowedExternalUrl(url)) {
        void shell.openExternal(url);
      }
      return { action: 'deny' };
    });

    const tLoad0 = performance.now();
    await shellView.webContents.loadURL(trustedOrigin + '/');
    bootTimings.loadUrlMs = Math.round(performance.now() - tLoad0);

    if (verifyStage1) {
      await runStage1Verification(trustedSession, webSession, started.actualPort);
      await shutdownGracefully(0);
    }
  } catch (err) {
    console.error('DESKTOP_BOOT_ERROR:', err);
    if (!verifyStage1) {
      dialog.showErrorBox('Q Learning Workspace 启动失败', err instanceof Error ? err.message : String(err));
    }
    await shutdownGracefully(1);
  }
});

app.on('before-quit', (event) => {
  if (!shuttingDown && (fastifyApp || instanceLock)) {
    event.preventDefault();
    void shutdownGracefully(0);
  }
});

app.on('window-all-closed', () => {
  void shutdownGracefully(0);
});
