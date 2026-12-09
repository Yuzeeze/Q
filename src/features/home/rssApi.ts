import { api, isPagesDemo } from '../../services/api.ts';
import type { RssFeedEntry } from '../../../server/rssProxy.ts';
import type { RssState, RssStatePatch } from '../../../server/rssState.ts';
import type { FileLocation } from '../../../shared/actions.ts';
import { sanitizeOpmlUrl } from '../../../shared/opml.ts';

export type RssArticle = Omit<RssFeedEntry, 'contentHtml'> & { markdown: string };
export type LoadedFeed = { feedTitle: string; feedUrl: string; fetchedAt: string; cached: boolean; entries: RssArticle[] };
const recentFeeds = new Map<string, LoadedFeed>();
export async function fetchRss(url: string, force: boolean, signal?: AbortSignal) {
  const feed = await api<LoadedFeed>('/api/rss/fetch', 'POST', { url, force }, signal);
  if (!signal?.aborted) {
    recentFeeds.delete(url);
    recentFeeds.set(url, feed);
    if (recentFeeds.size > 16) recentFeeds.delete(recentFeeds.keys().next().value!);
  }
  return feed;
}
export function searchCachedRss(query: string) {
  const terms = query.toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  if (!terms.length) return [];
  return [...recentFeeds.values()].reverse().flatMap((feed) => feed.entries.flatMap((item) => {
    const url = sanitizeOpmlUrl(item.url);
    const text = (item.title + ' ' + item.summary).toLocaleLowerCase();
    return url && terms.every((term) => text.includes(term)) ? [{ id: item.id, title: item.title, url, source: feed.feedTitle }] : [];
  })).slice(0, 8);
}
export const clipRss = (rootId: string, folder: string, article: {
  title: string; url: string; markdown: string; author?: string; source?: string; publishedAt?: string;
}, fetchFullPage: boolean) => api<{ location: FileLocation; bytes: number }>('/api/rss/clip', 'POST', { rootId, folder, article, fetchFullPage });

const stateKey = 'mlw-rss-reader-state';
export async function loadRssState(signal?: AbortSignal): Promise<RssState> {
  if (!isPagesDemo) return api<RssState>('/api/rss/state', 'GET', undefined, signal);
  try {
    const state = JSON.parse(localStorage.getItem(stateKey) || '{}');
    return {
      readIds: Array.isArray(state.readIds) ? state.readIds.filter((id: unknown) => typeof id === 'string').slice(-1000) : [],
      starredIds: Array.isArray(state.starredIds) ? state.starredIds.filter((id: unknown) => typeof id === 'string').slice(-1000) : [],
    };
  } catch { return { readIds: [], starredIds: [] }; }
}
export async function updateRssState(patch: RssStatePatch): Promise<RssState> {
  if (!isPagesDemo) return api<RssState>('/api/rss/state', 'PUT', patch);
  const current = await loadRssState();
  const readIds = [...new Set([...current.readIds, ...(patch.markRead ?? [])])].filter((id) => !patch.markUnread?.includes(id)).slice(-1000);
  const starredIds = [...new Set([...current.starredIds, ...(patch.starIds ?? [])])].filter((id) => !patch.unstarIds?.includes(id)).slice(-1000);
  const next = { readIds, starredIds };
  localStorage.setItem(stateKey, JSON.stringify(next));
  return next;
}
