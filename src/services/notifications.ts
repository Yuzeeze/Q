export type NotificationPermissionState = 'granted' | 'denied' | 'default' | 'unsupported';

export type ActiveTimerTitle = {
  display: string;
  label: string;
  mode: 'focus' | 'short' | 'long';
};

export const DEFAULT_DOCUMENT_TITLE = 'My Learning Workspace';

const MODE_LABELS: Record<ActiveTimerTitle['mode'], string> = {
  focus: '专注',
  short: '短休',
  long: '长休',
};

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]+/gu;
const MAX_TITLE_LABEL_LENGTH = 40;

function getNotificationApi(): typeof Notification | null {
  if (typeof window === 'undefined' || !('Notification' in window)) return null;
  const api = window.Notification;
  return typeof api === 'function' ? api : null;
}

function isPermissionState(value: unknown): value is 'granted' | 'denied' | 'default' {
  return value === 'granted' || value === 'denied' || value === 'default';
}

function cleanSingleLine(value: string, maxLength?: number): string {
  const normalized = value.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/gu, ' ').trim();
  if (maxLength !== undefined && normalized.length > maxLength) {
    return normalized.slice(0, maxLength).trimEnd();
  }
  return normalized;
}

export async function requestNotificationPermission(): Promise<NotificationPermissionState> {
  const api = getNotificationApi();
  if (!api) return 'unsupported';

  try {
    if (api.permission === 'granted' || api.permission === 'denied') {
      return api.permission;
    }
    if (typeof api.requestPermission !== 'function') {
      return isPermissionState(api.permission) ? api.permission : 'unsupported';
    }
    const result = await api.requestPermission();
    return isPermissionState(result) ? result : 'denied';
  } catch {
    return 'denied';
  }
}

export async function notifyFocusComplete(
  title: string,
  body: string,
  options?: { tag?: string; silent?: boolean },
): Promise<boolean> {
  const api = getNotificationApi();
  if (!api) return false;

  try {
    if (api.permission !== 'granted') return false;
    const safeTitle = cleanSingleLine(title, 120) || '专注完成';
    const safeBody = cleanSingleLine(body, 280);
    const notification = new api(safeTitle, {
      body: safeBody,
      tag: options?.tag ?? 'mlw-focus-complete',
      ...(options?.silent !== undefined ? { silent: options.silent } : {}),
    });
    notification.onclick = () => {
      try {
        window.focus();
        notification.close();
      } catch {
        // Ignore restricted focus/close failures.
      }
    };
    return true;
  } catch {
    return false;
  }
}

export function syncDocumentTitle(
  activeTimer?: ActiveTimerTitle | null,
  baseTitle = DEFAULT_DOCUMENT_TITLE,
): void {
  if (typeof document === 'undefined') return;
  const safeBase = cleanSingleLine(baseTitle, 120) || DEFAULT_DOCUMENT_TITLE;
  if (!activeTimer) {
    if (document.title !== safeBase) document.title = safeBase;
    return;
  }

  const display = cleanSingleLine(activeTimer.display, 24);
  if (!display) {
    if (document.title !== safeBase) document.title = safeBase;
    return;
  }

  const modeLabel = MODE_LABELS[activeTimer.mode] ?? MODE_LABELS.focus;
  const label = cleanSingleLine(activeTimer.label, MAX_TITLE_LABEL_LENGTH);
  const nextTitle = label && label !== modeLabel
    ? `${display} · ${modeLabel} · ${label} — ${safeBase}`
    : `${display} · ${modeLabel} — ${safeBase}`;

  if (document.title !== nextTitle) {
    document.title = nextTitle;
  }
}
