'use strict';

const { withTimeout } = require('./withTimeout.cjs');
const { isViewUsable } = require('./webFrames.cjs');

/**
 * Explicit security, lifecycle, and privacy boundaries for the CDP screenshot fallback.
 * Used ONLY when Electron's native `webContents.capturePage()` fails or returns an empty frame
 * (e.g. Windows DWM/Viz display surface temporarily unavailable).
 */
const CDP_SCREENSHOT_POLICY = Object.freeze({
  primaryMethod: 'webContents.capturePage',
  fallbackMethod: 'Page.captureScreenshot',
  protocolVersion: '1.3',
  captureBeyondViewport: false,
  captureTimeoutMs: 1500,
  cdpTimeoutMs: 2000,
  memoryOnly: true,
  poolOwnedOnly: true,
  disallowWhenDebuggerPreAttached: true,
});

function createWebCapture(pool) {
  /** Tracks debuggers exclusively attached by this manager so we never hijack or leak CDP sessions */
  const ownedDebuggers = new WeakSet();
  let ownedDebuggerCount = 0;
  let cdpFallbackCount = 0;

  function detachOwnedDebugger(wc) {
    if (!wc || !ownedDebuggers.has(wc)) return;
    ownedDebuggers.delete(wc);
    ownedDebuggerCount = Math.max(0, ownedDebuggerCount - 1);
    try {
      if (!wc.isDestroyed() && wc.debugger.isAttached()) {
        wc.debugger.detach();
      }
    } catch {
      // Ignore detach errors if webContents already closed
    }
  }

  async function captureViewPngDataUrl(entry) {
    if (!entry || pool.get(entry.key) !== entry || !isViewUsable(entry)) return null;
    const wc = entry.view.webContents;
    try {
      const img = await withTimeout(wc.capturePage(), CDP_SCREENSHOT_POLICY.captureTimeoutMs, null);
      if (img && !img.isEmpty()) return img.toDataURL();
    } catch {
      // Fall through to strictly scoped CDP Page.captureScreenshot when DWM/Viz surface is unavailable
    }

    if (wc.isDestroyed()) return null;
    if (CDP_SCREENSHOT_POLICY.disallowWhenDebuggerPreAttached && wc.debugger.isAttached()) {
      return null;
    }

    let attachedHere = false;
    try {
      wc.debugger.attach(CDP_SCREENSHOT_POLICY.protocolVersion);
      attachedHere = true;
      ownedDebuggers.add(wc);
      ownedDebuggerCount++;
      cdpFallbackCount++;
      const res = await withTimeout(
        wc.debugger.sendCommand(CDP_SCREENSHOT_POLICY.fallbackMethod, {
          format: 'png',
          captureBeyondViewport: CDP_SCREENSHOT_POLICY.captureBeyondViewport,
        }),
        CDP_SCREENSHOT_POLICY.cdpTimeoutMs,
        null,
      );
      if (res && typeof res.data === 'string' && res.data.length > 0) {
        return `data:image/png;base64,${res.data}`;
      }
    } catch {
      return null;
    } finally {
      if (attachedHere) {
        detachOwnedDebugger(wc);
      }
    }
    return null;
  }

  return {
    captureViewPngDataUrl,
    detachOwnedDebugger,
    diagnostics: () => ({ ownedDebuggerCount, cdpFallbackCount, cdpPolicy: CDP_SCREENSHOT_POLICY }),
  };
}

module.exports = { createWebCapture, CDP_SCREENSHOT_POLICY };
