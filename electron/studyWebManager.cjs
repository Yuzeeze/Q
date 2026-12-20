'use strict';

const { createWebCapture, CDP_SCREENSHOT_POLICY } = require('./webCapture.cjs');
const { sanitizeWebAnchors, syncAnchorsInFrame } = require('./webAnchors.cjs');
const { WebContentsView } = require('electron');
const {
  isAllowedThirdPartyNavigationUrl,
} = require('./security.cjs');
const { detectSiteProfile } = require('./siteAdapters.cjs');
const { extractEpisodeFromUrl, isViewUsable } = require('./webFrames.cjs');
const { probeMediaState, applyPendingSeek, seekVideoInPage, resumeVideoInPage } = require('./webMedia.cjs');
const { locateTextInPage, applyPendingLocate, probeSelection, clearSelectionInPage } = require('./webSelection.cjs');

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


const NAV_SIGNIFICANT_PARAMS = ['p', 'part', 'v', 'list', 'index', 'ep', 'episode', 'page', 'id', 'section', 'chapter', 'tab'];

function normalizeUrlForComparison(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const parsed = new URL(rawUrl);
    const sig = new URLSearchParams();
    for (const key of NAV_SIGNIFICANT_PARAMS) {
      const val = parsed.searchParams.get(key);
      if (val !== null) sig.set(key, val);
    }
    const qs = sig.toString();
    return `${parsed.origin}${parsed.pathname}${qs ? `?${qs}` : ''}`;
  } catch {
    return rawUrl;
  }
}

/**
 * Manages up to MAX_WEB_INSTANCES (2) isolated third-party WebContentsViews inside
 * Q's main BaseWindow for StudyStudio's StudioWebPane reading surface.
 *
 * Embedded web and video behavior:
 * - Multi-frame (`framesInSubtree`) HTML5 `<video>` probing across main pages and embedded iframes.
 * - Deterministic multi-video active-player ranking (playing > audible > visible viewport area > progress).
 * - Honest capability reporting & graceful degradation (`full`, `read-only`, `iframe-unloaded`, `unavailable`);
 *   never fabricates playback progress or seek success.
 * - SPA navigation cleanup so switching videos/episodes never leaks stale timestamps.
 * - Progressive-enhancement reversible CSS Clean Mode (`insertCSS`/`removeInsertedCSS`) via `siteAdapters.cjs`.
 */
function createStudyWebManager({
  getMainWindow,
  getShellView,
  getWebSession,
  onEvent,
  maxInstances = MAX_WEB_INSTANCES,
  isAllowedUrl = isAllowedThirdPartyNavigationUrl,
}) {
  /** @type {Map<string, any>} */
  const pool = new Map();

  /** Lightweight per-key reading checkpoint retained in memory even after LRU eviction */
  const savedCheckpoints = new Map();

  /** Cached per-key web text anchors (cardId -> quote/prefix/suffix) for re-sync after reloads/eviction */
  const cachedAnchors = new Map();

  /** Per-site Clean Mode user preference (siteProfileId -> boolean) */
  const cleanModeBySite = new Map();

  const capture = createWebCapture(pool);

  let activeKey = null;
  let currentBounds = { x: 0, y: 0, width: 0, height: 0 };
  let visible = false;
  let frameSequence = 0;
  let pendingFrame = null;
  let frozen = false;
  let fullscreenKey = null;
  let cropSession = null; // { key, wasPlaying, mediaCapability }

  /** Serialize async lifecycle mutations to prevent Web A->B switch, crop, and eviction races */
  let opChain = Promise.resolve();
  function enqueue(fn) {
    const next = opChain.then(fn, fn);
    opChain = next.then(() => undefined, () => undefined);
    return next;
  }

  // Low-frequency playback heartbeat for the active visible web view. Keeps the toolbar
  // timestamp pill responsive (<=0.4s lag) while a lecture plays without polling hidden LRU
  // views or interfering with crop/locate operations (all lifecycle work is serialized above).
  let progressHeartbeatBusy = false;
  let lastHeartbeatEmit = { key: '', sig: '', at: 0 };
  const progressHeartbeat = setInterval(() => {
    if (progressHeartbeatBusy || !activeKey || !visible || frozen || cropSession) return;
    const activeEntry = pool.get(activeKey);
    if (!activeEntry || !isViewUsable(activeEntry)) return;
    const mayHaveLatePlayer = activeEntry.siteProfile === 'bilibili' || activeEntry.siteProfile === 'youtube';
    if (activeEntry.loading || (!activeEntry.hasVideo && activeEntry.mediaCapability !== 'iframe-unloaded' && !mayHaveLatePlayer)) return;
    progressHeartbeatBusy = true;
    const keyAtTick = activeKey;
    void enqueue(async () => {
      if (!visible || frozen || cropSession || activeKey !== keyAtTick) return;
      const entry = pool.get(keyAtTick);
      if (!entry || !isViewUsable(entry)) return;
      const media = await probeMediaState(entry, false);
      if (!media.hasVideo || !visible || frozen || cropSession || activeKey !== keyAtTick) return;
      const snap = snapshotEntryState(entry);
      const sec = typeof snap.timestampSec === 'number' && Number.isFinite(snap.timestampSec) ? Math.floor(snap.timestampSec) : 'none';
      const sig = `${snap.url}|${snap.episode || ''}|${snap.mediaCapability}|${sec}|${snap.cleanMode ? 1 : 0}`;
      const now = Date.now();
      if (lastHeartbeatEmit.key === keyAtTick && lastHeartbeatEmit.sig === sig && now - lastHeartbeatEmit.at < 1500) {
        return;
      }
      lastHeartbeatEmit = { key: keyAtTick, sig, at: now };
      emit({ type: 'state', ...snap });
    }).finally(() => {
      progressHeartbeatBusy = false;
    });
  }, 400);
  if (typeof progressHeartbeat.unref === 'function') progressHeartbeat.unref();

  function emit(payload) {
    try {
      onEvent?.(payload);
    } catch {
      // Ignore event delivery errors during shutdown
    }
  }

  function focusShellView() {
    try {
      const shellView = getShellView();
      if (shellView && shellView.webContents && !shellView.webContents.isDestroyed()) {
        shellView.webContents.focus();
      }
    } catch {
      // Ignore focus errors during shutdown
    }
  }

  function syncSiteCleanCss(entry) {
    const prev = entry && entry.cleanCssChain ? entry.cleanCssChain : Promise.resolve();
    const next = prev.then(
      () => syncSiteCleanCssImpl(entry),
      () => syncSiteCleanCssImpl(entry),
    );
    if (entry) entry.cleanCssChain = next.then(() => undefined, () => undefined);
    return next;
  }

  async function syncSiteCleanCssImpl(entry) {
    if (!isViewUsable(entry)) return;
    const wc = entry.view.webContents;
    const liveUrl = wc.getURL() || entry.url;
    const profile = detectSiteProfile(liveUrl);
    entry.siteProfile = profile.id;
    entry.siteLabel = profile.label;
    entry.cleanModeSupported = Boolean(profile.cleanModeSupported);

    const desired = profile.cleanModeSupported
      ? (cleanModeBySite.has(profile.id) ? Boolean(cleanModeBySite.get(profile.id)) : Boolean(profile.defaultCleanMode))
      : false;

    if (entry.cleanCssKey && (!desired || entry.cleanCssProfile !== profile.id)) {
      const keyToRemove = entry.cleanCssKey;
      entry.cleanCssKey = null;
      entry.cleanCssProfile = null;
      try {
        await wc.removeInsertedCSS(keyToRemove);
      } catch {
        // Ignore if page navigated and discarded previous stylesheet
      }
    }

    if (desired && profile.cleanCss && !entry.cleanCssKey) {
      try {
        const insertedKey = await wc.insertCSS(profile.cleanCss);
        entry.cleanCssKey = insertedKey;
        entry.cleanCssProfile = profile.id;
      } catch {
        entry.cleanCssKey = null;
        entry.cleanCssProfile = null;
      }
    }
    entry.cleanMode = Boolean(desired && entry.cleanModeSupported);
  }

  function snapshotEntryState(entry) {
    if (!isViewUsable(entry)) {
      const saved = savedCheckpoints.get(entry?.key);
      const profile = detectSiteProfile(saved?.url || '');
      return {
        key: entry?.key ?? '',
        url: saved?.url ?? '',
        title: saved?.title ?? '',
        loading: false,
        canGoBack: false,
        canGoForward: false,
        hasVideo: Boolean(saved?.hasVideo),
        mediaCapability: saved?.mediaCapability ?? 'unavailable',
        mediaSource: saved?.mediaSource ?? 'none',
        videoCount: saved?.videoCount ?? 0,
        timestampSec: saved?.timestampSec ?? null,
        episode: saved?.episode ?? extractEpisodeFromUrl(saved?.url) ?? null,
        episodeTitle: saved?.episodeTitle ?? null,
        scrollY: saved?.scrollY ?? null,
        siteProfile: profile.id,
        siteLabel: profile.label,
        cleanModeSupported: Boolean(profile.cleanModeSupported),
        cleanMode: false,
        instanceCount: pool.size,
      };
    }
    const wc = entry.view.webContents;
    const url = wc.getURL() || entry.url;
    const title = wc.getTitle() || entry.title;
    const urlEpisode = extractEpisodeFromUrl(url);
    const profile = detectSiteProfile(url);
    entry.url = url;
    entry.title = title;
    entry.siteProfile = profile.id;
    entry.siteLabel = profile.label;
    entry.cleanModeSupported = Boolean(profile.cleanModeSupported);
    if (urlEpisode) entry.episode = urlEpisode;

    savedCheckpoints.set(entry.key, {
      url,
      title,
      hasVideo: entry.hasVideo,
      mediaCapability: entry.mediaCapability,
      mediaSource: entry.mediaSource,
      videoCount: entry.videoCount,
      timestampSec: entry.timestampSec,
      episode: entry.episode,
      episodeTitle: entry.episodeTitle,
      scrollY: entry.scrollY,
    });

    return {
      key: entry.key,
      url,
      title,
      loading: entry.loading,
      canGoBack: wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack(),
      canGoForward: wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward(),
      hasVideo: entry.hasVideo,
      mediaCapability: entry.mediaCapability,
      mediaSource: entry.mediaSource,
      videoCount: entry.videoCount,
      timestampSec: entry.timestampSec,
      episode: entry.episode,
      episodeTitle: entry.episodeTitle,
      scrollY: entry.scrollY,
      siteProfile: entry.siteProfile,
      siteLabel: entry.siteLabel,
      cleanModeSupported: entry.cleanModeSupported,
      cleanMode: Boolean(entry.cleanMode),
      instanceCount: pool.size,
    };
  }

  function destroyEntry(key) {
    const entry = pool.get(key);
    if (!entry) return;
    if (entry.selectionTimer) {
      clearTimeout(entry.selectionTimer);
      entry.selectionTimer = null;
    }
    if (entry.spaProbeTimer) {
      clearTimeout(entry.spaProbeTimer);
      entry.spaProbeTimer = null;
    }
    pool.delete(key);
    if (activeKey === key) activeKey = null;
    if (fullscreenKey === key) fullscreenKey = null;
    if (cropSession && cropSession.key === key) cropSession = null;

    const win = getMainWindow();
    if (win && !win.isDestroyed() && win.contentView.children.includes(entry.view)) {
      try {
        win.contentView.removeChildView(entry.view);
      } catch {
        // Ignore removal errors if already detached
      }
    }
    if (isViewUsable(entry)) {
      capture.detachOwnedDebugger(entry.view.webContents);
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

    const initialProfile = detectSiteProfile(initialUrl);
    const entry = {
      key,
      view,
      url: initialUrl,
      lastNormalizedUrl: normalizeUrlForComparison(initialUrl),
      title: '',
      loading: true,
      lastUsedAt: Date.now(),
      hasVideo: false,
      mediaCapability: 'unavailable',
      mediaSource: 'none',
      videoCount: 0,
      activeMediaFrameKey: null,
      activeVideoIndex: 0,
      activeVideoToken: null,
      activeMediaIdentity: null,
      activeMediaCurrentSrc: '',
      mediaEpoch: 0,
      awaitingFreshMedia: false,
      staleMedia: null,
      probeChain: Promise.resolve(),
      timestampSec: null,
      episode: extractEpisodeFromUrl(initialUrl),
      episodeTitle: null,
      scrollY: null,
      siteProfile: initialProfile.id,
      siteLabel: initialProfile.label,
      cleanModeSupported: Boolean(initialProfile.cleanModeSupported),
      cleanMode: false,
      cleanCssKey: null,
      cleanCssProfile: null,
      cleanCssChain: Promise.resolve(),
      pendingSeekSec: null,
      pendingLocate: null,
      anchors: cachedAnchors.get(key) || [],
      hasActiveSelection: false,
      selectionTimer: null,
      spaProbeTimer: null,
    };

    const wc = view.webContents;

    // Navigation and redirects share the shell's URL security boundary.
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

    let selectionRevision = 0;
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
        selectionRevision++;
        entry.hasActiveSelection = false;
        emit({ type: 'shortcut', key: 'Escape', viewKey: key });
      }
    });

    // Native main-process mouse & keyboard selection hook for zero-preload web text selection ask
    const scheduleSelectionProbe = (delayMs = 70) => {
      const revision = ++selectionRevision;
      if (entry.selectionTimer) clearTimeout(entry.selectionTimer);
      entry.selectionTimer = setTimeout(() => {
        entry.selectionTimer = null;
        if (revision !== selectionRevision || activeKey !== key || !visible || frozen || cropSession || !isViewUsable(entry)) return;
        void probeSelection(entry, () => currentBounds).then((sel) => {
          if (!sel || revision !== selectionRevision || activeKey !== key || !visible || frozen || cropSession) return;
          entry.hasActiveSelection = true;
          emit({ type: 'selection', ...sel });
        });
      }, delayMs);
    };

    wc.on('input-event', (_event, inputEvent) => {
      if (!inputEvent || activeKey !== key || !visible || frozen) return;
      if (inputEvent.type === 'mouseDown' || inputEvent.type === 'mouseWheel') {
        selectionRevision++;
        if (entry.selectionTimer) {
          clearTimeout(entry.selectionTimer);
          entry.selectionTimer = null;
        }
        if (entry.hasActiveSelection) {
          entry.hasActiveSelection = false;
          emit({ type: 'selection-cleared', key });
        }
      } else if (inputEvent.type === 'mouseUp' && (!inputEvent.button || inputEvent.button === 'left')) {
        scheduleSelectionProbe(70);
      } else if (inputEvent.type === 'keyUp' && Array.isArray(inputEvent.modifiers) && inputEvent.modifiers.includes('shift')) {
        scheduleSelectionProbe(120);
      }
    });

    // HTML5 Fullscreen lifecycle inside BaseWindow + WebContentsView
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
      selectionRevision++;
      if (activeKey === key && entry.hasActiveSelection) emit({ type: 'selection-cleared', key });
      entry.hasActiveSelection = false;
      entry.loading = true;
      entry.cleanCssKey = null;
      entry.cleanCssProfile = null;
      // Invalidate in-flight media probes from the previous document. Full navigations are
      // cleaned up in did-navigate; SPA transitions keep the outgoing player identity until
      // did-navigate-in-page records it as stale.
      entry.mediaEpoch += 1;
      emitNav();
    });
    wc.on('did-stop-loading', () => {
      entry.loading = false;
      emitNav();
    });
    wc.on('dom-ready', () => {
      void syncSiteCleanCss(entry);
    });
    wc.on('did-finish-load', () => {
      entry.loading = false;
      void (async () => {
        await syncSiteCleanCss(entry);
        const cached = cachedAnchors.get(key) || entry.anchors || [];
        entry.anchors = cached;
        if (cached.length > 0 && isViewUsable(entry)) {
          await syncAnchorsInFrame(wc.mainFrame, cached);
        }
        await applyPendingSeek(entry);
        await applyPendingLocate(entry);
        await probeMediaState(entry, false);
        entry.lastNormalizedUrl = normalizeUrlForComparison(wc.getURL() || entry.url);
        emitNav();
      })();
    });
    wc.on('did-navigate', (_e, navUrl) => {
      const norm = normalizeUrlForComparison(navUrl || wc.getURL() || '');
      entry.mediaEpoch += 1;
      entry.awaitingFreshMedia = false;
      entry.staleMedia = null;
      entry.activeMediaFrameKey = null;
      entry.activeVideoIndex = 0;
      entry.activeVideoToken = null;
      entry.activeMediaIdentity = null;
      entry.activeMediaCurrentSrc = '';
      if (norm && norm !== entry.lastNormalizedUrl) {
        entry.lastNormalizedUrl = norm;
        entry.episode = extractEpisodeFromUrl(navUrl);
        entry.episodeTitle = null;
        if (entry.pendingSeekSec === null) entry.timestampSec = null;
      }
      emitNav();
    });
    wc.on('did-navigate-in-page', (_e, navUrl, isMainFrame) => {
      if (isMainFrame === false) return;
      const live = navUrl || wc.getURL() || '';
      const norm = normalizeUrlForComparison(live);
      const switchedTarget = Boolean(norm && norm !== entry.lastNormalizedUrl);
      if (switchedTarget) {
        // SPA switched video/episode (e.g. YouTube ?v=A->B, Bilibili ?p=1->2, Coursera lecture A->B)
        // Keep the outgoing media identity so a still-alive old player cannot leak its timestamp
        // into the new resource while the new episode is loading.
        if (entry.activeMediaIdentity) {
          entry.staleMedia = {
            identity: entry.activeMediaIdentity,
            currentSrc: entry.activeMediaCurrentSrc || '',
          };
          entry.awaitingFreshMedia = true;
        }
        entry.mediaEpoch += 1;
        entry.lastNormalizedUrl = norm;
        entry.timestampSec = null;
        entry.episodeTitle = null;
        entry.episode = extractEpisodeFromUrl(live);
        entry.activeMediaFrameKey = null;
        entry.activeVideoIndex = 0;
        entry.activeVideoToken = null;
        entry.activeMediaIdentity = null;
        entry.activeMediaCurrentSrc = '';
      }
      void (async () => {
        await syncSiteCleanCss(entry);
        await probeMediaState(entry, false);
        emitNav();
        if (switchedTarget) {
          if (entry.spaProbeTimer) clearTimeout(entry.spaProbeTimer);
          entry.spaProbeTimer = setTimeout(() => {
            entry.spaProbeTimer = null;
            if (!isViewUsable(entry)) return;
            void probeMediaState(entry, false).finally(emitNav);
          }, 260);
        }
      })();
    });
    wc.on('page-title-updated', () => emitNav());
    wc.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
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
   */
  async function attachImpl({ key, url, bounds, restoreUrl, restoreTimeSec, forceUrl, forceSeekSec, pendingLocate }) {
    if (typeof key !== 'string' || !key) throw new Error('Invalid web view key');
    const explicitUrl = (typeof forceUrl === 'string' && isAllowedUrl(forceUrl)) ? forceUrl : null;
    const targetUrl = explicitUrl
      || ((typeof restoreUrl === 'string' && isAllowedUrl(restoreUrl)) ? restoreUrl : url);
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
      if (explicitUrl && normalizeUrlForComparison(entry.view.webContents.getURL() || entry.url) !== normalizeUrlForComparison(explicitUrl)) {
        entry.pendingSeekSec = typeof forceSeekSec === 'number' && forceSeekSec >= 0 ? forceSeekSec : null;
        entry.pendingLocate = pendingLocate || null;
        entry.episode = extractEpisodeFromUrl(explicitUrl) || entry.episode;
        void entry.view.webContents.loadURL(explicitUrl).catch(() => undefined);
      } else {
        if (typeof forceSeekSec === 'number' && forceSeekSec >= 0) {
          await seekVideoInPage(entry, forceSeekSec, true);
        }
        if (pendingLocate) {
          await locateTextInPage(entry, pendingLocate);
        }
      }
    } else {
      if (entry) destroyEntry(key);
      await evictLruIfNeeded(key);
      const checkpoint = savedCheckpoints.get(key);
      const loadTarget = explicitUrl
        || (checkpoint?.url && isAllowedUrl(checkpoint.url) ? checkpoint.url : targetUrl);
      entry = createEntry(key, loadTarget);
      if (!explicitUrl && checkpoint) {
        entry.episode = checkpoint.episode ?? extractEpisodeFromUrl(loadTarget);
        entry.episodeTitle = checkpoint.episodeTitle ?? null;
        entry.hasVideo = Boolean(checkpoint.hasVideo);
        entry.mediaCapability = checkpoint.mediaCapability ?? 'unavailable';
        entry.mediaSource = checkpoint.mediaSource ?? 'none';
        entry.timestampSec = checkpoint.timestampSec ?? null;
      }
      entry.pendingSeekSec = typeof forceSeekSec === 'number' && forceSeekSec >= 0
        ? forceSeekSec
        : (typeof restoreTimeSec === 'number' && restoreTimeSec > 0
            ? restoreTimeSec
            : (checkpoint?.timestampSec ?? null));
      entry.pendingLocate = pendingLocate || null;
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
    pendingFrame = null;
    frozen = false;
    cropSession = null;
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
    pendingFrame = null;
    frozen = false;
    cropSession = null;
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

  // The shell paints the replacement underneath the native view before acknowledging it.
  function presentFrame(id) {
    if (!pendingFrame || pendingFrame.id !== id || pendingFrame.key !== activeKey || !visible) return false;
    const entry = pool.get(activeKey);
    if (!isViewUsable(entry)) return false;
    pendingFrame = null;
    frozen = true;
    entry.view.setVisible(false);
    focusShellView();
    return true;
  }

  function stageFrame(defer) {
    const id = ++frameSequence;
    pendingFrame = { id, key: activeKey };
    if (!defer) presentFrame(id);
    return id;
  }

  async function freezeFrameImpl(defer) {
    if (!activeKey) return { dataUrl: null, state: null };
    const entry = pool.get(activeKey);
    if (!entry || !isViewUsable(entry)) return { dataUrl: null, state: null };
    await probeMediaState(entry, false);
    const state = snapshotEntryState(entry);
    const dataUrl = await capture.captureViewPngDataUrl(entry);
    return { dataUrl, state, frameId: stageFrame(defer && Boolean(dataUrl)) };
  }

  function unfreezeImpl() {
    if (cropSession) return false;
    pendingFrame = null;
    frozen = false;
    syncActiveBounds();
    return true;
  }

  /**
   * Begin web/video region crop screenshot.
   * Pauses the active video (across mainFrame or iframe) if controllable, records honest capability
   * & whether it was playing, captures 1 memory-only PNG frame, and hides the native view.
   */
  async function beginCropImpl(defer) {
    if (!activeKey) {
      return { dataUrl: null, state: null, hasVideo: false, wasPlaying: false, paused: true, pauseFailed: false, mediaCapability: 'unavailable' };
    }
    const entry = pool.get(activeKey);
    if (!entry || !isViewUsable(entry)) {
      return { dataUrl: null, state: null, hasVideo: false, wasPlaying: false, paused: true, pauseFailed: false, mediaCapability: 'unavailable' };
    }
    const media = await probeMediaState(entry, true);
    const wasPlaying = Boolean(media.hasVideo && !media.wasPaused);
    // The crop notice must reflect what the player actually did, not merely whether an HTML5
    // player was detected or "full control" was advertised.
    const pausedNow = Boolean(media.hasVideo ? media.paused : true);
    const pauseFailed = Boolean(wasPlaying && !pausedNow);
    const state = snapshotEntryState(entry);
    const dataUrl = await capture.captureViewPngDataUrl(entry);
    cropSession = {
      key: activeKey,
      wasPlaying,
      pausedNow,
      pauseFailed,
      mediaCapability: media.mediaCapability,
    };
    return {
      frameId: dataUrl ? stageFrame(defer) : null,
      dataUrl,
      bounds: { ...currentBounds },
      state,
      hasVideo: Boolean(media.hasVideo),
      wasPlaying,
      paused: pausedNow,
      pauseFailed,
      mediaCapability: media.mediaCapability,
      mediaSource: media.mediaSource,
      episode: entry.episode,
      episodeTitle: entry.episodeTitle,
      scrollY: entry.scrollY,
    };
  }

  async function endCropImpl({ resumeIfWasPlaying = false, keepFrozen = false } = {}) {
    const prevCrop = cropSession;
    cropSession = null;
    if (!keepFrozen) {
      pendingFrame = null;
      frozen = false;
      syncActiveBounds();
    }
    const targetKey = prevCrop?.key || activeKey;
    const entry = targetKey ? pool.get(targetKey) : null;
    let resumed = false;
    if (resumeIfWasPlaying && prevCrop?.wasPlaying && entry && isViewUsable(entry)) {
      resumed = await resumeVideoInPage(entry);
    }
    return {
      resumed,
      wasPlaying: Boolean(prevCrop?.wasPlaying),
      pauseFailed: Boolean(prevCrop?.pauseFailed),
      state: entry ? snapshotEntryState(entry) : null,
    };
  }

  /**
   * Jump back to a web page location (quote/scrollY) or video episode + timestamp.
   * Honestly reports `seekVerified` and `degradedReason` when the target player cannot be seeked.
   */
  async function locateImpl({ key, url, timestampSec, episode, quote, textPrefix, textSuffix, scrollY, rect } = {}) {
    const targetKey = key || activeKey;
    if (!targetKey) return { located: false, seekVerified: false };
    const entry = pool.get(targetKey);
    if (!entry || !isViewUsable(entry)) {
      if (url && isAllowedUrl(url)) {
        await attachImpl({
          key: targetKey,
          url,
          forceUrl: url,
          forceSeekSec: typeof timestampSec === 'number' && timestampSec >= 0 ? timestampSec : undefined,
          pendingLocate: (quote || typeof scrollY === 'number' || rect) ? { quote, textPrefix, textSuffix, scrollY, rect } : undefined,
        });
        return {
          located: true,
          reloaded: true,
          seekVerified: false,
          state: snapshotEntryState(pool.get(targetKey)),
        };
      }
      return { located: false, seekVerified: false };
    }

    if (activeKey !== targetKey) {
      await attachImpl({ key: targetKey, url: entry.url });
    }
    cropSession = null;
    pendingFrame = null;
    frozen = false;
    visible = true;
    syncActiveBounds();

    const currentUrl = entry.view.webContents.getURL() || entry.url;
    const needsNav = Boolean(
      typeof url === 'string'
      && isAllowedUrl(url)
      && normalizeUrlForComparison(currentUrl) !== normalizeUrlForComparison(url),
    );

    if (needsNav) {
      entry.pendingSeekSec = typeof timestampSec === 'number' && timestampSec >= 0 ? timestampSec : null;
      entry.pendingLocate = (quote || typeof scrollY === 'number' || rect) ? { quote, textPrefix, textSuffix, scrollY, rect } : null;
      entry.episode = episode || extractEpisodeFromUrl(url) || entry.episode;
      await entry.view.webContents.loadURL(url).catch(() => undefined);
      return { located: true, reloaded: true, seekVerified: false, state: snapshotEntryState(entry) };
    }

    let located = false;
    let seekVerified = false;
    let degradedReason = null;
    if (typeof timestampSec === 'number' && timestampSec >= 0) {
      const seekRes = await seekVideoInPage(entry, timestampSec, true);
      seekVerified = Boolean(seekRes.verified);
      located = seekVerified;
      if (!seekVerified) {
        degradedReason = seekRes.found
          ? '播放器尚未加载可寻址进度，已保留当前页面。'
          : '当前页面未暴露可控制进度的 HTML5 播放器，已保留原网页地址。';
      }
      await probeMediaState(entry, false);
    } else if (quote || typeof scrollY === 'number' || rect) {
      located = await locateTextInPage(entry, { quote, textPrefix, textSuffix, scrollY, rect });
      if (!located) {
        degradedReason = '未能在当前页面定位到原片段，请手动查找原文位置。';
      }
    }
    const state = snapshotEntryState(entry);
    emit({ type: 'state', ...state });
    return { located, reloaded: false, seekVerified, degradedReason, state };
  }

  async function setCleanModeImpl(enabled) {
    if (!activeKey) return null;
    const entry = pool.get(activeKey);
    if (!entry || !isViewUsable(entry)) return null;
    const profile = detectSiteProfile(entry.view.webContents.getURL() || entry.url);
    if (!profile.cleanModeSupported) {
      return snapshotEntryState(entry);
    }
    cleanModeBySite.set(profile.id, Boolean(enabled));
    await syncSiteCleanCss(entry);
    const state = snapshotEntryState(entry);
    emit({ type: 'state', ...state });
    return state;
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
      const profile = detectSiteProfile(saved?.url || '');
      return {
        key,
        url: saved?.url ?? '',
        title: saved?.title ?? '',
        hasVideo: Boolean(saved?.hasVideo),
        mediaCapability: saved?.mediaCapability ?? 'unavailable',
        mediaSource: saved?.mediaSource ?? 'none',
        videoCount: saved?.videoCount ?? 0,
        timestampSec: saved?.timestampSec ?? null,
        episode: saved?.episode ?? extractEpisodeFromUrl(saved?.url) ?? null,
        episodeTitle: saved?.episodeTitle ?? null,
        scrollY: saved?.scrollY ?? null,
        siteProfile: profile.id,
        siteLabel: profile.label,
        cleanModeSupported: Boolean(profile.cleanModeSupported),
        cleanMode: false,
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
      cropping: Boolean(cropSession && cropSession.key === key),
      activeKey,
      keys: [...pool.keys()],
    };
  }

  async function getSelectionImpl() {
    if (!activeKey) return null;
    const entry = pool.get(activeKey);
    if (!entry || !isViewUsable(entry)) return null;
    await probeMediaState(entry, false);
    const selection = await probeSelection(entry, () => currentBounds);
    entry.hasActiveSelection = Boolean(selection);
    return selection;
  }

  async function clearSelectionImpl() {
    if (!activeKey) return false;
    const entry = pool.get(activeKey);
    if (!entry || !isViewUsable(entry)) return false;
    entry.hasActiveSelection = false;
    return clearSelectionInPage(entry);
  }

  async function releaseAllImpl({ clearCheckpoints = false } = {}) {
    visible = false;
    pendingFrame = null;
    frozen = false;
    cropSession = null;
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
    if (clearCheckpoints) {
      savedCheckpoints.clear();
      cachedAnchors.clear();
    }
    return { releasedCount: keys.length, instanceCount: pool.size };
  }

  function handleWindowResize() {
    if (fullscreenKey) syncActiveBounds();
  }

  async function syncAnchorsImpl(key, rawAnchors) {
    const targetKey = key || activeKey;
    const anchors = sanitizeWebAnchors(rawAnchors);
    if (!targetKey) return { orderMap: {} };
    cachedAnchors.set(targetKey, anchors);
    const entry = pool.get(targetKey);
    if (!entry || !isViewUsable(entry)) return { orderMap: {} };
    entry.anchors = anchors;
    entry.lastUsedAt = Date.now();
    const mainFrame = entry.view.webContents.mainFrame;
    if (!mainFrame) return { orderMap: {} };
    return syncAnchorsInFrame(mainFrame, anchors);
  }

  const attach = (payload) => enqueue(() => attachImpl(payload));
  const hide = (opts) => enqueue(() => hideImpl(opts));
  const freezeFrame = (defer = false) => enqueue(() => freezeFrameImpl(defer));
  const frameReady = (id) => enqueue(() => presentFrame(id));
  const unfreeze = () => enqueue(() => unfreezeImpl());
  const beginCrop = (defer = false) => enqueue(() => beginCropImpl(defer));
  const endCrop = (opts) => enqueue(() => endCropImpl(opts));
  const locate = (opts) => enqueue(() => locateImpl(opts));
  const setCleanMode = (enabled) => enqueue(() => setCleanModeImpl(enabled));
  const getSelection = () => enqueue(() => getSelectionImpl());
  const clearSelection = () => enqueue(() => clearSelectionImpl());
  const syncAnchors = (key, anchors) => enqueue(() => syncAnchorsImpl(key, anchors));
  const releaseAll = (opts) => enqueue(() => releaseAllImpl(opts));

  return {
    attach,
    updateBounds,
    hide,
    freezeFrame,
    frameReady,
    unfreeze,
    beginCrop,
    endCrop,
    locate,
    setCleanMode,
    getSelection,
    clearSelection,
    syncAnchors,
    navigate,
    getState,
    releaseAll,
    handleWindowResize,
    getDebugInfo: () => ({
      activeKey,
      visible,
      frozen,
      cropping: Boolean(cropSession),
      cropWasPlaying: Boolean(cropSession?.wasPlaying),
      fullscreenKey,
      instanceCount: pool.size,
      keys: [...pool.keys()],
      maxInstances,
      ...capture.diagnostics(),
    }),
  };
}

module.exports = {
  MAX_WEB_INSTANCES,
  CDP_SCREENSHOT_POLICY,
  extractEpisodeFromUrl,
  createStudyWebManager,
};
