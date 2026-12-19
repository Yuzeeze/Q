export type StudioReadingScene = 'doc' | 'web' | 'video';

export interface SceneLayoutPref {
  dirOpen: boolean;
  dirWidth: number;
  readerWidth: number;
  userCustomized?: boolean;
}

export type StudioLayoutPrefsMap = Partial<Record<StudioReadingScene, SceneLayoutPref>>;

export const STUDIO_LAYOUT_PREFS_STORAGE_KEY = 'q.studio.layoutPrefs.v1';

const VIDEO_URL_PATTERNS = [
  /(?:^|\.)bilibili\.com\/(?:video|bangumi|cheese)\//i,
  /(?:^|\.)b23\.tv\//i,
  /(?:^|\.)youtube\.com\/(?:watch|playlist|shorts|embed)\b/i,
  /(?:^|\.)youtu\.be\//i,
  /(?:^|\.)vimeo\.com\//i,
  /(?:^|\.)coursera\.org\/learn\/.+\/lecture\//i,
  /(?:^|\.)video\.cs50\.io\//i,
  /(?:^|\.)icourse163\.org\//i,
  /(?:^|\.)panopto\./i,
  /\/(?:video|watch|lecture|player)\b/i,
];

const VIDEO_TITLE_RE = /(bilibili|youtube|视频|网课|录播|课程回放|lecture\s*\d*)/i;

export function classifyReadingScene(doc?: { kind: 'markdown' | 'pdf' | 'web'; url?: string; title?: string }): StudioReadingScene {
  if (!doc || doc.kind !== 'web') return 'doc';
  const url = doc.url ?? '';
  const title = doc.title ?? '';
  if (VIDEO_URL_PATTERNS.some((re) => re.test(url)) || VIDEO_TITLE_RE.test(title)) {
    return 'video';
  }
  return 'web';
}

export function clampLayoutForViewport(
  layout: SceneLayoutPref,
  viewportWidth: number,
): SceneLayoutPref {
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 400 ? viewportWidth : 1380;
  const dirWidth = Math.round(Math.max(180, Math.min(420, layout.dirWidth)));
  const minCanvas = vw >= 1100 ? 300 : 240;
  const reservedDir = layout.dirOpen ? dirWidth : 0;
  const maxReader = Math.max(320, Math.min(Math.round(vw * 0.82), vw - reservedDir - minCanvas));
  const readerWidth = Math.round(Math.max(300, Math.min(maxReader, layout.readerWidth)));
  return {
    dirOpen: Boolean(layout.dirOpen),
    dirWidth,
    readerWidth,
    ...(layout.userCustomized ? { userCustomized: true } : {}),
  };
}

export function getDefaultSceneLayout(scene: StudioReadingScene, viewportWidth: number): SceneLayoutPref {
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 400 ? viewportWidth : 1380;
  if (scene === 'video') {
    // Programming / lecture videos need a generous 16:9 stage while preserving a roomy canvas for QA cards.
    const desired = Math.round(Math.max(700, Math.min(940, vw * 0.58)));
    return clampLayoutForViewport({ dirOpen: false, dirWidth: 236, readerWidth: desired }, vw);
  }
  if (scene === 'web') {
    const desired = Math.round(Math.max(580, Math.min(780, vw * 0.50)));
    return clampLayoutForViewport({ dirOpen: vw >= 1280, dirWidth: 236, readerWidth: desired }, vw);
  }
  const desired = Math.round(Math.max(460, Math.min(580, vw * 0.40)));
  return clampLayoutForViewport({ dirOpen: true, dirWidth: 250, readerWidth: desired }, vw);
}

/**
 * Computes a reversible "Video Focus" layout that widens the player/webpage pane while
 * explicitly keeping the right-hand thinking canvas open and usable (>= 380px on wide screens).
 * Never mutates the user's saved manual layout preferences.
 */
export function computeVideoFocusLayout(viewportWidth: number): SceneLayoutPref {
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 400 ? viewportWidth : 1380;
  const reservedCanvas = vw >= 1240 ? 380 : vw >= 1024 ? 360 : 280;
  const maxWidth = Math.max(480, vw - reservedCanvas);
  const desired = Math.round(Math.max(760, Math.min(maxWidth, vw * 0.72)));
  return {
    dirOpen: false,
    dirWidth: 236,
    readerWidth: Math.min(maxWidth, desired),
  };
}

function isValidPref(raw: unknown): raw is SceneLayoutPref {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.dirOpen === 'boolean'
    && typeof r.dirWidth === 'number' && Number.isFinite(r.dirWidth)
    && typeof r.readerWidth === 'number' && Number.isFinite(r.readerWidth)
  );
}

export function loadStudioLayoutPrefs(storage?: Pick<Storage, 'getItem'> | null): StudioLayoutPrefsMap {
  const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!target) return {};
  try {
    const raw = target.getItem(STUDIO_LAYOUT_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: StudioLayoutPrefsMap = {};
    for (const scene of ['doc', 'web', 'video'] as const) {
      if (isValidPref(parsed[scene])) {
        out[scene] = {
          dirOpen: parsed[scene].dirOpen,
          dirWidth: parsed[scene].dirWidth,
          readerWidth: parsed[scene].readerWidth,
          userCustomized: Boolean((parsed[scene] as SceneLayoutPref).userCustomized),
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveStudioLayoutPrefs(
  prefs: StudioLayoutPrefsMap,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!target) return;
  try {
    target.setItem(STUDIO_LAYOUT_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private mode restrictions
  }
}

/**
 * Resolves the layout to apply when entering `scene`.
 * Always respects a user's saved manual preference for that scene; only falls back to smart defaults
 * when the user has not customized that scene yet.
 */
export function resolveSceneLayout(
  scene: StudioReadingScene,
  prefs: StudioLayoutPrefsMap,
  viewportWidth: number,
): SceneLayoutPref {
  const saved = prefs[scene];
  if (saved && saved.userCustomized) {
    return clampLayoutForViewport(saved, viewportWidth);
  }
  return getDefaultSceneLayout(scene, viewportWidth);
}
