'use strict';

const { WebContentsView } = require('electron');
const {
  isAllowedThirdPartyNavigationUrl,
} = require('./security.cjs');

const MAX_WEB_INSTANCES = 2;

function sanitizeBounds(bounds) {
  if (!bounds || typeof bounds !== 'object') return null;
  const x = Math.round(Number(bounds.x));
  const y = Math.round(Number(bounds.y));
  const width = Math.round(Number(bounds.width));
  const height = Math.round(Number(bounds.height));
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (width < 0 || height < 0) return null;
  return { x, y, width, height };
}

/**
 * Manages up to MAX_WEB_INSTANCES (2) isolated third-party WebContentsViews inside
 * Q's main BaseWindow for StudyStudio's StudioWebPane reading surface.
 *
 * Security invariants:
 * - Uses ONLY the isolated `persist:q-study-web` session (no preload, sandbox=true,
 *   contextIsolation=true, nodeIntegration=false, webSecurity=true, loopback/private IPs blocked).
 * - Never exposes Q IPC or X-MLW-Token to third-party pages.
 * - Cleanly tracks LRU eviction, hide/show, pause-on-hide, playback timestamp capture,
 *   HTML5 fullscreen bounds restoration, and Strategy A freeze-frame fallback.
 */
function createStudyWebManager({
  getMainWindow,
  getShellView,
  getWebSession,
  onEvent,
  maxInstances = MAX_WEB_INSTANCES,
  isAllowedUrl = isAllowedThirdPartyNavigationUrl,
}) {
  /** @type {Map<string, {
   *   key: string,
   *   view: import('electron').WebContentsView,
   *   url: string,
   *   title: string,
   *   loading: boolean,
   *   lastUsedAt: number,
   *   timestampSec: number | null,
   *   pendingSeekSec: number | null,
   * }>} */
  const pool = new Map();

  /** Lightweight per-key reading checkpoint retained in memory even after LRU eviction */
  const savedCheckpoints = new Map(); // key -> { url, title, timestampSec }

  let activeKey = null;
  let currentBounds = { x: 0, y: 0, width: 0, height: 0 };
  let visible = false;
  let frozen = false;
  let fullscreenKey = null;

  /** Serialize async lifecycle mutations (attach / hide / freezeFrame / unfreeze / releaseAll) to prevent Web A->B switch races */
  let opChain = Promise.resolve();
  function enqueue(fn) {
    const next = opChain.then(fn, fn);
    opChain = next.then(() => undefined, () => undefined);
    return next;
  }

  function emit(payload) {
    try {
      onEvent?.(payload);
    } catch {
      // Ignore event delivery errors during shutdown
    }
  }

  function isViewUsable(entry) {
    return Boolean(entry && entry.view && entry.view.webContents && !entry.view.webContents.isDestroyed());
  }

  async function probeMediaState(entry, pauseVideo = false) {
    if (!isViewUsable(entry)) {
      return { timestampSec: entry?.timestampSec ?? null, paused: true };
    }
    try {
      const scriptPromise = entry.view.webContents.executeJavaScript(`(() => {
        const videos = Array.from(document.querySelectorAll('video'));
        const active = videos.find((v) => Number.isFinite(v.duration) && v.duration > 0) || videos[0];
        if (!active) return { hasVideo: false, timestampSec: null, paused: true };
        const t = Number.isFinite(active.currentTime) ? Math.floor(active.currentTime * 10) / 10 : null;
        const wasPaused = Boolean(active.paused);
        if (${pauseVideo ? 'true' : 'false'} && !active.paused) {
          try { active.pause(); } catch {}
        }
        return { hasVideo: true, timestampSec: t, paused: Boolean(active.paused), wasPaused };
      })()`);
      // Bound media probe so hide/evict/releaseAll never stalls on a slow or mid-load third-party page
      const result = await Promise.race([
        scriptPromise,
        new Promise((resolve) => setTimeout(() => resolve(null), 350)),
      ]);
      if (result && typeof result.timestampSec === 'number' && Number.isFinite(result.timestampSec)) {
        entry.timestampSec = result.timestampSec;
      }
      return result || { hasVideo: false, timestampSec: entry.timestampSec, paused: true };
    } catch {
      return { hasVideo: false, timestampSec: entry.timestampSec, paused: true };
    }
  }

  async function applyPendingSeek(entry) {
    if (!isViewUsable(entry) || typeof entry.pendingSeekSec !== 'number' || entry.pendingSeekSec <= 0) return;
    const targetSec = entry.pendingSeekSec;
    entry.pendingSeekSec = null;
    try {
      await entry.view.webContents.executeJavaScript(`(() => {
        const target = ${JSON.stringify(targetSec)};
        const trySeek = () => {
          const videos = Array.from(document.querySelectorAll('video'));
          const active = videos.find((v) => v.readyState >= 1) || videos[0];
          if (!active) return false;
          try {
            if (Math.abs((active.currentTime || 0) - target) > 0.8) {
              active.currentTime = target;
            }
            return true;
          } catch { return false; }
        };
        if (trySeek()) return true;
        let attempts = 0;
        const timer = setInterval(() => {
          attempts++;
          if (trySeek() || attempts >= 25) clearInterval(timer);
        }, 250);
        return false;
      })()`);
    } catch {
      // Best-effort seek on third-party media pages
    }
  }

  function snapshotEntryState(entry) {
    if (!isViewUsable(entry)) {
      const saved = savedCheckpoints.get(entry?.key);
      return {
        key: entry?.key ?? '',
        url: saved?.url ?? '',
        title: saved?.title ?? '',
        loading: false,
        canGoBack: false,
        canGoForward: false,
        timestampSec: saved?.timestampSec ?? null,
        instanceCount: pool.size,
      };
    }
    const wc = entry.view.webContents;
    const url = wc.getURL() || entry.url;
    const title = wc.getTitle() || entry.title;
    entry.url = url;
    entry.title = title;
    savedCheckpoints.set(entry.key, {
      url,
      title,
      timestampSec: entry.timestampSec,
    });
    return {
      key: entry.key,
      url,
      title,
      loading: entry.loading,
      canGoBack: wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack(),
      canGoForward: wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward(),
      timestampSec: entry.timestampSec,
      instanceCount: pool.size,
    };
  }

  function destroyEntry(key) {
    const entry = pool.get(key);
    if (!entry) return;
    pool.delete(key);
    if (activeKey === key) activeKey = null;
    if (fullscreenKey === key) fullscreenKey = null;

    const win = getMainWindow();
    if (win && !win.isDestroyed() && win.contentView.children.includes(entry.view)) {
      try {
        win.contentView.removeChildView(entry.view);
      } catch {
        // Ignore removal errors if already detached
      }
    }
    if (isViewUsable(entry)) {
      try {
        entry.view.webContents.close({ waitForBeforeUnload: false });
      } catch {
        // Ignore close errors
      }
    }
  }

  async function evictLruIfNeeded(excludeKey) {
    while (pool.size >= maxInstances) {
      let oldestKey = null;
      let oldestTime = Infinity;
      for (const [k, item] of pool.entries()) {
        if (k === excludeKey) continue;
        if (item.lastUsedAt < oldestTime) {
          oldestTime = item.lastUsedAt;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const victim = pool.get(oldestKey);
      if (victim) {
        await probeMediaState(victim, true);
        snapshotEntryState(victim);
      }
      destroyEntry(oldestKey);
    }
  }

  function syncActiveBounds() {
    if (!activeKey) return;
    const entry = pool.get(activeKey);
    const win = getMainWindow();
    if (!entry || !isViewUsable(entry) || !win || win.isDestroyed()) return;

    if (fullscreenKey === activeKey) {
      const b = win.getContentBounds();
      entry.view.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
      entry.view.setVisible(true);
      return;
    }

    const shouldShow = visible && !frozen && currentBounds.width > 10 && currentBounds.height > 10;
    if (shouldShow) {
      if (!win.contentView.children.includes(entry.view)) {
        win.contentView.addChildView(entry.view);
      }
      entry.view.setBounds(currentBounds);
      entry.view.setVisible(true);
    } else {
      entry.view.setVisible(false);
    }
  }

  function createEntry(key, initialUrl) {
    const webSession = getWebSession();
    const view = new WebContentsView({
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

    const entry = {
      key,
      view,
      url: initialUrl,
      title: '',
      loading: true,
      lastUsedAt: Date.now(),
      timestampSec: null,
      pendingSeekSec: null,
    };

    const wc = view.webContents;

    // Navigation & redirect security boundary (reusing Stage 1 security.cjs)
    wc.on('will-navigate', (event, url) => {
      if (!isAllowedUrl(url)) {
        event.preventDefault();
      }
    });
    wc.on('will-redirect', (event, url) => {
      if (!isAllowedUrl(url)) {
        event.preventDefault();
      }
    });
    wc.setWindowOpenHandler(({ url }) => {
      if (isAllowedUrl(url)) {
        wc.loadURL(url).catch(() => undefined);
      }
      return { action: 'deny' };
    });

    // Forward global LearningSpace shortcuts (Ctrl+K, non-fullscreen Esc) to shellView
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const shellView = getShellView();
      if (!shellView || shellView.webContents.isDestroyed()) return;
      if ((input.control || input.meta) && !input.alt && input.key.toLowerCase() === 'k') {
        event.preventDefault();
        shellView.webContents.focus();
        emit({ type: 'shortcut', key: 'Ctrl+K', viewKey: key });
      } else if (input.key === 'Escape' && fullscreenKey !== key) {
        emit({ type: 'shortcut', key: 'Escape', viewKey: key });
      }
    });

    // HTML5 Fullscreen lifecycle inside BaseWindow + WebContentsView (proven in Stage 0)
    wc.on('enter-html-full-screen', () => {
      const win = getMainWindow();
      if (!win || win.isDestroyed()) return;
      fullscreenKey = key;
      if (!win.isFullScreen()) win.setFullScreen(true);
      if (win.contentView.children.includes(view)) {
        win.contentView.removeChildView(view);
      }
      win.contentView.addChildView(view);
      syncActiveBounds();
      setTimeout(syncActiveBounds, 60);
      emit({ type: 'fullscreen', key, active: true });
    });

    wc.on('leave-html-full-screen', () => {
      const win = getMainWindow();
      if (fullscreenKey === key) fullscreenKey = null;
      if (win && !win.isDestroyed() && win.isFullScreen()) win.setFullScreen(false);
      syncActiveBounds();
      setTimeout(syncActiveBounds, 60);
      emit({ type: 'fullscreen', key, active: false });
    });

    const emitNav = () => {
      emit({ type: 'state', ...snapshotEntryState(entry) });
    };

    wc.on('did-start-loading', () => {
      entry.loading = true;
      emitNav();
    });
    wc.on('did-stop-loading', () => {
      entry.loading = false;
      emitNav();
    });
    wc.on('did-finish-load', () => {
      entry.loading = false;
      emitNav();
      void applyPendingSeek(entry);
    });
    wc.on('did-navigate', () => emitNav());
    wc.on('did-navigate-in-page', () => emitNav());
    wc.on('page-title-updated', () => emitNav());
    wc.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return; // -3 is ERR_ABORTED (normal on rapid switch)
      entry.loading = false;
      emit({
        type: 'load-error',
        key,
        url: validatedURL || entry.url,
        errorCode,
        errorDescription,
      });
    });

    pool.set(key, entry);
    return entry;
  }

  /**
   * Attach or switch to a web resource inside StudioWebPane.
   * Reuses a warm instance from the 2-instance LRU pool if present; otherwise creates one
   * (evicting the least-recently-used instance if pool.size === maxInstances).
   */
  async function attachImpl({ key, url, bounds, restoreUrl, restoreTimeSec }) {
    if (typeof key !== 'string' || !key) throw new Error('Invalid web view key');
    const targetUrl = (typeof restoreUrl === 'string' && isAllowedUrl(restoreUrl))
      ? restoreUrl
      : url;
    if (!isAllowedUrl(targetUrl)) {
      throw new Error('Blocked unsafe third-party URL');
    }

    const cleanBounds = sanitizeBounds(bounds);
    if (cleanBounds) currentBounds = cleanBounds;

    // Pause & hide any previously active different web view so audio never bleeds across docs
    if (activeKey && activeKey !== key) {
      const prev = pool.get(activeKey);
      if (prev && isViewUsable(prev)) {
        await probeMediaState(prev, true);
        snapshotEntryState(prev);
        prev.view.setVisible(false);
      }
    }

    let entry = pool.get(key);
    let reused = false;
    if (entry && isViewUsable(entry)) {
      reused = true;
      entry.lastUsedAt = Date.now();
    } else {
      if (entry) destroyEntry(key);
      await evictLruIfNeeded(key);
      const checkpoint = savedCheckpoints.get(key);
      const loadTarget = checkpoint?.url && isAllowedUrl(checkpoint.url)
        ? checkpoint.url
        : targetUrl;
      entry = createEntry(key, loadTarget);
      entry.pendingSeekSec = typeof restoreTimeSec === 'number' && restoreTimeSec > 0
        ? restoreTimeSec
        : (checkpoint?.timestampSec ?? null);
      void entry.view.webContents.loadURL(loadTarget).catch(() => undefined);
    }

    // Hide all non-active views
    for (const [k, item] of pool.entries()) {
      if (k !== key && isViewUsable(item)) {
        item.view.setVisible(false);
      }
    }

    activeKey = key;
    visible = true;
    frozen = false;
    syncActiveBounds();

    return {
      ...snapshotEntryState(entry),
      reused,
    };
  }

  function updateBounds(bounds) {
    const clean = sanitizeBounds(bounds);
    if (!clean) return false;
    currentBounds = clean;
    syncActiveBounds();
    return true;
  }

  async function hideImpl({ key, pauseVideo = true } = {}) {
    if (key && activeKey && activeKey !== key) {
      // Another web view has already become active (e.g. direct Web A -> Web B switch).
      // Only pause & snapshot the old key if it is still in the pool; do NOT hide the newly active view!
      const oldEntry = pool.get(key);
      if (oldEntry && isViewUsable(oldEntry)) {
        await probeMediaState(oldEntry, pauseVideo);
        const snap = snapshotEntryState(oldEntry);
        oldEntry.view.setVisible(false);
        return snap;
      }
      return null;
    }
    visible = false;
    frozen = false;
    let snapshot = null;
    const targetKey = key || activeKey;
    if (targetKey) {
      const entry = pool.get(targetKey);
      if (entry && isViewUsable(entry)) {
        await probeMediaState(entry, pauseVideo);
        snapshot = snapshotEntryState(entry);
        entry.view.setVisible(false);
      }
    }
    return snapshot;
  }

  async function captureViewPngDataUrl(wc) {
    if (!wc || wc.isDestroyed()) return null;
    try {
      const img = await wc.capturePage();
      if (img && !img.isEmpty()) return img.toDataURL();
    } catch {
      // Fall through to CDP Page.captureScreenshot when DWM/Viz display surface is unavailable
    }
    let attachedHere = false;
    try {
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach('1.3');
        attachedHere = true;
      }
      const res = await wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png' });
      if (res && typeof res.data === 'string' && res.data.length > 0) {
        return `data:image/png;base64,${res.data}`;
      }
    } catch {
      return null;
    } finally {
      if (attachedHere && !wc.isDestroyed() && wc.debugger.isAttached()) {
        try { wc.debugger.detach(); } catch {}
      }
    }
    return null;
  }

  /**
   * Strategy A Fallback: capture 1 crisp frame and hide native WebContentsView
   * ONLY when an overlapping DOM dialog/modal/popover actually intersects the web pane.
   */
  async function freezeFrameImpl() {
    if (!activeKey) return { dataUrl: null, state: null };
    const entry = pool.get(activeKey);
    if (!entry || !isViewUsable(entry)) return { dataUrl: null, state: null };
    await probeMediaState(entry, false);
    const state = snapshotEntryState(entry);
    const dataUrl = await captureViewPngDataUrl(entry.view.webContents);
    frozen = true;
    entry.view.setVisible(false);
    return { dataUrl, state };
  }

  function unfreezeImpl() {
    frozen = false;
    syncActiveBounds();
    return true;
  }

  async function navigate(action, url) {
    if (!activeKey) return null;
    const entry = pool.get(activeKey);
    if (!entry || !isViewUsable(entry)) return null;
    const wc = entry.view.webContents;
    if (action === 'back') {
      if (wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack()) {
        wc.navigationHistory ? wc.navigationHistory.goBack() : wc.goBack();
      }
    } else if (action === 'forward') {
      if (wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward()) {
        wc.navigationHistory ? wc.navigationHistory.goForward() : wc.goForward();
      }
    } else if (action === 'reload') {
      wc.reload();
    } else if (action === 'load' && typeof url === 'string' && isAllowedUrl(url)) {
      await wc.loadURL(url).catch(() => undefined);
    }
    return snapshotEntryState(entry);
  }

  async function getState(key = activeKey) {
    if (!key) return { instanceCount: pool.size, activeKey: null, keys: [...pool.keys()] };
    const entry = pool.get(key);
    if (!entry || !isViewUsable(entry)) {
      const saved = savedCheckpoints.get(key);
      return {
        key,
        url: saved?.url ?? '',
        title: saved?.title ?? '',
        timestampSec: saved?.timestampSec ?? null,
        mounted: false,
        instanceCount: pool.size,
        activeKey,
        keys: [...pool.keys()],
      };
    }
    await probeMediaState(entry, false);
    return {
      ...snapshotEntryState(entry),
      mounted: true,
      visible: visible && !frozen && activeKey === key,
      frozen,
      activeKey,
      keys: [...pool.keys()],
    };
  }

  /**
   * Release all live WebContentsViews (called on StudyStudio exit, course switch, or app quit).
   * Preserves lightweight URL/timestamp checkpoints in memory for re-entry if needed.
   */
  async function releaseAllImpl({ clearCheckpoints = false } = {}) {
    visible = false;
    frozen = false;
    const keys = [...pool.keys()];
    for (const key of keys) {
      const entry = pool.get(key);
      if (entry && isViewUsable(entry)) {
        await probeMediaState(entry, true);
        snapshotEntryState(entry);
      }
      destroyEntry(key);
    }
    activeKey = null;
    fullscreenKey = null;
    if (clearCheckpoints) savedCheckpoints.clear();
    return { releasedCount: keys.length, instanceCount: pool.size };
  }

  function handleWindowResize() {
    if (fullscreenKey) syncActiveBounds();
  }

  const attach = (payload) => enqueue(() => attachImpl(payload));
  const hide = (opts) => enqueue(() => hideImpl(opts));
  const freezeFrame = () => enqueue(() => freezeFrameImpl());
  const unfreeze = () => enqueue(() => unfreezeImpl());
  const releaseAll = (opts) => enqueue(() => releaseAllImpl(opts));

  return {
    attach,
    updateBounds,
    hide,
    freezeFrame,
    unfreeze,
    navigate,
    getState,
    releaseAll,
    handleWindowResize,
    getDebugInfo: () => ({
      activeKey,
      visible,
      frozen,
      fullscreenKey,
      instanceCount: pool.size,
      keys: [...pool.keys()],
      maxInstances,
    }),
  };
}

module.exports = {
  MAX_WEB_INSTANCES,
  sanitizeBounds,
  createStudyWebManager,
};
