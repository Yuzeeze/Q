'use strict';

const { WebContentsView } = require('electron');
const {
  isAllowedThirdPartyNavigationUrl,
} = require('./security.cjs');
const {
  KNOWN_EMBED_PLAYER_HOST_RE,
  detectSiteProfile,
  scoreVideoCandidate,
} = require('./siteAdapters.cjs');

const MAX_WEB_INSTANCES = 2;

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

function extractEpisodeFromUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const p = parsed.searchParams.get('p') || parsed.searchParams.get('part');
  if (p && /^[0-9]{1,4}$/.test(p.trim())) return `P${p.trim()}`;
  const ep = parsed.searchParams.get('ep') || parsed.searchParams.get('episode');
  if (ep && /^[a-zA-Z0-9_-]{1,24}$/.test(ep.trim())) {
    return /^[0-9]+$/.test(ep.trim()) ? `EP${ep.trim()}` : ep.trim().toUpperCase();
  }
  const idx = parsed.searchParams.get('index');
  if (idx && /^[0-9]{1,4}$/.test(idx.trim()) && parsed.searchParams.has('list')) {
    return `P${idx.trim()}`;
  }
  const pathEp = parsed.pathname.match(/\/(?:ep|episode|part|lecture|week|weeks)[/_-]?([0-9]{1,4})(?:\/|$)/i);
  if (pathEp) return `P${pathEp[1]}`;
  return null;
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

function withTimeout(promise, ms, fallbackValue = null) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallbackValue), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function frameKeyOf(frame) {
  return `${frame.processId}:${frame.routingId}`;
}

function getLiveFrames(wc) {
  if (!wc || wc.isDestroyed()) return [];
  const main = wc.mainFrame;
  if (!main) return [];
  const list = Array.isArray(main.framesInSubtree) && main.framesInSubtree.length > 0
    ? main.framesInSubtree
    : [main];
  return list.filter((f) => {
    try {
      if (!f || f.detached) return false;
      const u = f.url || '';
      if (!u || u === 'about:blank' || u.startsWith('javascript:')) return f === main;
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * Manages up to MAX_WEB_INSTANCES (2) isolated third-party WebContentsViews inside
 * Q's main BaseWindow for StudyStudio's StudioWebPane reading surface.
 *
 * Stage 2.3 generic web & video architecture:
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

  /** Per-site Clean Mode user preference (siteProfileId -> boolean) */
  const cleanModeBySite = new Map();

  /** Tracks debuggers exclusively attached by this manager so we never hijack or leak CDP sessions */
  const ownedDebuggers = new WeakSet();
  let ownedDebuggerCount = 0;
  let cdpFallbackCount = 0;

  let activeKey = null;
  let currentBounds = { x: 0, y: 0, width: 0, height: 0 };
  let visible = false;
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
  // timestamp pill accurate while a lecture plays without polling hidden LRU views or
  // interfering with crop/locate operations (all lifecycle work is serialized above).
  let progressHeartbeatBusy = false;
  const progressHeartbeat = setInterval(() => {
    if (progressHeartbeatBusy || !activeKey || !visible || frozen || cropSession) return;
    const current = pool.get(activeKey);
    if (!current || !isViewUsable(current) || !current.hasVideo) return;
    progressHeartbeatBusy = true;
    const keyAtTick = activeKey;
    void enqueue(async () => {
      if (!visible || frozen || cropSession || activeKey !== keyAtTick) return;
      const entry = pool.get(keyAtTick);
      if (!entry || !isViewUsable(entry)) return;
      const media = await probeMediaState(entry, false);
      if (!media.hasVideo || !visible || frozen || cropSession || activeKey !== keyAtTick) return;
      emit({ type: 'state', ...snapshotEntryState(entry) });
    }).finally(() => {
      progressHeartbeatBusy = false;
    });
  }, 1200);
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

  function isViewUsable(entry) {
    return Boolean(entry && entry.view && entry.view.webContents && !entry.view.webContents.isDestroyed());
  }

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

  async function syncSiteCleanCss(entry) {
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
        entry.cleanCssKey = await wc.insertCSS(profile.cleanCss);
        entry.cleanCssProfile = profile.id;
      } catch {
        entry.cleanCssKey = null;
        entry.cleanCssProfile = null;
      }
    }
    entry.cleanMode = Boolean(desired && entry.cleanModeSupported);
  }

  async function probeFrameVideos(frame, isMain) {
    const fUrl = frame.url || '';
    const fKey = frameKeyOf(frame);
    const script = `(() => {
      const vw = window.innerWidth || 0;
      const vh = window.innerHeight || 0;
      const videos = Array.from(document.querySelectorAll('video')).slice(0, 12);
      const list = videos.map((v, index) => {
        let r = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
        let hidden = false;
        try {
          r = v.getBoundingClientRect();
          const st = window.getComputedStyle(v);
          hidden = st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0;
        } catch {}
        const visW = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
        const visH = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
        const visibleArea = Math.round(visW * visH);
        const inViewport = visW > 20 && visH > 20;
        let seekableLen = 0;
        try { seekableLen = v.seekable ? v.seekable.length : 0; } catch {}
        const dur = Number.isFinite(v.duration) ? v.duration : (v.duration === Infinity ? Infinity : NaN);
        const cur = Number.isFinite(v.currentTime) ? Math.floor(v.currentTime * 10) / 10 : null;
        let token = '';
        try {
          token = v.__qVideoToken || '';
          if (!token) {
            token = 'qv-' + Math.random().toString(36).slice(2) + '-' + index;
            v.__qVideoToken = token;
          }
        } catch {
          token = 'qx-' + index;
        }
        let currentSrc = '';
        try { currentSrc = String(v.currentSrc || v.src || '').slice(0, 500); } catch {}
        return {
          index,
          token,
          currentSrc,
          width: Math.round(r.width || 0),
          height: Math.round(r.height || 0),
          visibleArea,
          inViewport,
          hidden,
          paused: Boolean(v.paused),
          ended: Boolean(v.ended),
          muted: Boolean(v.muted),
          volume: typeof v.volume === 'number' ? v.volume : 1,
          readyState: Number(v.readyState) || 0,
          duration: Number.isFinite(dur) ? dur : (dur === Infinity ? 'Infinity' : null),
          currentTime: cur,
          hasControls: Boolean(v.controls),
          seekableLen,
        };
      });

      const scrollY = ${isMain ? 'Math.max(0, Math.round(window.scrollY || document.documentElement?.scrollTop || 0))' : 'null'};
      let episodeTitle = null;
      let domEpisode = null;
      let hasEmbedIframe = false;
      if (${isMain ? 'true' : 'false'}) {
        try {
          const epSelectors = [
            // Bilibili multi-P & collection pod
            '.video-pod__item.active',
            '.video-pod__item.on',
            '.pod-item.active',
            '.list-box li.on',
            '.cur-list .on',
            // YouTube playlist panel
            'ytd-playlist-panel-video-renderer[selected] #video-title',
            'ytd-playlist-panel-video-renderer[selected]',
            // Generic / course / Coursera active item
            '[data-episode-active="true"]',
            '[aria-current="true"][data-episode]',
            'li[aria-current="true"] a',
          ];
          for (const sel of epSelectors) {
            const el = document.querySelector(sel);
            if (el) {
              const txt = (el.textContent || '').replace(/\\s+/g, ' ').trim();
              if (txt) episodeTitle = txt.slice(0, 120);
              const attrEp = el.getAttribute('data-episode') || el.getAttribute('data-p');
              if (attrEp) domEpisode = String(attrEp).slice(0, 40);
              break;
            }
          }
          const iframes = Array.from(document.querySelectorAll('iframe')).slice(0, 20);
          hasEmbedIframe = iframes.some((fr) => {
            const src = fr.getAttribute('src') || '';
            return /${KNOWN_EMBED_PLAYER_HOST_RE.source}/i.test(src);
          });
        } catch {}
      }
      return { videos: list, scrollY, episodeTitle, domEpisode, hasEmbedIframe };
    })()`;
    try {
      const res = await withTimeout(frame.executeJavaScript(script), 320, null);
      if (!res) return null;
      return {
        frame,
        frameKey: fKey,
        frameUrl: fUrl,
        isMain,
        ...res,
      };
    } catch {
      return null;
    }
  }

  async function probeMediaStateImpl(entry, pauseVideo = false) {
    if (!isViewUsable(entry)) {
      return {
        hasVideo: Boolean(entry?.hasVideo),
        mediaCapability: entry?.mediaCapability ?? 'unavailable',
        mediaSource: entry?.mediaSource ?? 'none',
        videoCount: entry?.videoCount ?? 0,
        timestampSec: entry?.timestampSec ?? null,
        paused: true,
        wasPaused: true,
        episode: entry?.episode ?? null,
        episodeTitle: entry?.episodeTitle ?? null,
        scrollY: entry?.scrollY ?? null,
      };
    }

    const captureEpoch = entry.mediaEpoch;
    const wc = entry.view.webContents;
    const frames = getLiveFrames(wc);
    const mainFrame = wc.mainFrame;
    const liveUrl = wc.getURL() || entry.url;
    const urlEpisode = extractEpisodeFromUrl(liveUrl);

    const frameResults = (
      await Promise.all(frames.map((f) => probeFrameVideos(f, f === mainFrame)))
    ).filter(Boolean);

    let scrollY = entry.scrollY;
    let episodeTitle = null;
    let domEpisode = null;
    let hasEmbedIframe = false;
    const candidates = [];

    for (const fr of frameResults) {
      if (fr.isMain) {
        if (typeof fr.scrollY === 'number' && Number.isFinite(fr.scrollY)) scrollY = fr.scrollY;
        if (fr.episodeTitle) episodeTitle = fr.episodeTitle;
        if (fr.domEpisode) domEpisode = fr.domEpisode;
        if (fr.hasEmbedIframe) hasEmbedIframe = true;
      }
      if (!fr.isMain && KNOWN_EMBED_PLAYER_HOST_RE.test(fr.frameUrl)) {
        hasEmbedIframe = true;
      }
      for (const v of fr.videos || []) {
        candidates.push({
          ...v,
          duration: v.duration === 'Infinity' ? Infinity : v.duration,
          frame: fr.frame,
          frameKey: fr.frameKey,
          frameUrl: fr.frameUrl,
          isIframe: !fr.isMain,
          identity: `${fr.frameKey}#${v.token || v.index}`,
        });
      }
    }

    // SPA episode/video switches can leave the previous <video> elements alive for a moment.
    // Until the newly selected player has reset to its start (or a genuinely new media source
    // appears with a low position), do not attribute any existing player's timestamp to the
    // new resource. This also prevents a second, older player on the same page from becoming
    // the silent fallback during the transition.
    const staleMedia = entry.awaitingFreshMedia ? entry.staleMedia : null;
    const eligibleCandidates = staleMedia
      ? candidates.filter((candidate) => {
          const time = Number(candidate.currentTime);
          const candidateSrc = String(candidate.currentSrc || '');
          const staleSrc = String(staleMedia.currentSrc || '');
          // A changed media source is unambiguous evidence of a fresh episode even if the
          // player already advanced; otherwise only trust a player that has reset to its start.
          if (candidateSrc && candidateSrc !== staleSrc) return true;
          return !Number.isFinite(time) || time <= 2;
        })
      : candidates;

    let best = null;
    let bestScore = -Infinity;
    for (const c of eligibleCandidates) {
      const s = scoreVideoCandidate(c, entry.activeMediaFrameKey, entry.activeMediaIdentity);
      if (s > bestScore) {
        bestScore = s;
        best = c;
      }
    }

    // A newer navigation/probe invalidated this snapshot while we awaited remote frames.
    // Do not overwrite state with a late result from a previous page/episode.
    if (entry.mediaEpoch !== captureEpoch) {
      return {
        hasVideo: Boolean(entry.hasVideo),
        mediaCapability: entry.mediaCapability,
        mediaSource: entry.mediaSource,
        videoCount: entry.videoCount,
        timestampSec: entry.timestampSec,
        paused: true,
        wasPaused: true,
        episode: entry.episode,
        episodeTitle: entry.episodeTitle,
        scrollY: entry.scrollY,
      };
    }

    entry.scrollY = scrollY;
    entry.videoCount = candidates.length;
    entry.episode = urlEpisode
      || (domEpisode ? (/^[0-9]+$/.test(domEpisode) ? `P${domEpisode}` : domEpisode) : entry.episode);
    if (episodeTitle) entry.episodeTitle = episodeTitle;

    if (!best || bestScore <= -500) {
      entry.hasVideo = false;
      entry.mediaCapability = hasEmbedIframe ? 'iframe-unloaded' : 'unavailable';
      entry.mediaSource = hasEmbedIframe ? 'iframe' : 'none';
      // Honest degradation: never fabricate a timestamp when no active HTML5 video is accessible
      entry.timestampSec = null;
      return {
        hasVideo: false,
        mediaCapability: entry.mediaCapability,
        mediaSource: entry.mediaSource,
        videoCount: candidates.length,
        timestampSec: null,
        paused: true,
        wasPaused: true,
        episode: entry.episode,
        episodeTitle: entry.episodeTitle,
        scrollY: entry.scrollY,
      };
    }

    entry.activeMediaFrameKey = best.frameKey;
    entry.activeVideoIndex = best.index;
    entry.activeVideoToken = best.token || null;
    entry.activeMediaIdentity = best.identity;
    entry.activeMediaCurrentSrc = best.currentSrc || '';
    entry.mediaSource = best.isIframe ? 'iframe' : 'main-frame';
    if (entry.awaitingFreshMedia && staleMedia) {
      entry.awaitingFreshMedia = false;
      entry.staleMedia = null;
    }

    const hasValidDuration = (typeof best.duration === 'number' && Number.isFinite(best.duration) && best.duration > 0)
      || best.duration === Infinity;
    const canControl = best.seekableLen > 0 || best.readyState >= 1 || hasValidDuration;

    const wasPaused = Boolean(best.paused);
    let finalPaused = wasPaused;
    let finalTime = typeof best.currentTime === 'number' && Number.isFinite(best.currentTime)
      ? best.currentTime
      : null;

    // Honest degradation: an unloaded HTML5 <video> (readyState=0, no duration, paused at 0)
    // has not loaded playable media yet (e.g. unclicked YouTube/CS50 embed or login-gated player).
    // Never fabricate a 00:00 timestamp or claim active video control.
    if (!canControl && best.readyState === 0 && wasPaused && (finalTime === null || finalTime === 0)) {
      entry.hasVideo = false;
      entry.mediaCapability = best.isIframe ? 'iframe-unloaded' : 'unavailable';
      entry.timestampSec = null;
      return {
        hasVideo: false,
        mediaCapability: entry.mediaCapability,
        mediaSource: entry.mediaSource,
        videoCount: candidates.length,
        timestampSec: null,
        paused: true,
        wasPaused: true,
        episode: entry.episode,
        episodeTitle: entry.episodeTitle,
        scrollY: entry.scrollY,
      };
    }

    entry.hasVideo = true;
    entry.mediaCapability = canControl ? 'full' : 'read-only';

    if (pauseVideo && !wasPaused) {
      try {
        const pauseRes = await withTimeout(
          best.frame.executeJavaScript(`(() => {
            const videos = Array.from(document.querySelectorAll('video'));
            const targetToken = ${JSON.stringify(best.token || '')};
            const v = (targetToken && videos.find((item) => item.__qVideoToken === targetToken))
              || videos[${best.index}];
            if (!v) return null;
            try { v.pause(); } catch {}
            return {
              paused: Boolean(v.paused),
              currentTime: Number.isFinite(v.currentTime) ? Math.floor(v.currentTime * 10) / 10 : null,
            };
          })()`),
          300,
          null,
        );
        if (pauseRes) {
          finalPaused = Boolean(pauseRes.paused);
          if (typeof pauseRes.currentTime === 'number') finalTime = pauseRes.currentTime;
        }
      } catch {
        // Honest: leave finalPaused as observed if pause throws
      }
    }

    if (entry.mediaEpoch !== captureEpoch) {
      return {
        hasVideo: Boolean(entry.hasVideo),
        mediaCapability: entry.mediaCapability,
        mediaSource: entry.mediaSource,
        videoCount: entry.videoCount,
        timestampSec: entry.timestampSec,
        paused: true,
        wasPaused: true,
        episode: entry.episode,
        episodeTitle: entry.episodeTitle,
        scrollY: entry.scrollY,
      };
    }

    if (finalTime !== null) {
      entry.timestampSec = finalTime;
    } else if (!canControl) {
      entry.timestampSec = null;
    }

    return {
      hasVideo: true,
      mediaCapability: entry.mediaCapability,
      mediaSource: entry.mediaSource,
      videoCount: candidates.length,
      timestampSec: entry.timestampSec,
      paused: finalPaused,
      wasPaused,
      episode: entry.episode,
      episodeTitle: entry.episodeTitle,
      scrollY: entry.scrollY,
    };
  }

  /**
   * Serialize media probes per web view. Event-driven probes and explicit crop/locate calls can
   * otherwise race and overwrite each other's timestamp/episode snapshots.
   */
  function probeMediaState(entry, pauseVideo = false) {
    const previous = entry && entry.probeChain ? entry.probeChain : Promise.resolve();
    const next = previous.then(
      () => probeMediaStateImpl(entry, pauseVideo),
      () => probeMediaStateImpl(entry, pauseVideo),
    );
    if (entry) entry.probeChain = next.then(() => undefined, () => undefined);
    return next;
  }

  function findTargetVideoFrame(entry) {
    if (!isViewUsable(entry)) return null;
    const frames = getLiveFrames(entry.view.webContents);
    if (entry.activeMediaFrameKey) {
      const hit = frames.find((f) => frameKeyOf(f) === entry.activeMediaFrameKey);
      if (hit) return { frame: hit, index: entry.activeVideoIndex ?? 0, token: entry.activeVideoToken || null };
    }
    return frames[0] ? { frame: frames[0], index: 0, token: null } : null;
  }

  async function resumeVideoInPage(entry) {
    if (!isViewUsable(entry)) return false;
    const target = findTargetVideoFrame(entry);
    if (!target) return false;
    try {
      const res = await withTimeout(
        target.frame.executeJavaScript(`(async () => {
          const videos = Array.from(document.querySelectorAll('video'));
          const targetToken = ${JSON.stringify(target.token || '')};
          const byToken = targetToken ? videos.find((v) => v.__qVideoToken === targetToken) : null;
          const active = byToken
            || videos[${target.index}]
            || videos.find((v) => v.readyState >= 1 || (Number.isFinite(v.duration) && v.duration > 0))
            || videos[0];
          if (!active) return false;
          try {
            const p = active.play();
            if (p && typeof p.then === 'function') {
              try { await p; } catch { return false; }
            }
            return !active.paused;
          } catch { return false; }
        })()`),
        700,
        false,
      );
      return Boolean(res);
    } catch {
      return false;
    }
  }

  async function seekVideoInFrame(frame, videoIndex, videoToken, targetSec, allowRetryLoop = true) {
    try {
      const res = await withTimeout(
        frame.executeJavaScript(`(() => {
          const target = ${JSON.stringify(targetSec)};
          const prefIdx = ${JSON.stringify(videoIndex)};
          const prefToken = ${JSON.stringify(videoToken || '')};
          const pickVideo = () => {
            const videos = Array.from(document.querySelectorAll('video'));
            if (!videos.length) return null;
            if (prefToken) {
              const byToken = videos.find((v) => v.__qVideoToken === prefToken);
              if (byToken) return byToken;
            }
            if (videos[prefIdx] && (videos[prefIdx].readyState >= 1 || (Number.isFinite(videos[prefIdx].duration) && videos[prefIdx].duration > 0))) {
              return videos[prefIdx];
            }
            return videos.find((v) => v.readyState >= 1 || (Number.isFinite(v.duration) && v.duration > 0)) || videos[prefIdx] || videos[0];
          };
          const trySeek = () => {
            const active = pickVideo();
            if (!active) return { found: false, verified: false, currentTime: null, token: null };
            const token = active.__qVideoToken || null;
            const ready = active.readyState >= 1 || (Number.isFinite(active.duration) && active.duration > 0);
            if (!ready) {
              if (!active.__qSeekHooked) {
                active.__qSeekHooked = true;
                const onMeta = () => { try { active.currentTime = target; } catch {} };
                active.addEventListener('loadedmetadata', onMeta, { once: true });
                active.addEventListener('canplay', onMeta, { once: true });
              }
              return { found: true, verified: false, currentTime: Number.isFinite(active.currentTime) ? active.currentTime : null, token };
            }
            try {
              if (Math.abs((active.currentTime || 0) - target) > 0.6) {
                active.currentTime = target;
              }
              const cur = Number.isFinite(active.currentTime) ? Math.floor(active.currentTime * 10) / 10 : null;
              return { found: true, verified: cur !== null && Math.abs(cur - target) <= 1.5, currentTime: cur, token };
            } catch {
              return { found: true, verified: false, currentTime: null, token };
            }
          };
          const first = trySeek();
          if (first.verified || !${allowRetryLoop ? 'true' : 'false'}) return first;
          let attempts = 0;
          const timer = setInterval(() => {
            attempts++;
            const r = trySeek();
            if (r.verified || attempts >= 32) clearInterval(timer);
          }, 250);
          return first;
        })()`),
        450,
        null,
      );
      return res || { found: false, verified: false, currentTime: null, token: null };
    } catch {
      return { found: false, verified: false, currentTime: null, token: null };
    }
  }

  async function seekVideoInPage(entry, targetSec, allowRetryLoop = true) {
    if (!isViewUsable(entry) || typeof targetSec !== 'number' || !Number.isFinite(targetSec) || targetSec < 0) {
      return { found: false, verified: false, currentTime: null };
    }
    const frames = getLiveFrames(entry.view.webContents);
    // Order preferred active media frame first, then remaining frames
    const ordered = [];
    if (entry.activeMediaFrameKey) {
      const pref = frames.find((f) => frameKeyOf(f) === entry.activeMediaFrameKey);
      if (pref) ordered.push({ frame: pref, idx: entry.activeVideoIndex ?? 0, token: entry.activeVideoToken || null });
    }
    for (const f of frames) {
      if (entry.activeMediaFrameKey && frameKeyOf(f) === entry.activeMediaFrameKey) continue;
      ordered.push({ frame: f, idx: 0, token: null });
    }

    let foundAny = false;
    for (const item of ordered) {
      const res = await seekVideoInFrame(item.frame, item.idx, item.token, targetSec, allowRetryLoop);
      if (res.verified) {
        entry.activeMediaFrameKey = frameKeyOf(item.frame);
        entry.activeVideoIndex = item.idx;
        entry.activeVideoToken = res.token || item.token || null;
        entry.hasVideo = true;
        entry.timestampSec = res.currentTime ?? Math.floor(targetSec * 10) / 10;
        return res;
      }
      if (res.found) foundAny = true;
    }
    return { found: foundAny, verified: false, currentTime: entry.timestampSec };
  }

  async function applyPendingSeek(entry) {
    if (!isViewUsable(entry) || typeof entry.pendingSeekSec !== 'number' || entry.pendingSeekSec < 0) return;
    const targetSec = entry.pendingSeekSec;
    entry.pendingSeekSec = null;
    await seekVideoInPage(entry, targetSec, true);
  }

  async function locateTextInPage(entry, target) {
    if (!isViewUsable(entry) || !target) return false;
    const quote = typeof target.quote === 'string' ? target.quote.trim().slice(0, 500) : '';
    const prefix = typeof target.textPrefix === 'string' ? target.textPrefix.slice(0, 60) : '';
    const suffix = typeof target.textSuffix === 'string' ? target.textSuffix.slice(0, 60) : '';
    const scrollY = typeof target.scrollY === 'number' && Number.isFinite(target.scrollY) ? target.scrollY : null;
    try {
      const res = await withTimeout(
        entry.view.webContents.executeJavaScript(`(() => {
          const quote = ${JSON.stringify(quote)};
          const prefix = ${JSON.stringify(prefix)};
          const suffix = ${JSON.stringify(suffix)};
          const fallbackY = ${JSON.stringify(scrollY)};

          const flashRects = (rects) => {
            try {
              const prev = document.getElementById('__q_locate_overlay');
              if (prev) prev.remove();
              const host = document.createElement('div');
              host.id = '__q_locate_overlay';
              host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;transition:opacity 0.45s ease;opacity:1;';
              for (const r of rects) {
                if (r.width <= 0 || r.height <= 0) continue;
                const mark = document.createElement('div');
                mark.style.cssText = 'position:fixed;left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px;background:rgba(250,204,21,0.34);border-bottom:2px solid #d97706;border-radius:3px;box-shadow:0 0 0 2px rgba(250,204,21,0.22);';
                host.appendChild(mark);
              }
              document.documentElement.appendChild(host);
              setTimeout(() => { host.style.opacity = '0'; }, 1900);
              setTimeout(() => { host.remove(); }, 2450);
            } catch {}
          };

          if (quote && quote.length >= 2 && document.body) {
            const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
              acceptNode: (n) => {
                const p = n.parentElement;
                if (!p) return NodeFilter.FILTER_REJECT;
                const tag = p.tagName;
                if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEXTAREA') return NodeFilter.FILTER_REJECT;
                return n.nodeValue && n.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
              },
            });
            const nodes = [];
            let full = '';
            let node;
            while ((node = walker.nextNode()) && full.length < 350000) {
              const val = node.nodeValue || '';
              nodes.push({ node, start: full.length, end: full.length + val.length });
              full += val;
            }
            const findRange = (needle, innerOffset, innerLen) => {
              const idx = full.indexOf(needle);
              if (idx < 0) return null;
              const startIdx = idx + innerOffset;
              const endIdx = startIdx + innerLen;
              let sNode = null, sOff = 0, eNode = null, eOff = 0;
              for (const item of nodes) {
                if (!sNode && startIdx >= item.start && startIdx < item.end) {
                  sNode = item.node;
                  sOff = startIdx - item.start;
                }
                if (endIdx > item.start && endIdx <= item.end) {
                  eNode = item.node;
                  eOff = endIdx - item.start;
                  break;
                }
              }
              if (!sNode || !eNode) return null;
              const range = document.createRange();
              range.setStart(sNode, sOff);
              range.setEnd(eNode, eOff);
              return range;
            };

            let range = null;
            if (prefix || suffix) {
              range = findRange(prefix + quote + suffix, prefix.length, quote.length);
            }
            if (!range) range = findRange(quote, 0, quote.length);
            if (!range && quote.length > 36) range = findRange(quote.slice(0, 36), 0, 36);
            if (range) {
              const targetEl = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
              if (targetEl && typeof targetEl.scrollIntoView === 'function') {
                targetEl.scrollIntoView({ behavior: 'auto', block: 'center' });
              }
              const rects = Array.from(range.getClientRects()).slice(0, 12);
              if (rects.length > 0) flashRects(rects);
              return { located: true, method: 'text' };
            }
          }

          if (typeof fallbackY === 'number' && fallbackY >= 0) {
            window.scrollTo({ top: fallbackY, behavior: 'auto' });
            return { located: true, method: 'scrollY' };
          }
          return { located: false };
        })()`),
        600,
        { located: false },
      );
      return Boolean(res && res.located);
    } catch {
      return false;
    }
  }

  async function applyPendingLocate(entry) {
    if (!isViewUsable(entry) || !entry.pendingLocate) return;
    const loc = entry.pendingLocate;
    entry.pendingLocate = null;
    await locateTextInPage(entry, loc);
  }

  /**
   * Privacy-preserving read-only selection probe across mainFrame & embedded frames.
   * Reads ONLY `window.getSelection()` (never unselected page body, password inputs, or player control chrome).
   */
  async function probeSelectionInFrame(frame) {
    const script = `(() => {
      const activeEl = document.activeElement;
      if (activeEl && activeEl.tagName === 'INPUT' && activeEl.type === 'password') return null;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
      const text = sel.toString().replace(/\\u200b/g, '').trim();
      if (text.length < 2) return null;
      const range = sel.getRangeAt(0);
      const anchorEl = range.commonAncestorContainer?.nodeType === 1
        ? range.commonAncestorContainer
        : range.commonAncestorContainer?.parentElement;
      if (anchorEl && anchorEl.closest('video, .ytp-chrome-bottom, .bpx-player-control-wrap, .vjs-control-bar')) {
        return null;
      }
      let rect = range.getBoundingClientRect();
      if ((!rect || (rect.width === 0 && rect.height === 0)) && range.getClientRects) {
        const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
        if (rects.length > 0) rect = rects[0];
      }
      if (!rect || (rect.width === 0 && rect.height === 0)) return null;
      let textPrefix = '';
      let textSuffix = '';
      try {
        if (range.startContainer && range.startContainer.nodeType === 3) {
          const sv = range.startContainer.nodeValue || '';
          textPrefix = sv.slice(Math.max(0, range.startOffset - 32), range.startOffset);
        }
        if (range.endContainer && range.endContainer.nodeType === 3) {
          const ev = range.endContainer.nodeValue || '';
          textSuffix = ev.slice(range.endOffset, range.endOffset + 32);
        }
      } catch {}
      let heading = '';
      try {
        const headings = Array.from(document.querySelectorAll('h1, h2, h3'));
        const topY = rect.top;
        for (const h of headings) {
          const hr = h.getBoundingClientRect();
          if (hr.top <= topY + 24) {
            const ht = (h.textContent || '').replace(/\\s+/g, ' ').trim();
            if (ht) heading = ht.slice(0, 140);
          }
        }
      } catch {}
      const scrollY = Math.max(0, Math.round(window.scrollY || document.documentElement?.scrollTop || 0));
      return {
        text: text.slice(0, 3500),
        rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        textPrefix: textPrefix.slice(0, 40),
        textSuffix: textSuffix.slice(0, 40),
        heading,
        scrollY,
      };
    })()`;
    try {
      return await withTimeout(frame.executeJavaScript(script), 500, null);
    } catch {
      return null;
    }
  }

  async function probeSelection(entry) {
    if (!isViewUsable(entry)) return null;
    const wc = entry.view.webContents;
    const frames = getLiveFrames(wc);
    const mainFrame = wc.mainFrame;
    let raw = null;
    let offsetX = 0;
    let offsetY = 0;

    for (const f of frames) {
      const hit = await probeSelectionInFrame(f);
      if (hit && hit.text && hit.rect) {
        raw = hit;
        if (f !== mainFrame && f.url) {
          // Translate child iframe rect to mainFrame viewport coordinates if iframe element matches
          try {
            const off = await withTimeout(
              mainFrame.executeJavaScript(`(() => {
                const targetUrl = ${JSON.stringify(f.url)};
                const fr = Array.from(document.querySelectorAll('iframe')).find((el) => el.src === targetUrl || targetUrl.startsWith(el.src));
                if (!fr) return null;
                const r = fr.getBoundingClientRect();
                return { x: r.left, y: r.top };
              })()`),
              200,
              null,
            );
            if (off) {
              offsetX = off.x || 0;
              offsetY = off.y || 0;
            }
          } catch {}
        }
        break;
      }
    }

    if (!raw || !raw.text || !raw.rect) return null;
    const localLeft = raw.rect.left + offsetX;
    const localTop = raw.rect.top + offsetY;
    const clampedLeft = Math.max(0, Math.min(currentBounds.width, localLeft));
    const clampedTop = Math.max(0, Math.min(currentBounds.height, localTop));
    const clampedWidth = Math.max(8, Math.min(currentBounds.width - clampedLeft, raw.rect.width));
    const clampedHeight = Math.max(12, Math.min(currentBounds.height - clampedTop, raw.rect.height));
    const url = wc.getURL() || entry.url;
    const title = wc.getTitle() || entry.title;
    const episode = extractEpisodeFromUrl(url) || entry.episode;
    return {
      key: entry.key,
      url,
      title,
      text: raw.text,
      rect: {
        left: Math.round(currentBounds.x + clampedLeft),
        top: Math.round(currentBounds.y + clampedTop),
        width: Math.round(clampedWidth),
        height: Math.round(clampedHeight),
      },
      textPrefix: raw.textPrefix || undefined,
      textSuffix: raw.textSuffix || undefined,
      heading: raw.heading || undefined,
      scrollY: raw.scrollY,
      episode: episode || undefined,
      episodeTitle: entry.episodeTitle || undefined,
      timestampSec: entry.timestampSec,
      hasVideo: entry.hasVideo,
      mediaCapability: entry.mediaCapability,
    };
  }

  async function clearSelectionInPage(entry) {
    if (!isViewUsable(entry)) return false;
    entry.hasActiveSelection = false;
    const frames = getLiveFrames(entry.view.webContents);
    await Promise.all(
      frames.map((f) =>
        withTimeout(
          f.executeJavaScript('window.getSelection && window.getSelection().removeAllRanges()').catch(() => null),
          150,
          null,
        ),
      ),
    );
    return true;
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
      detachOwnedDebugger(entry.view.webContents);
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
      pendingSeekSec: null,
      pendingLocate: null,
      hasActiveSelection: false,
      selectionTimer: null,
      spaProbeTimer: null,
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

    // Native main-process mouse & keyboard selection hook for zero-preload web text selection ask
    const scheduleSelectionProbe = (delayMs = 70) => {
      if (entry.selectionTimer) clearTimeout(entry.selectionTimer);
      entry.selectionTimer = setTimeout(() => {
        entry.selectionTimer = null;
        if (activeKey !== key || !visible || frozen || !isViewUsable(entry)) return;
        void probeSelection(entry).then((sel) => {
          if (!sel || activeKey !== key || !visible || frozen) return;
          entry.hasActiveSelection = true;
          emit({ type: 'selection', ...sel });
        });
      }, delayMs);
    };

    wc.on('input-event', (_event, inputEvent) => {
      if (!inputEvent || activeKey !== key || !visible || frozen) return;
      if (inputEvent.type === 'mouseDown') {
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
    wc.on('did-finish-load', () => {
      entry.loading = false;
      void (async () => {
        await syncSiteCleanCss(entry);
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

  async function freezeFrameImpl() {
    if (!activeKey) return { dataUrl: null, state: null };
    const entry = pool.get(activeKey);
    if (!entry || !isViewUsable(entry)) return { dataUrl: null, state: null };
    await probeMediaState(entry, false);
    const state = snapshotEntryState(entry);
    const dataUrl = await captureViewPngDataUrl(entry);
    frozen = true;
    entry.view.setVisible(false);
    focusShellView();
    return { dataUrl, state };
  }

  function unfreezeImpl() {
    if (cropSession) return false;
    frozen = false;
    syncActiveBounds();
    return true;
  }

  /**
   * Begin web/video region crop screenshot.
   * Pauses the active video (across mainFrame or iframe) if controllable, records honest capability
   * & whether it was playing, captures 1 memory-only PNG frame, and hides the native view.
   */
  async function beginCropImpl() {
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
    const dataUrl = await captureViewPngDataUrl(entry);
    cropSession = {
      key: activeKey,
      wasPlaying,
      pausedNow,
      pauseFailed,
      mediaCapability: media.mediaCapability,
    };
    frozen = true;
    entry.view.setVisible(false);
    focusShellView();
    return {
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
  async function locateImpl({ key, url, timestampSec, episode, quote, textPrefix, textSuffix, scrollY } = {}) {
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
          pendingLocate: (quote || typeof scrollY === 'number') ? { quote, textPrefix, textSuffix, scrollY } : undefined,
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
      entry.pendingLocate = (quote || typeof scrollY === 'number') ? { quote, textPrefix, textSuffix, scrollY } : null;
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
    } else if (quote || typeof scrollY === 'number') {
      located = await locateTextInPage(entry, { quote, textPrefix, textSuffix, scrollY });
      if (!located) {
        degradedReason = '未在当前页面正文匹配到原片段，已保留当前网页位置。';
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
    return probeSelection(entry);
  }

  async function clearSelectionImpl() {
    if (!activeKey) return false;
    const entry = pool.get(activeKey);
    if (!entry || !isViewUsable(entry)) return false;
    return clearSelectionInPage(entry);
  }

  async function releaseAllImpl({ clearCheckpoints = false } = {}) {
    visible = false;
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
  const beginCrop = () => enqueue(() => beginCropImpl());
  const endCrop = (opts) => enqueue(() => endCropImpl(opts));
  const locate = (opts) => enqueue(() => locateImpl(opts));
  const setCleanMode = (enabled) => enqueue(() => setCleanModeImpl(enabled));
  const getSelection = () => enqueue(() => getSelectionImpl());
  const clearSelection = () => enqueue(() => clearSelectionImpl());
  const releaseAll = (opts) => enqueue(() => releaseAllImpl(opts));

  return {
    attach,
    updateBounds,
    hide,
    freezeFrame,
    unfreeze,
    beginCrop,
    endCrop,
    locate,
    setCleanMode,
    getSelection,
    clearSelection,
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
      ownedDebuggerCount,
      cdpFallbackCount,
      cdpPolicy: CDP_SCREENSHOT_POLICY,
    }),
  };
}

module.exports = {
  MAX_WEB_INSTANCES,
  CDP_SCREENSHOT_POLICY,
  sanitizeBounds,
  extractEpisodeFromUrl,
  normalizeUrlForComparison,
  createStudyWebManager,
};
