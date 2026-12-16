'use strict';

// Cosmetic focus CSS for Bilibili study mode (pure visual decluttering; keeps HD player + multi-P/pod playlists)
const BILIBILI_PURE_CSS = `
/* Video watch page: hide right-hand recommendations, comments, ads, live popups, hot search */
.recommend-list-v1,
.next-play,
.rcmd-tab,
.video-page-special-card-small,
.video-page-game-card-small,
.pop-live-small-mode,
#commentapp,
.bili-comment,
.comment-m-v1,
.ad-report,
.activity-m-v1,
.right-container .ad-floor-exp,
.right-bottom-banner,
.bili-header .trending,
.bili-header .red-num--dynamic,
.bili-header .red-point,
.palette-button-wrap {
  display: none !important;
}

/* Homepage: mask recommendation waterfall while keeping search bar */
.bili-feed4 .feed2,
.bili-feed4 .recommended-container_floor-aside,
.bili-feed4 .bili-header__channel,
.recommended-swipe,
.floor-single-card {
  display: none !important;
}
`;

module.exports = { BILIBILI_PURE_CSS };
