export type PlatformMode = 'desktop' | 'web' | 'pages';

export type StudyWebBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type StudyWebMediaCapability = 'full' | 'read-only' | 'iframe-unloaded' | 'unavailable';
export type StudyWebMediaSource = 'main-frame' | 'iframe' | 'none';
export type StudyWebSiteProfile = 'bilibili' | 'youtube' | 'course' | 'coursera' | 'generic';

export type StudyWebStateSnapshot = {
  key: string;
  url: string;
  title: string;
  loading?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  hasVideo?: boolean;
  mediaCapability?: StudyWebMediaCapability;
  mediaSource?: StudyWebMediaSource;
  videoCount?: number;
  timestampSec?: number | null;
  episode?: string | null;
  episodeTitle?: string | null;
  scrollY?: number | null;
  siteProfile?: StudyWebSiteProfile;
  siteLabel?: string;
  cleanModeSupported?: boolean;
  cleanMode?: boolean;
  reused?: boolean;
  mounted?: boolean;
  visible?: boolean;
  frozen?: boolean;
  cropping?: boolean;
  instanceCount?: number;
  keys?: string[];
};

export type StudyWebSelectionPayload = {
  key: string;
  url: string;
  title: string;
  text: string;
  rect: { left: number; top: number; width: number; height: number };
  textPrefix?: string;
  textSuffix?: string;
  heading?: string;
  scrollY?: number;
  episode?: string;
  episodeTitle?: string;
  timestampSec?: number | null;
  hasVideo?: boolean;
  mediaCapability?: StudyWebMediaCapability;
};

export type StudyWebCropStartResult = {
  frameId?: number | null;
  dataUrl: string | null;
  bounds?: StudyWebBounds;
  state: StudyWebStateSnapshot | null;
  hasVideo: boolean;
  wasPlaying: boolean;
  /** Actual player state after the pause attempt, not inferred from media capability. */
  paused: boolean;
  pauseFailed: boolean;
  mediaCapability?: StudyWebMediaCapability;
  mediaSource?: StudyWebMediaSource;
  episode?: string | null;
  episodeTitle?: string | null;
  scrollY?: number | null;
};

export type StudyWebEvent =
  | ({ type: 'state' } & StudyWebStateSnapshot)
  | { type: 'load-error'; key: string; url: string; errorCode: number; errorDescription: string }
  | { type: 'fullscreen'; key: string; active: boolean }
  | { type: 'shortcut'; key: 'Ctrl+K' | 'Escape'; viewKey: string }
  | ({ type: 'selection' } & StudyWebSelectionPayload)
  | { type: 'selection-cleared'; key: string };

export type StudyWebAnchorInput = {
  id: string;
  quote: string;
  textPrefix?: string;
  textSuffix?: string;
  color?: string;
};

/** Viewport-normalized region (0..1) captured from a web crop; used to flash the original area on jump-back. */
export type StudyWebNormRect = {
  x: number;
  y: number;
  w: number;
  h: number;
};

export type StudyWebBridge = {
  attach: (payload: {
    key: string;
    url: string;
    bounds: StudyWebBounds;
    restoreUrl?: string;
    restoreTimeSec?: number | null;
    forceUrl?: string;
    forceSeekSec?: number | null;
    pendingLocate?: { quote?: string; textPrefix?: string; textSuffix?: string; scrollY?: number; rect?: StudyWebNormRect };
  }) => Promise<StudyWebStateSnapshot>;
  updateBounds: (bounds: StudyWebBounds) => Promise<boolean>;
  hide: (opts?: { key?: string; pauseVideo?: boolean }) => Promise<StudyWebStateSnapshot | null>;
  frameReady: (id: number) => Promise<boolean>;
  freezeFrame: () => Promise<{ frameId?: number; dataUrl: string | null; state: StudyWebStateSnapshot | null }>;
  unfreeze: () => Promise<boolean>;
  beginCrop: () => Promise<StudyWebCropStartResult>;
  endCrop: (opts?: { resumeIfWasPlaying?: boolean; keepFrozen?: boolean }) => Promise<{
    resumed: boolean;
    wasPlaying?: boolean;
    pauseFailed?: boolean;
    state: StudyWebStateSnapshot | null;
  }>;
  locate: (opts: {
    key?: string;
    url?: string;
    timestampSec?: number;
    episode?: string;
    quote?: string;
    textPrefix?: string;
    textSuffix?: string;
    scrollY?: number;
    rect?: StudyWebNormRect;
  }) => Promise<{
    located: boolean;
    reloaded?: boolean;
    seekVerified?: boolean;
    degradedReason?: string | null;
    state?: StudyWebStateSnapshot | null;
  }>;
  setCleanMode: (enabled: boolean) => Promise<StudyWebStateSnapshot | null>;
  getSelection: () => Promise<StudyWebSelectionPayload | null>;
  clearSelection: () => Promise<boolean>;
  syncAnchors: (key: string, anchors: StudyWebAnchorInput[]) => Promise<{ orderMap: Record<string, number> }>;
  navigate: (action: 'back' | 'forward' | 'reload' | 'load', url?: string) => Promise<StudyWebStateSnapshot | null>;
  getState: (key?: string) => Promise<StudyWebStateSnapshot>;
  releaseAll: (opts?: { clearCheckpoints?: boolean }) => Promise<{ releasedCount: number; instanceCount: number }>;
  onEvent: (listener: (event: StudyWebEvent) => void) => () => void;
};

export type DesktopBridge = {
  readonly mode: 'desktop';
  readonly versions: {
    readonly electron: string;
    readonly chrome: string;
    readonly node: string;
  };
  openExternal: (url: string) => Promise<boolean>;
  readonly copyText?: (text: string) => Promise<boolean>;
  getRuntimeInfo: () => Promise<{
    mode: 'desktop';
    electronVersion: string;
    chromiumVersion: string;
    nodeVersion: string;
    appVersion: string;
  }>;
  closeWindow: () => Promise<boolean>;
  readonly studyWeb?: StudyWebBridge;
};

declare global {
  interface Window {
    qDesktop?: DesktopBridge;
  }
}

export function sanitizeExternalUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:', 'obsidian:', 'vscode:'].includes(parsed.protocol)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function getDesktopBridge(): DesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.qDesktop;
}

function detectPlatformMode(
  envMode: string | undefined = import.meta.env?.MODE,
  bridge: DesktopBridge | undefined = getDesktopBridge(),
): PlatformMode {
  if (envMode === 'pages') return 'pages';
  if (bridge?.mode === 'desktop') return 'desktop';
  return 'web';
}

export function createPlatformAdapter(options?: {
  envMode?: string;
  bridge?: DesktopBridge;
  openWindow?: (url: string) => void;
}) {
  const bridge = options && 'bridge' in options ? options.bridge : getDesktopBridge();
  const mode = detectPlatformMode(options?.envMode ?? import.meta.env?.MODE, bridge);

  return {
    mode,
    isDesktop: mode === 'desktop',
    isPagesDemo: mode === 'pages',
    isWeb: mode === 'web',
    versions: bridge?.versions ?? null,
    studyWeb: mode === 'desktop' ? (bridge?.studyWeb ?? null) : null,
    async openExternal(rawUrl: string): Promise<boolean> {
      const safe = sanitizeExternalUrl(rawUrl);
      if (!safe) return false;
      if (mode === 'desktop' && bridge) {
        return bridge.openExternal(safe);
      }
      if (options?.openWindow) {
        options.openWindow(safe);
        return true;
      }
      if (typeof window !== 'undefined') {
        window.open(safe, '_blank', 'noopener,noreferrer');
        return true;
      }
      return false;
    },
    async getRuntimeInfo() {
      if (mode === 'desktop' && bridge) return bridge.getRuntimeInfo();
      return { mode };
    },
    async closeWindow(): Promise<boolean> {
      if (mode === 'desktop' && bridge) return bridge.closeWindow();
      return false;
    },
    async copyText(text: string): Promise<boolean> {
      if (mode === 'desktop') {
        return (await bridge?.copyText?.(text)) ?? false;
      }
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    },
  };
}

export const platform = createPlatformAdapter();
