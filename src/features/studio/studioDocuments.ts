import type { Home } from '../../../shared/home.ts';
import { formatMediaTimestamp, type StudioSource, type StudioCard } from '../../../shared/studio.ts';

export type StudioDocumentRef =
  | {
      kind: 'markdown';
      rootId: string;
      path: string;
      title: string;
    }
  | {
      kind: 'pdf';
      rootId: string;
      path: string;
      title: string;
      page?: number;
    }
  | {
      kind: 'web';
      resourceId: string;
      url: string;
      title: string;
    };

export function studioDocKey(doc: StudioDocumentRef): string {
  return doc.kind === 'web' ? `web:${doc.resourceId}` : `${doc.kind}:${doc.rootId}/${doc.path}`;
}

export function buildStagedLabel(source: StudioSource): string {
  if (source.surface === 'pdf') {
    return `${source.title}${source.page ? ` 第 ${source.page} 页` : ''}`;
  }
  if (source.surface === 'markdown') {
    return `${source.title}${source.heading ? ` · ${source.heading}` : ''}`;
  }
  if (source.surface === 'web') {
    const time = formatMediaTimestamp(source.timestampSec);
    if (source.isVideo || time) {
      return `${source.title}${source.episode ? ` ${source.episode}` : ''}${time ? ` ${time}` : ''}`;
    }
    return source.title;
  }
  return source.title;
}

function sourceFingerprint(source: StudioSource): string {
  if (source.surface === 'web') {
    return `web:${source.resourceId ?? ''}:${source.url ?? ''}:${source.episode ?? ''}:${typeof source.timestampSec === 'number' ? Math.floor(source.timestampSec) : ''}:${source.quote.slice(0, 40)}`;
  }
  return `${source.surface}:${source.rootId ?? ''}:${source.path ?? ''}:${source.page ?? ''}:${source.heading ?? ''}:${source.quote.slice(0, 40)}`;
}

export function appendExtraSource(card: StudioCard, incoming?: StudioSource): StudioSource[] | undefined {
  if (!incoming || incoming.surface === 'free') return card.extraSources;
  const fp = sourceFingerprint(incoming);
  if (sourceFingerprint(card.source) === fp) return card.extraSources;
  const existing = card.extraSources ?? [];
  if (existing.some((s) => sourceFingerprint(s) === fp)) return existing;
  return [...existing.slice(-7), incoming];
}

export type ReviewAnchor = NonNullable<NonNullable<Home['reviewItems']>[number]['anchor']>;

export function reviewAnchorFor(source: StudioSource): ReviewAnchor | undefined {
  if ((source.surface !== 'markdown' && source.surface !== 'pdf') || !source.rootId || !source.path) return;
  return {
    kind: source.surface,
    location: { rootId: source.rootId, path: source.path },
    title: source.title.slice(0, 160),
    ...(source.page ? { page: source.page } : {}),
    ...(source.heading ? { heading: source.heading } : {}),
    ...(source.quote ? { excerpt: source.quote.slice(0, 220) } : {}),
  };
}
