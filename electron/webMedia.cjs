'use strict';

const { withTimeout } = require('./withTimeout.cjs');
const { extractEpisodeFromUrl, getLiveFrames, isViewUsable, frameKeyOf } = require('./webFrames.cjs');
const { KNOWN_EMBED_PLAYER_HOST_RE, scoreVideoCandidate } = require('./siteAdapters.cjs');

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
      const cur = Number.isFinite(v.currentTime) ? Math.round(v.currentTime * 10) / 10 : null;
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

module.exports = { probeMediaState, applyPendingSeek, seekVideoInPage, resumeVideoInPage };
