'use strict';

/**
 * Progressive-enhancement site adapters for StudyWebPane.
 *
 * Strict invariants:
 * - Generic HTML5 video / iframe handling always works without any adapter.
 * - Adapters provide ONLY reversible CSS (`insertCSS`/`removeInsertedCSS`) and read-only
 *   metadata selectors (e.g. active playlist/episode title).
 * - NEVER replaces native video players, NEVER modifies authentication/login flows,
 *   NEVER bypasses DRM, paywalls, or platform permissions.
 */

const KNOWN_EMBED_PLAYER_HOST_RE =
  /(?:youtube(?:-nocookie)?\.com\/embed\/|player\.vimeo\.com\/|player\.bilibili\.com\/|video\.cs50\.io\/|panopto\.|kaltura\.|wistia\.|loom\.com\/embed\/|echo360\.|brightcove\.)/i;

const BILIBILI_CLEAN_CSS = `
/* Q StudyStudio · Reversible Bilibili Clean Mode (hides nav, clutter, comments, uploader & recs; preserves player, title, description & multi-P/video-pod collections) */
#biliMainHeader,
.bili-header,
#bili-header-container,
.bili-header__bar,
.bili-header__channel,
.bili-header__banner,
.fixed-header,
#danmukuBox,
.danmaku-box,
.danmaku-wrap,
.up-panel-container,
.up-info-container,
#v_upinfo,
#arc_toolbar_report,
.video-toolbar-container,
.video-toolbar-left,
.video-toolbar-right,
.bpx-player-sending-area,
.bpx-player-dm-input,
#commentapp,
#comment,
.comment-container,
bili-comments,
.recommend-list-v1,
.rec-list,
.rec-footer,
.video-page-card-small,
.video-page-special-card-small,
.ad-report,
.video-card-ad-small,
.slide-ad-exp,
.pop-live-small-mode,
.live-recommend-card,
.activity-m-v1,
.bili-mini-mask,
#right-bottom-banner,
.right-bottom-banner,
.fixed-sidenav-storage,
.palette-button-wrap,
.video-ai-assistant,
.video-tag-container,
.tag-panel {
  display: none !important;
}
/* Tighter top spacing once header is removed; preserve crisp player & multi-P pod */
html, body {
  overflow-x: hidden !important;
}
#app .video-container-v1 {
  max-width: 100% !important;
  margin-top: 0 !important;
  padding-top: 12px !important;
  padding-left: 12px !important;
  padding-right: 12px !important;
  gap: 12px !important;
}
#app .left-container,
#app .right-container {
  padding-top: 0 !important;
}
.video-info-container {
  height: auto !important;
  padding-top: 4px !important;
  padding-bottom: 8px !important;
}
/* Explicitly keep multi-P episode list & collection pod visible and scrollable */
#multi_page,
.video-pod,
.base-video-sections-v1 {
  display: block !important;
  width: 100% !important;
  max-width: 100% !important;
}
@media (max-width: 1120px) {
  #app .video-container-v1 {
    flex-direction: column !important;
  }
  #app .left-container,
  #app .left-container-under-player,
  #bilibili-player,
  #bilibili-player .bpx-player-container {
    width: 100% !important;
    min-width: 0 !important;
  }
  #app .right-container {
    width: 100% !important;
    margin-left: 0 !important;
    padding-top: 8px !important;
  }
}
`;

const YOUTUBE_CLEAN_CSS = `
/* Q StudyStudio · Reversible YouTube Clean Mode (hides home feed, recommendations & Shorts; preserves search & Playlists) */
#related,
ytd-watch-next-secondary-results-renderer,
ytd-playlist-panel-renderer:not([has-items]),
ytd-playlist-panel-renderer[hidden],
ytd-reel-shelf-renderer,
ytd-rich-shelf-renderer[is-shorts],
ytd-shorts,
ytd-merch-shelf-renderer,
ytd-companion-slot-renderer,
#panels ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-ads"],
#chat-container,
#donation-shelf,
ytd-popup-container tp-yt-paper-dialog ytd-mealbar-promo-renderer,
ytd-browse[page-subtype="home"] ytd-rich-grid-renderer,
ytd-browse[page-subtype="home"] #chips-wrapper,
ytd-mini-guide-entry-renderer[aria-label*="Shorts"],
a#endpoint[title="Shorts"] {
  display: none !important;
}
/* Explicitly keep the top masthead and search box usable so learners can search for courses */
#masthead,
#search,
ytd-searchbox {
  visibility: visible !important;
  pointer-events: auto !important;
}
/* Home page distraction-free hint */
ytd-browse[page-subtype="home"] #primary::before {
  content: "纯净模式已隐藏首页推荐流 · 请使用上方搜索框查找课程";
  display: block;
  margin: 72px auto 24px;
  padding: 14px 20px;
  max-width: 560px;
  text-align: center;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.6;
  color: #f8fafc;
  background: rgba(15, 23, 42, 0.82);
  border-radius: 14px;
}
/* Explicitly keep real course playlists visible and usable */
ytd-playlist-panel-renderer[has-items]:not([hidden]),
#playlist:not([hidden]) {
  display: block !important;
}
/* Watch page: video fills the whole reading pane, real playlists stack cleanly right below it */
ytd-watch-flexy[flexy] #columns.ytd-watch-flexy {
  flex-direction: column !important;
  max-width: 100% !important;
}
ytd-watch-flexy #primary.ytd-watch-flexy {
  width: 100% !important;
  max-width: 100% !important;
  min-width: 0 !important;
  padding-right: 12px !important;
}
ytd-watch-flexy #player-container-outer,
ytd-watch-flexy #player-container-inner,
ytd-watch-flexy .html5-video-player {
  max-width: 100% !important;
  width: 100% !important;
}
ytd-watch-flexy #secondary.ytd-watch-flexy {
  width: 100% !important;
  max-width: 100% !important;
  min-width: 0 !important;
  padding-right: 12px !important;
}
`;

const SITE_PROFILES = {
  bilibili: {
    id: 'bilibili',
    label: 'B 站',
    cleanModeSupported: true,
    defaultCleanMode: true,
    cleanCss: BILIBILI_CLEAN_CSS,
  },
  youtube: {
    id: 'youtube',
    label: 'YouTube',
    cleanModeSupported: true,
    defaultCleanMode: true,
    cleanCss: YOUTUBE_CLEAN_CSS,
  },
  course: {
    id: 'course',
    label: '课程官网',
    // Course homepages (CS50, CS61A, MIT OCW, etc.): prioritize preserving original notes, code, and homework links
    cleanModeSupported: false,
    defaultCleanMode: false,
    cleanCss: '',
  },
  coursera: {
    id: 'coursera',
    label: 'Coursera',
    // Coursera: never interfere with auth, login, syllabus, or platform player UI
    cleanModeSupported: false,
    defaultCleanMode: false,
    cleanCss: '',
  },
  generic: {
    id: 'generic',
    label: '通用网页',
    cleanModeSupported: false,
    defaultCleanMode: false,
    cleanCss: '',
  },
};

function detectSiteProfile(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return SITE_PROFILES.generic;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return SITE_PROFILES.generic;
  }
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();

  if (host === 'bilibili.com' || host.endsWith('.bilibili.com') || host === 'b23.tv') {
    if (pathname.startsWith('/video/') || pathname.startsWith('/bangumi/') || pathname.startsWith('/cheese/')) {
      return SITE_PROFILES.bilibili;
    }
    return SITE_PROFILES.generic;
  }

  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') {
    return SITE_PROFILES.youtube;
  }

  if (host === 'coursera.org' || host.endsWith('.coursera.org')) {
    return SITE_PROFILES.coursera;
  }

  if (
    host === 'cs50.harvard.edu'
    || host.endsWith('.cs50.io')
    || host === 'cs61a.org'
    || host.endsWith('.cs61a.org')
    || host === 'ocw.mit.edu'
    || host.endsWith('.edu')
    || host.endsWith('.edu.cn')
    || host.endsWith('.ac.uk')
    || host === 'edx.org'
    || host.endsWith('.edx.org')
  ) {
    return SITE_PROFILES.course;
  }

  return SITE_PROFILES.generic;
}

function isKnownEmbedPlayerUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  return KNOWN_EMBED_PLAYER_HOST_RE.test(rawUrl);
}

/**
 * Pure deterministic scoring function for picking the user's active `<video>` across
 * multi-video pages and nested iframes.
 * Exported so unit tests can directly verify ranking behavior.
 */
function scoreVideoCandidate(candidate, preferredFrameKey, preferredMediaIdentity) {
  if (!candidate || typeof candidate !== 'object') return -Infinity;
  const width = Number(candidate.width) || 0;
  const height = Number(candidate.height) || 0;
  const visibleArea = Number(candidate.visibleArea) || 0;
  const duration = Number(candidate.duration);
  const currentTime = Number(candidate.currentTime) || 0;
  const readyState = Number(candidate.readyState) || 0;

  // Hidden players (e.g. YouTube/Bilibili hover previews using display:none) can still be
  // "playing" internally. Never let one outrank a visible player or become the active source.
  if (candidate.hidden) return -2000;
  // Tiny muted/off videos are decorative hover/autoplay previews; never choose them as the
  // user's studied player while a real visible video exists.
  const isTiny = width > 0 && height > 0 && (width < 120 || height < 70);
  if (isTiny && (candidate.paused || candidate.muted)) return -1000;

  let score = 0;
  if (!candidate.paused && !candidate.ended && readyState >= 2) {
    score += 1000; // Actively playing video always leads
  } else if (!candidate.paused && !candidate.ended) {
    score += 650;
  }
  if (!candidate.muted && (candidate.volume === undefined || candidate.volume > 0)) {
    score += 240;
  }
  if (Number.isFinite(duration) && duration > 5) {
    score += 160;
  } else if (duration === Infinity && readyState >= 2) {
    score += 140; // Live stream
  }
  if (currentTime > 0.5) {
    score += 110;
  }
  if (readyState >= 2) {
    score += 80;
  } else if (readyState >= 1) {
    score += 40;
  }
  // Viewport visibility score (capped at 320 so large visible player beats offscreen background players)
  score += Math.min(320, Math.round(Math.sqrt(Math.max(0, visibleArea)) * 0.6));
  if (candidate.inViewport) score += 90;
  if (candidate.hasControls) score += 35;
  if (candidate.isIframe && isKnownEmbedPlayerUrl(candidate.frameUrl)) score += 60;
  if (preferredFrameKey && candidate.frameKey === preferredFrameKey) score += 130;
  if (preferredMediaIdentity && candidate.identity === preferredMediaIdentity) score += 220;

  return score;
}

module.exports = {
  KNOWN_EMBED_PLAYER_HOST_RE,
  detectSiteProfile,
  isKnownEmbedPlayerUrl,
  scoreVideoCandidate,
};
