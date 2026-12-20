'use strict';

const firstLineWallMs = Date.now();
const firstLineProcessMs = process.uptime() * 1000;
const firstLinePerfMs = globalThis.performance.now();

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { performance } = require('node:perf_hooks');
const { app, BaseWindow, WebContentsView, clipboard, dialog, ipcMain, session, shell } = require('electron');
const {
  LOOPBACK_PROXY_BYPASS_RULES,
  assertTrustedIpcSender,
  deriveStableLoopbackPort,
  evaluateDesktopTokenInjection,
  isAllowedExternalUrl,
  isExternalAppProtocolUrl,
  isBlockedThirdPartyUrl,
  isTrustedShellOrigin,
  isTrustedShellSubframeUrl,
  stripHeaderCaseInsensitive,
} = require('./security.cjs');
const { registerStudyWebIpc } = require('./studyWebIpc.cjs');
const { createStudyWebManager } = require('./studyWebManager.cjs');

const startEpoch = firstLinePerfMs;
const mainEntryWallMs = firstLineWallMs;
const spawnEpochWallMs = process.env.MLW_SPAWN_EPOCH_MS ? Number(process.env.MLW_SPAWN_EPOCH_MS) : null;
const bootTimings = {
  spawnToMainEntryMs: Number.isFinite(spawnEpochWallMs) ? Math.max(0, mainEntryWallMs - spawnEpochWallMs) : null,
  nodeProcessToMainEntryMs: Math.round(firstLineProcessMs),
  mainRequireGraphMs: Math.round(performance.now() - firstLinePerfMs),
};

const projectRoot = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
const appVersion = pkg.version || '0.1.0';
const verifyDesktopSecurity = process.argv.includes('--verify-stage1');
const measureAndExit = process.argv.includes('--measure-boot');
const logBootMetrics = process.env.MLW_BOOT_PROFILE === '1';

// Ensure local Fastify loopback ALWAYS connects DIRECT even when system proxy is enabled
app.commandLine.appendSwitch('proxy-bypass-list', LOOPBACK_PROXY_BYPASS_RULES);

// Separate Electron Chromium profile cache from Q's workspace data/
const customElectronUserData = process.env.MLW_ELECTRON_USER_DATA;
if (customElectronUserData) {
  app.setPath('userData', path.resolve(customElectronUserData));
} else {
  app.setPath('userData', path.join(app.getPath('appData'), 'Q-Learning-Workspace-Desktop'));
}

const defaultDataDirectory = path.join(projectRoot, 'data');
const dataDirectory = process.env.MLW_DATA_DIR
  ? path.resolve(process.env.MLW_DATA_DIR)
  : defaultDataDirectory;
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
let dataDirectoryLock = null;
let trustedOrigin = '';
let desktopToken = '';
let shuttingDown = false;
let trustedSessionRef = null;
let webSessionRef = null;
let studyWebManager = null;

const securityAuditLog = [];
const blockedThirdPartyRequests = [];
const tokenRejectionAuditLog = [];
const redirectedRequestIds = new Set();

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
  if (exitCode === 0 && shellView && !shellView.webContents.isDestroyed() && !shellView.webContents.isCrashed()) {
    try {
      let timeout;
      const flush = shellView.webContents.executeJavaScript(`(async()=>{
        const detail=[];
        window.dispatchEvent(new CustomEvent('q-before-close',{detail}));
        await Promise.all(detail);
      })()`);
      try {
        await Promise.race([flush, new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Canvas flush timed out')), 20000);
        })]);
      } finally { clearTimeout(timeout); }
    } catch {
      if (dialog.showMessageBoxSync({type:'warning',message:'画布保存未完成，仍要退出吗？',buttons:['返回','退出'],defaultId:0,cancelId:0}) !== 1) {
        shuttingDown=false;
        return;
      }
    }
  }
  try {
    // Only signal teardown after the close decision. A timed-out flush may
    // still resolve later, after the user chose to stay in the workspace.
    if (shellView && !shellView.webContents.isDestroyed() && !shellView.webContents.isCrashed()) {
      let timeout;
      try {
        await Promise.race([
          shellView.webContents.executeJavaScript("window.dispatchEvent(new Event('q-will-exit'))").catch(() => undefined),
          new Promise(resolve => { timeout = setTimeout(resolve, 250); }),
        ]);
      } finally { clearTimeout(timeout); }
    }
    if (studyWebManager) {
      await studyWebManager.releaseAll({ clearCheckpoints: true }).catch(() => undefined);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
      mainWindow = null;
      shellView = null;
    }
    if (fastifyApp) {
      const appToClose = fastifyApp;
      fastifyApp = null;
      appToClose.server?.closeAllConnections?.();
      await Promise.race([
        appToClose.close().catch(() => undefined),
        new Promise((resolveTimeout) => setTimeout(resolveTimeout, 2000)),
      ]);
    }
  } finally {
    if (dataDirectoryLock) {
      await dataDirectoryLock.release().catch(() => undefined);
      dataDirectoryLock = null;
    }
  }
  if (typeof exitCode === 'number') {
    app.exit(exitCode);
  }
}

process.once('SIGINT', () => { void shutdownGracefully(0); });
process.once('SIGTERM', () => { void shutdownGracefully(0); });

function configureTrustedSession() {
  if (trustedSessionRef) return trustedSessionRef;
  const trustedSession = session.fromPartition('q-trusted-shell');
  trustedSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  trustedSession.setPermissionCheckHandler(() => false);

  // Track any redirected request IDs so redirected hops can NEVER carry X-MLW-Token
  trustedSession.webRequest.onBeforeRedirect((details) => {
    redirectedRequestIds.add(details.id);
    if (redirectedRequestIds.size > 512) {
      const oldest = redirectedRequestIds.values().next().value;
      if (oldest !== undefined) redirectedRequestIds.delete(oldest);
    }
  });
  trustedSession.webRequest.onCompleted((details) => {
    redirectedRequestIds.delete(details.id);
  });
  trustedSession.webRequest.onErrorOccurred((details) => {
    redirectedRequestIds.delete(details.id);
  });

  // Global hook across ALL URLs in trustedSession:
  // 1) Always strip any incoming X-MLW-Token header (prevents header carry-over across redirects or spoofing)
  // 2) Inject X-MLW-Token ONLY when every strict origin/frame/initiator/path/redirect check passes
  trustedSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const cleanHeaders = stripHeaderCaseInsensitive(details.requestHeaders, 'x-mlw-token');
    const wc = shellView && !shellView.webContents.isDestroyed() ? shellView.webContents : null;
    const decision = evaluateDesktopTokenInjection(details, {
      trustedOrigin,
      desktopToken,
      shellWebContentsId: wc ? wc.id : null,
      shellMainFrame: wc ? wc.mainFrame : null,
      shellCurrentUrl: wc ? wc.getURL() : '',
      wasRedirected: redirectedRequestIds.has(details.id),
    });

    if (decision.inject) {
      callback({
        requestHeaders: {
          ...cleanHeaders,
          'X-MLW-Token': desktopToken,
        },
      });
      return;
    }

    if (
      details.url.includes('/api/')
      || redirectedRequestIds.has(details.id)
      || Object.keys(details.requestHeaders || {}).some((k) => k.toLowerCase() === 'x-mlw-token')
    ) {
      tokenRejectionAuditLog.push({
        url: details.url,
        reason: decision.reason,
        resourceType: details.resourceType,
        initiatorOrigin: details.initiatorOrigin ?? null,
        at: Date.now(),
      });
      if (tokenRejectionAuditLog.length > 200) tokenRejectionAuditLog.shift();
    }

    callback({ requestHeaders: cleanHeaders });
  });

  trustedSessionRef = trustedSession;
  return trustedSession;
}

/**
 * Lazily initializes the isolated third-party web partition (persist:q-study-web)
 * AFTER the Q workbench is interactive, keeping cold start focused on Q core.
 */
function ensureThirdPartyWebSession() {
  if (webSessionRef) return webSessionRef;
  const webSession = session.fromPartition('persist:q-study-web');
  const cleanUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + process.versions.chrome + ' Safari/537.36';
  webSession.setUserAgent(cleanUa);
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
  webSessionRef = webSession;
  return webSession;
}

function registerTrustedIpc() {
  ipcMain.handle('q:open-external', async (event, rawUrl) => {
    assertTrustedIpcSender(event, shellView?.webContents, trustedOrigin);
    if (typeof rawUrl !== 'string' || !isAllowedExternalUrl(rawUrl)) return false;
    try {
      await shell.openExternal(rawUrl);
      return true;
    } catch (err) {
      console.error('OPEN_EXTERNAL_FAILED:', err);
      return false;
    }
  });

  ipcMain.handle('q:copy-text', async (event, text) => {
    assertTrustedIpcSender(event, shellView?.webContents, trustedOrigin);
    if (typeof text !== 'string' || text.length > 65536) return false;
    clipboard.writeText(text);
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

  ipcMain.handle('q:window-close', (event) => {
    assertTrustedIpcSender(event, shellView?.webContents, trustedOrigin);
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    mainWindow.close();
    return true;
  });

  studyWebManager = createStudyWebManager({
    getMainWindow: () => mainWindow,
    getShellView: () => shellView,
    getWebSession: () => ensureThirdPartyWebSession(),
    onEvent: (payload) => {
      if (shellView && !shellView.webContents.isDestroyed()) {
        shellView.webContents.send('q:study-web-event', payload);
      }
    },
  });

  registerStudyWebIpc(ipcMain, studyWebManager, () => shellView?.webContents, () => trustedOrigin);
}

function prepareShellWindow(trustedSession) {
  const tWin0 = performance.now();
  mainWindow = new BaseWindow({
    width: 1380,
    height: 880,
    minWidth: 960,
    minHeight: 640,
    title: 'Q Learning Workspace',
    show: false,
  });
  if (verifyDesktopSecurity) {
    // Ensure Windows DWM creates a captureable display surface during verification
    mainWindow.showInactive();
  }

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
  mainWindow.on('close', (event) => {
    event.preventDefault();
    void shutdownGracefully(0);
  });
  mainWindow.on('resize', () => {
    resizeShell();
    studyWebManager?.handleWindowResize();
  });

  // Strict trusted shell navigation lockdown:
  // Main frame may NEVER navigate or redirect away from trustedOrigin.
  // Same-frame clicks to allowlisted desktop app protocols (obsidian:, vscode:)
  // are delegated to the OS instead of silently dropped.
  let lastExternalAppLaunch = { url: '', at: 0 };
  const openExternalAppOnce = (url) => {
    if (!isExternalAppProtocolUrl(url)) return;
    const now = Date.now();
    if (lastExternalAppLaunch.url === url && now - lastExternalAppLaunch.at < 500) return;
    lastExternalAppLaunch = { url, at: now };
    void shell.openExternal(url).catch((err) => {
      console.error('OPEN_EXTERNAL_FAILED:', err);
    });
  };
  shellView.webContents.on('will-navigate', (event, url) => {
    if (isTrustedShellOrigin(url, trustedOrigin)) return;
    event.preventDefault();
    openExternalAppOnce(url);
  });
  shellView.webContents.on('will-redirect', (event, url) => {
    if (isTrustedShellOrigin(url, trustedOrigin)) return;
    event.preventDefault();
  });
  // Subframes inside trusted shell may ONLY load /plugin-runtime or about:blank.
  shellView.webContents.on('will-frame-navigate', (details) => {
    if (details.isMainFrame) {
      if (!isTrustedShellOrigin(details.url, trustedOrigin)) {
        details.preventDefault();
        openExternalAppOnce(details.url);
      }
      return;
    }
    if (!isTrustedShellSubframeUrl(details.url, trustedOrigin)) {
      details.preventDefault();
    }
  });
  shellView.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url).catch((err) => {
        console.error('OPEN_EXTERNAL_FAILED:', err);
      });
    }
    return { action: 'deny' };
  });
  shellView.webContents.on('render-process-gone', (_event, details) => {
    console.error('SHELL_RENDER_PROCESS_GONE:', details);
    try {
      const logLine = `${new Date().toISOString()} reason=${details.reason} exitCode=${details.exitCode}\n`;
      fs.appendFileSync(path.join(app.getPath('userData'), 'shell-crash.log'), logLine, 'utf8');
    } catch {
      // Ignore crash log write errors
    }
    if (shuttingDown || verifyDesktopSecurity) return;
    // Hide native web views so they don't float over an empty/reloading shell
    if (studyWebManager) {
      void studyWebManager.hide({ pauseVideo: true }).catch(() => undefined);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      const choice = dialog.showMessageBoxSync(mainWindow, {
        type: 'error',
        title: 'Q Learning Workspace 页面意外崩溃',
        message: `主界面渲染进程已退出（原因：${details.reason}，退出码：${details.exitCode}）。`,
        buttons: ['重新加载界面', '退出'],
        defaultId: 0,
        cancelId: 1,
      });
      if (choice === 0 && shellView && !shellView.webContents.isDestroyed()) {
        shellView.webContents.reload();
      } else {
        void shutdownGracefully(1);
      }
    }
  });

  bootTimings.prepareWindowViewMs = Math.round(performance.now() - tWin0);
}

async function bootBackend() {
  const indexHtml = path.join(staticDirectory, 'index.html');
  if (!fs.existsSync(indexHtml)) {
    throw new Error('缺少前端构建产物 dist/index.html。请先运行 npm run build，或使用 npm run desktop 启动。');
  }

  const tImport0 = performance.now();
  const [{ createApp }, { acquireDataDirectoryLock, DataDirectoryLockError }, { SCHEMA_VERSION }] = await Promise.all([
    import(pathToFileURL(path.join(projectRoot, 'server', 'app.ts')).href),
    import(pathToFileURL(path.join(projectRoot, 'server', 'dataDirectoryLock.ts')).href),
    import(pathToFileURL(path.join(projectRoot, 'shared', 'workspace.ts')).href),
  ]);
  bootTimings.importServerMs = Math.round(performance.now() - tImport0);

  const configuredLegacyPort = process.env.MLW_LEGACY_PROBE_PORT ? Number(process.env.MLW_LEGACY_PROBE_PORT) : undefined;
  const legacyProbePort = configuredLegacyPort ?? (dataDirectory === defaultDataDirectory ? 5173 : undefined);

  const tLock0 = performance.now();
  try {
    dataDirectoryLock = await acquireDataDirectoryLock(dataDirectory, {
      mode: 'desktop',
      port: 0,
      appVersion,
      schemaVersion: SCHEMA_VERSION,
      legacyProbePort,
    });
  } catch (err) {
    if (err instanceof DataDirectoryLockError) {
      if (!verifyDesktopSecurity) {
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
  const tCreateApp0 = performance.now();
  fastifyApp = createApp({
    dataDirectory,
    staticDirectory,
    pdfAssetDirectory,
    desktopToken,
    runtimeMode: 'desktop',
    appVersion,
    // Progressive startup: security/auth/lock are 100% live before listen;
    // directory watchers initialize asynchronously AFTER workbench is interactive.
    deferBackgroundInit: true,
    onBackgroundServicesReady: ({ watchersMs }) => {
      bootTimings.backgroundWatchersMs = watchersMs;
      bootTimings.backgroundServicesReadyMs = Math.round(performance.now() - startEpoch);
    },
    onSecurityEvent: (evt) => {
      securityAuditLog.push({ ...evt, at: Date.now() });
      if (securityAuditLog.length > 200) securityAuditLog.shift();
    },
  });

  // Expose a verification-only redirect route ONLY when --verify-stage1 is active
  if (verifyDesktopSecurity) {
    fastifyApp.get('/api/__stage1_redirect_probe', async (request, reply) => {
      const target = request.query && typeof request.query.to === 'string' ? request.query.to : '';
      return reply.redirect(target, 302);
    });
  }

  bootTimings.createAppMs = Math.round(performance.now() - tCreateApp0);
  const tFastifyListen0 = performance.now();
  const preferredPort = deriveStableLoopbackPort(dataDirectory);
  let address;
  try {
    address = await fastifyApp.listen({ host: '127.0.0.1', port: preferredPort });
  } catch (err) {
    if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
      address = await fastifyApp.listen({ host: '127.0.0.1', port: 0 });
    } else {
      throw err;
    }
  }
  bootTimings.fastifyListenMs = Math.round(performance.now() - tFastifyListen0);
  const bound = fastifyApp.server.address();
  const actualPort = bound && typeof bound === 'object' ? bound.port : 0;
  const tUpdatePort0 = performance.now();
  await dataDirectoryLock.updatePort(actualPort);
  bootTimings.updatePortMs = Math.round(performance.now() - tUpdatePort0);
  bootTimings.listenMs = Math.round(performance.now() - tListen0);
  trustedOrigin = `http://127.0.0.1:${actualPort}`;
  bootTimings.securityAndCoreReadyMs = Math.round(performance.now() - startEpoch);
  return { address, actualPort };
}

async function waitForWorkbenchInteractive() {
  const tWait0 = performance.now();
  const domMetrics = await shellView.webContents.executeJavaScript(`new Promise((resolve) => {
    const start = performance.now();
    function check() {
      const main = document.querySelector('#workspace-main');
      const sidebar = document.querySelector('#course-sidebar');
      const bodyLen = document.body ? document.body.innerText.trim().length : 0;
      const navLinks = sidebar ? sidebar.querySelectorAll('a, button').length : 0;
      const loadingBanner = document.body && document.body.innerText.includes('正在加载工作区');
      if (main && sidebar && bodyLen > 50 && navLinks >= 2 && !loadingBanner) {
        const nav = performance.getEntriesByType('navigation')[0];
        const fcp = performance.getEntriesByName('first-contentful-paint')[0];
        const workspaceRequest = performance.getEntriesByType('resource').find((entry) => entry.name.endsWith('/api/workspace'));
        resolve({
          ready: true,
          pollWaitMs: Math.round(performance.now() - start),
          bodyTextLen: bodyLen,
          navControlsCount: navLinks,
          requestStartMs: nav ? Math.round(nav.requestStart) : null,
          responseEndMs: nav ? Math.round(nav.responseEnd) : null,
          domInteractiveMs: nav ? Math.round(nav.domInteractive) : null,
          domContentLoadedMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
          firstContentfulPaintMs: fcp ? Math.round(fcp.startTime) : null,
          workspaceRequestStartMs: workspaceRequest ? Math.round(workspaceRequest.startTime) : null,
          workspaceResponseEndMs: workspaceRequest ? Math.round(workspaceRequest.responseEnd) : null,
        });
        return;
      }
      if (performance.now() - start > 15000) {
        resolve({ ready: false, pollWaitMs: Math.round(performance.now() - start), bodyTextLen: bodyLen, navControlsCount: navLinks });
        return;
      }
      setTimeout(check, 16);
    }
    check();
  })`);
  bootTimings.workbenchHydrateWaitMs = Math.round(performance.now() - tWait0);
  bootTimings.workbenchInteractiveMs = Math.round(performance.now() - startEpoch);
  return domMetrics;
}

app.whenReady().then(async () => {
  bootTimings.whenReadyMs = Math.round(performance.now() - startEpoch);
  try {
    // Progressive startup:
    // Step 1: Configure trusted session guards & create hidden BaseWindow/WebContentsView
    //         IN PARALLEL with server module import + server.lock + Fastify listen.
    //         Security invariant: trustedOrigin & desktopToken stay empty until lock +
    //         Fastify onRequest/roots auth are live, and loadURL is ONLY called afterward.
    const trustedSession = configureTrustedSession();
    registerTrustedIpc();
    const backendPromise = bootBackend();
    prepareShellWindow(trustedSession);

    const started = await backendPromise;
    if (!started) return;

    // Show window as soon as real trusted shell begins painting (never a fake splash screen)
    const showWindowOnce = () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (bootTimings.windowFirstPaintMs === undefined) {
        if (verifyDesktopSecurity || measureAndExit) mainWindow.showInactive();
        else mainWindow.show();
        bootTimings.windowFirstPaintMs = Math.round(performance.now() - startEpoch);
      }
    };
    shellView.webContents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && bootTimings.didStartNavigationMs === undefined) {
        bootTimings.didStartNavigationMs = Math.round(performance.now() - startEpoch);
      }
    });
    shellView.webContents.once('dom-ready', () => {
      bootTimings.domReadyMs = Math.round(performance.now() - startEpoch);
      showWindowOnce();
    });
    shellView.webContents.once('did-finish-load', () => {
      bootTimings.didFinishLoadMs = Math.round(performance.now() - startEpoch);
    });

    const tLoad0 = performance.now();
    await shellView.webContents.loadURL(trustedOrigin + '/');
    bootTimings.loadUrlMs = Math.round(performance.now() - tLoad0);
    showWindowOnce();

    // Wait for real React workbench hydration & interactive controls
    const interactiveDomMetrics = await waitForWorkbenchInteractive();
    if (logBootMetrics && !measureAndExit && !verifyDesktopSecurity) {
      console.log('BOOT_TIMINGS:', JSON.stringify({
        ...bootTimings,
        totalWallToWorkbenchInteractiveMs: bootTimings.spawnToMainEntryMs !== null
          ? bootTimings.spawnToMainEntryMs + (bootTimings.workbenchInteractiveMs ?? 0)
          : null,
        interactiveDomMetrics,
      }));
    }

    // Progressive Phase 2: Start background directory watchers & lazy third-party partition
    // AFTER the workbench is already interactive for the user.
    const bgPromise = fastifyApp.startBackgroundServices();
    const webSession = ensureThirdPartyWebSession();

    if (measureAndExit) {
      await bgPromise;
      console.log('BOOT_TIMINGS:', JSON.stringify({
        ...bootTimings,
        totalWallToWorkbenchInteractiveMs: bootTimings.spawnToMainEntryMs !== null
          ? bootTimings.spawnToMainEntryMs + (bootTimings.workbenchInteractiveMs ?? 0)
          : null,
        totalWallToBackgroundReadyMs: bootTimings.spawnToMainEntryMs !== null
          ? bootTimings.spawnToMainEntryMs + (bootTimings.backgroundServicesReadyMs ?? 0)
          : null,
        interactiveDomMetrics,
      }));
      await shutdownGracefully(0);
    } else if (verifyDesktopSecurity) {
      await bgPromise;
      const { runDesktopSecurityVerification } = require('../tests/desktopSecurityVerification.cjs');
      await runDesktopSecurityVerification({
        shellView,
        trustedSession,
        webSession,
        actualPort: started.actualPort,
        interactiveDomMetrics,
        projectRoot,
        dataDirectory,
        trustedOrigin,
        desktopToken,
        appVersion,
        bootTimings,
        securityAuditLog,
        blockedThirdPartyRequests,
        tokenRejectionAuditLog,
      });
      await shutdownGracefully(0);
    } else {
      void bgPromise;
    }
  } catch (err) {
    console.error('DESKTOP_BOOT_ERROR:', err);
    if (!verifyDesktopSecurity) {
      dialog.showErrorBox('Q Learning Workspace 启动失败', err instanceof Error ? err.message : String(err));
    }
    await shutdownGracefully(1);
  }
});

app.on('before-quit', (event) => {
  if (!shuttingDown && (fastifyApp || dataDirectoryLock)) {
    event.preventDefault();
    void shutdownGracefully(0);
  }
});

app.on('window-all-closed', () => {
  void shutdownGracefully(0);
});
