import type { AiSkill, SourceAnchor } from '../../../shared/ai.ts';

export type WorkbenchTab =
  | { id: string; kind: 'markdown'; rootId: string; path: string; title: string; jumpLine?: number; jumpNonce?: number }
  | { id: string; kind: 'pdf'; rootId: string; path: string; title: string; jumpPage?: number; jumpNonce?: number }
  | { id: string; kind: 'video'; rootId: string; path: string; title: string; jumpTime?: number; jumpNonce?: number }
  | { id: string; kind: 'web'; url: string; title: string; jumpTime?: number; jumpNonce?: number };

export type DocumentContextSnapshot = {
  anchor: SourceAnchor;
  selectionText: string;
  sectionText: string;
  outlineText: string;
};

export type InlineAskAction = {
  skill?: AiSkill;
  mode: 'api' | 'web';
  webTargetId?: string;
  context: DocumentContextSnapshot;
};

export function tabKey(tab: Pick<WorkbenchTab, 'kind'> & { rootId?: string; path?: string; url?: string }): string {
  if (tab.kind === 'web') return 'web:' + tab.url;
  return tab.kind + ':' + tab.rootId + '/' + tab.path;
}

export function formatSeconds(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  if (hours > 0) {
    return [hours, minutes, seconds].map((part) => String(part).padStart(2, '0')).join(':');
  }
  return [minutes, seconds].map((part) => String(part).padStart(2, '0')).join(':');
}

export function parseTimestamp(label: string): number | undefined {
  const parts = label.trim().split(':').map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0)) return;
  if (parts.length === 2 && parts[1] < 60) return parts[0] * 60 + parts[1];
  if (parts.length === 3 && parts[1] < 60 && parts[2] < 60) return parts[0] * 3600 + parts[1] * 60 + parts[2];
}
