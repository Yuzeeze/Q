'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, WebContentsView } = require('electron');
const { isAllowedThirdPartyNavigationUrl } = require('../electron/security.cjs');

async function runDesktopSecurityVerification(context) {
  const {
    shellView,
    trustedSession,
    webSession,
    actualPort,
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
  } = context;

  const outDir = process.env.MLW_STAGE1_REPORT_DIR
    ? path.resolve(process.env.MLW_STAGE1_REPORT_DIR)
    : path.join(projectRoot, 'spike', 'stage1-verify-results');
  fs.mkdirSync(outDir, { recursive: true });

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

  // Capture real desktop UI screenshot (wait briefly if compositor surface is still presenting)
  let uiPng = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const img = await shellView.webContents.capturePage();
      if (!img.isEmpty()) {
        uiPng = img.toPNG();
        break;
      }
    } catch {
      // Display surface may still be initializing immediately after showInactive()
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  if (uiPng) {
    fs.writeFileSync(path.join(outDir, 'stage1_desktop_ui.png'), uiPng);
  }

  // Proxy bypass & system proxy inheritance probe
  const loopbackProxy = await trustedSession.resolveProxy(`http://127.0.0.1:${actualPort}/api/workspace`);
  const localhostProxy = await trustedSession.resolveProxy(`http://localhost:${actualPort}/api/workspace`);
  const externalProxy = await webSession.resolveProxy('https://www.coursera.org/');
  const bilibiliProxy = await webSession.resolveProxy('https://www.bilibili.com/');

  // Stage 1.1 Proof A: Redirect token leak check (trustedOrigin /api -> external HTTP receiver)
  let externalReceivedToken = null;
  let externalHitCount = 0;
  const sinkServer = http.createServer((req, res) => {
    externalHitCount++;
    externalReceivedToken = req.headers['x-mlw-token'] || null;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Connection', 'close');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ receivedToken: externalReceivedToken }));
  });
  await new Promise((resolveListen) => sinkServer.listen(0, '127.0.0.1', resolveListen));
  const sinkPort = sinkServer.address().port;
  const sinkUrl = `http://127.0.0.1:${sinkPort}/leak-check`;
  const redirectProbeResult = await shellView.webContents.executeJavaScript(`(async () => {
    try {
      const r = await fetch('/api/__stage1_redirect_probe?to=' + encodeURIComponent(${JSON.stringify(sinkUrl)}), { redirect: 'follow' });
      return { status: r.status, body: await r.text().catch(() => '') };
    } catch (e) {
      return { blocked: true, error: String(e.message || e) };
    }
  })()`);
  sinkServer.closeAllConnections?.();
  await new Promise((resolveClose) => sinkServer.close(resolveClose));

  // Stage 1.1 Proof B: Subframe inside trusted shellView CANNOT obtain X-MLW-Token
  const subframeProbeResult = await shellView.webContents.executeJavaScript(`(async () => {
    const iframe = document.createElement('iframe');
    iframe.src = '/plugin-runtime';
    document.body.appendChild(iframe);
    await new Promise((r) => { iframe.onload = r; setTimeout(r, 1000); });
    const blockedNavigation = await new Promise((resolve) => {
      const extFrame = document.createElement('iframe');
      extFrame.src = 'https://example.com/';
      let settled = false;
      const done = (val) => { if (!settled) { settled = true; extFrame.remove(); resolve(val); } };
      extFrame.onload = () => {
        try { done({ loaded: true, href: extFrame.contentWindow.location.href }); }
        catch { done({ loaded: true, crossOrigin: true }); }
      };
      extFrame.onerror = () => done({ loaded: false });
      document.body.appendChild(extFrame);
      setTimeout(() => done({ loaded: false, timedOutOrBlocked: true }), 800);
    });
    iframe.remove();
    return { externalIframeAttempt: blockedNavigation };
  })()`);

  // 3-Layer Security Proof:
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

  // Layer 3 Direct Attack Simulation
  const wsBeforeRaw = fs.readFileSync(path.join(dataDirectory, 'workspace.json'), 'utf8');
  const directUnauthPut = await fetch(`${trustedOrigin}/api/workspace`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Origin: trustedOrigin },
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
    headers: { 'Content-Type': 'application/json', Origin: trustedOrigin },
    body: JSON.stringify({ provider: 'chatgpt', messages: [{ role: 'user', content: 'hi' }] }),
  });
  const wsAfterRaw = fs.readFileSync(path.join(dataDirectory, 'workspace.json'), 'utf8');

  // Duplicate backend instance lock proof
  const { acquireDataDirectoryLock, DataDirectoryLockError } = await import(pathToFileURL(path.join(projectRoot, 'server', 'dataDirectoryLock.ts')).href);
  let duplicateRejected = false;
  let duplicateMessage = '';
  try {
    const dup = await acquireDataDirectoryLock(dataDirectory, { mode: 'web', port: 5173, appVersion, schemaVersion: 1 });
    await dup.release();
  } catch (err) {
    if (err instanceof DataDirectoryLockError) {
      duplicateRejected = true;
      duplicateMessage = err.message;
    }
  }

  // DPAPI backward-compatibility verification inside Electron runtime
  const { transformKey } = await import(pathToFileURL(path.join(projectRoot, 'server', 'windowsSecrets.ts')).href);
  let dpapiRoundtripOk = false;
  let dpapiExistingCopyChecked = false;
  let dpapiExistingCopyStatus = null;
  if (process.platform === 'win32') {
    const sampleSecret = 'q-stage1-dpapi-verify-' + Date.now();
    const cipher = await transformKey(sampleSecret, 'protect');
    const plain = await transformKey(cipher, 'unprotect');
    dpapiRoundtripOk = plain === sampleSecret;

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
      totalWallToWorkbenchInteractiveMs: bootTimings.spawnToMainEntryMs !== null
        ? bootTimings.spawnToMainEntryMs + (bootTimings.workbenchInteractiveMs ?? 0)
        : null,
      interactiveDomMetrics,
    },
    shellState,
    proxyChecks: {
      loopback127: loopbackProxy,
      localhost: localhostProxy,
      externalCoursera: externalProxy,
      externalBilibili: bilibiliProxy,
      loopbackDirectVerified: loopbackProxy.trim() === 'DIRECT' && localhostProxy.trim() === 'DIRECT',
    },
    tokenBoundaryProof: {
      redirectExternalHitCount: externalHitCount,
      redirectExternalReceivedToken: externalReceivedToken,
      redirectTokenLeakFree: externalReceivedToken === null,
      redirectProbeResult,
      subframeProbeResult,
      tokenRejectionAuditSamples: tokenRejectionAuditLog.slice(0, 10),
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

module.exports = { runDesktopSecurityVerification };
