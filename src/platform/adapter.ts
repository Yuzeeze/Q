export type PlatformMode = 'desktop' | 'web' | 'pages';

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
