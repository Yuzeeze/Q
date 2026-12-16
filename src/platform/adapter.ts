export type PlatformMode = 'desktop' | 'web' | 'pages';

export type StudyWebBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type StudyWebStateSnapshot = {
  key: string;
  url: string;
  title: string;
  loading?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  timestampSec?: number | null;
  reused?: boolean;
  mounted?: boolean;
  visible?: boolean;
  frozen?: boolean;
  instanceCount?: number;
  keys?: string[];
};

export type StudyWebEvent =
  | ({ type: 'state' } & StudyWebStateSnapshot)
  | { type: 'load-error'; key: string; url: string; errorCode: number; errorDescription: string }
  | { type: 'fullscreen'; key: string; active: boolean }
  | { type: 'shortcut'; key: 'Ctrl+K' | 'Escape'; viewKey: string };

export type StudyWebBridge = {
  attach: (payload: {
    key: string;
    url: string;
    bounds: StudyWebBounds;
    restoreUrl?: string;
    restoreTimeSec?: number | null;
  }) => Promise<StudyWebStateSnapshot>;
  updateBounds: (bounds: StudyWebBounds) => Promise<boolean>;
  hide: (opts?: { key?: string; pauseVideo?: boolean }) => Promise<StudyWebStateSnapshot | null>;
  freezeFrame: () => Promise<{ dataUrl: string | null; state: StudyWebStateSnapshot | null }>;
  unfreeze: () => Promise<boolean>;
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
  getRuntimeInfo: () => Promise<{
    mode: 'desktop';
    electronVersion: string;
    chromiumVersion: string;
    nodeVersion: string;
    appVersion: string;
  }>;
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
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function getDesktopBridge(): DesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.qDesktop;
}

export function detectPlatformMode(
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
  };
}

export const platform = createPlatformAdapter();
