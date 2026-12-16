'use strict';

/**
 * Composable, non-destructive focus CSS builder for Bilibili.
 * Design rules:
 *  - NEVER hide .rcmd-tab (it is the parent container of .video-pod multi-P / course collections!).
 *  - NEVER hide .video-pod, #multi_page, .base-video-sections-v1, or player fullscreen/speed/subtitle controls.
 *  - Let the user control recommendations, header entertainment tabs, and comments independently.
 */
function buildBilibiliFocusCss(options = {}) {
  const {
    mode = 'pure', // 'normal' | 'pure' | 'course-lock'
    hideRecommendations = true,
    hideHeaderNoise = true,
    hideComments = false,
  } = options;

  if (mode === 'normal') return '';

  const chunks = [];

  if (hideRecommendations) {
    chunks.push(`
/* Watch page: hide ONLY algorithm recommendations & ads; preserve .video-pod (选集/合集) */
.recommend-list-v1,
.next-play,
.video-page-special-card-small,
.video-page-game-card-small,
.pop-live-small-mode,
.ad-report,
.activity-m-v1,
.right-container .ad-floor-exp,
.right-bottom-banner,
.bpx-player-ending-related,
.bpx-player-ending-panel .bpx-player-ending-related-item {
  display: none !important;
}

/* Homepage: hide recommendation waterfall while keeping search bar */
.bili-feed4 .feed2,
.bili-feed4 .recommended-container_floor-aside,
.bili-feed4 .bili-header__channel,
.recommended-swipe,
.floor-single-card {
  display: none !important;
}
`);
  }

  if (hideHeaderNoise) {
    chunks.push(`
/* Header: hide entertainment tabs, hot search prompts, and red badges; keep search input & user menu */
.bili-header .left-entry,
.bili-header .trending,
.bili-header .red-num--dynamic,
.bili-header .red-point,
.palette-button-wrap,
.nav-search-content .nav-search-input::placeholder {
  display: none !important;
}
.bili-header .nav-search-input::placeholder {
  color: transparent !important;
}
`);
  }

  if (hideComments) {
    chunks.push(`
/* Comments (optional toggle: off by default in Pure mode so pinned course errata/links stay reachable) */
#commentapp,
.bili-comment,
.comment-m-v1 {
  display: none !important;
}
`);
  }

  return chunks.join('\n');
}

/**
 * Determine whether a navigation URL violates Bilibili Course Focus Mode ("课程专注").
 * Allows: video watch pages (same course/multi-P/collection), search pages (finding study resources),
 * space/collection pages, login/passport pages.
 * Intercepts: homepage waterfall, dynamic feed, live streams, popular/ranking, anime/game/read feeds.
 */
function checkBilibiliCourseGuard(rawUrl, lockedCourseHost = 'bilibili.com') {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { blocked: false };
  }
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();

  if (!host.endsWith(lockedCourseHost)) {
    return { blocked: false };
  }
  if (host === 'live.bilibili.com') {
    return { blocked: true, reason: '直播分区属于非课程娱乐页面' };
  }
  if (host === 't.bilibili.com') {
    return { blocked: true, reason: '动态信息流容易打断当前课程' };
  }
  if (host === 'www.bilibili.com') {
    if (pathname === '/' || pathname === '/index.html') {
      return { blocked: true, reason: 'B 站首页推荐流已由课程专注模式拦截' };
    }
    if (
      pathname.startsWith('/v/popular')
      || pathname.startsWith('/anime')
      || pathname.startsWith('/guochuang')
      || pathname.startsWith('/variety')
      || pathname.startsWith('/movie')
      || pathname.startsWith('/tv')
      || pathname.startsWith('/v/game')
      || pathname.startsWith('/v/kichiku')
    ) {
      return { blocked: true, reason: `娱乐/热门分区 (${pathname}) 已由课程专注模式拦截` };
    }
  }
  return { blocked: false };
}

module.exports = {
  buildBilibiliFocusCss,
  checkBilibiliCourseGuard,
  BILIBILI_PURE_CSS: buildBilibiliFocusCss({ mode: 'pure', hideRecommendations: true, hideHeaderNoise: true, hideComments: false }),
};
