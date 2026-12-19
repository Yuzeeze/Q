import { AppError } from './filesystem.ts';
import { fetchSafePublic, isBlockedHostname, isBlockedIp } from './ssrfGuard.ts';
import type { FetchSafePublicOptions } from './ssrfGuard.ts';

import { parseRssFeed, type ParsedRssFeed } from './rssParser.ts';

// Preserve the public entry point used by routes and existing integrations.
export { parseRssFeed, htmlToCleanMarkdown, type ParsedRssFeed, type RssFeedEntry, type RssEnclosure } from './rssParser.ts';
export { clipArticleMarkdown, type ClipArticleInput } from './clipArticle.ts';

const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_CACHE_MAX_ENTRIES = 64;

export interface FetchRssFeedOptions extends FetchSafePublicOptions {
  forceRefresh?: boolean;
  cacheTtlMs?: number;
  now?: () => number;
  cache?: RssFeedCache;
}

export interface FetchRssFeedResult {
  feed: ParsedRssFeed;
  cached: boolean;
  fetchedAt: string;
  finalUrl: string;
}

interface CacheRecord {
  feed: ParsedRssFeed;
  finalUrl: string;
  fetchedAt: string;
  expiresAt: number;
  redirectChainHosts: readonly string[];
}

/**
 * Bounded LRU + TTL cache for parsed feeds (defaults: 10 minutes, max 64 feeds).
 */
export class RssFeedCache {
  readonly #maxEntries: number;
  readonly #defaultTtlMs: number;
  readonly #entries = new Map<string, CacheRecord>();

  constructor(maxEntries = DEFAULT_CACHE_MAX_ENTRIES, defaultTtlMs = DEFAULT_CACHE_TTL_MS) {
    this.#maxEntries = Math.max(1, Math.floor(maxEntries));
    this.#defaultTtlMs = Math.max(1, Math.floor(defaultTtlMs));
  }

  get(key: string, now = Date.now()): CacheRecord | null {
    const existing = this.#entries.get(key);
    if (!existing) return null;
    if (existing.expiresAt <= now) {
      this.#entries.delete(key);
      return null;
    }
    // Promote on hit for LRU order.
    this.#entries.delete(key);
    this.#entries.set(key, existing);
    return existing;
  }

  set(key: string, feed: ParsedRssFeed, finalUrl: string, ttlMs = this.#defaultTtlMs, now = Date.now(),
    redirectChainHosts: readonly string[] = [new URL(finalUrl).hostname]): CacheRecord {
    this.#entries.delete(key);
    if (this.#entries.size >= this.#maxEntries) {
      for (const [entryKey, value] of this.#entries) {
        if (value.expiresAt <= now) {
          this.#entries.delete(entryKey);
        }
      }
    }
    while (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
    const effectiveTtl = Math.max(1, Math.floor(ttlMs));
    const record: CacheRecord = {
      feed,
      finalUrl,
      fetchedAt: new Date(now).toISOString(),
      expiresAt: now + effectiveTtl,
      redirectChainHosts,
    };
    this.#entries.set(key, record);
    return record;
  }

  delete(key: string): void {
    this.#entries.delete(key);
  }

  clear(): void {
    this.#entries.clear();
  }

  get size(): number {
    return this.#entries.size;
  }
}

const defaultFeedCache = new RssFeedCache();

export function clearRssFeedCache(): void {
  defaultFeedCache.clear();
}

function rawAuthorityHasAtSign(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf('://');
  if (schemeEnd === -1) return false;
  const start = schemeEnd + 3;
  let end = rawUrl.length;
  for (const delimiter of ['/', '?', '#', '\\']) {
    const idx = rawUrl.indexOf(delimiter, start);
    if (idx !== -1 && idx < end) end = idx;
  }
  return rawUrl.slice(start, end).includes('@');
}

/**
 * Fetches and parses an RSS/Atom/RDF feed through `fetchSafePublic`, using a bounded
 * 10-minute LRU cache (max 64 feeds) unless `forceRefresh` is true.
 */
export async function fetchRssFeed(
  feedUrl: string,
  options: FetchRssFeedOptions = {},
): Promise<FetchRssFeedResult> {
  if (typeof feedUrl !== 'string' || !feedUrl || feedUrl.length > 4096 || /[\x00-\x1f\x7f]/u.test(feedUrl)) {
    throw new AppError(400, 'invalid_url', '订阅地址格式无效。');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(feedUrl);
  } catch {
    throw new AppError(400, 'invalid_url', '订阅地址格式无效。');
  }

  const allowHttp = options.allowHttp === true;
  if (parsedUrl.protocol !== 'https:' && !(allowHttp && parsedUrl.protocol === 'http:')) {
    throw new AppError(400, 'blocked_protocol', '仅允许访问安全的公开 HTTPS/HTTP 订阅地址。');
  }
  if (parsedUrl.username !== '' || parsedUrl.password !== '' || rawAuthorityHasAtSign(feedUrl)) {
    throw new AppError(400, 'blocked_credentials', '订阅地址不能包含认证凭据。');
  }
  if (parsedUrl.port !== '') {
    throw new AppError(400, 'blocked_port', '订阅地址仅允许使用标准端口（443 / 80）。');
  }
  const bareHost = parsedUrl.hostname.startsWith('[') && parsedUrl.hostname.endsWith(']')
    ? parsedUrl.hostname.slice(1, -1)
    : parsedUrl.hostname;
  if (isBlockedHostname(bareHost) && isBlockedIp(bareHost)) {
    throw new AppError(403, 'blocked_host', '禁止访问本地或内网订阅地址。');
  }

  const canonicalKey = parsedUrl.href;
  const cache = options.cache ?? defaultFeedCache;
  const now = (options.now ?? Date.now)();

  if (!options.forceRefresh) {
    const cached = cache.get(canonicalKey, now);
    if (cached) {
      if (!options.allowedHosts) {
        return {
          feed: cached.feed,
          cached: true,
          fetchedAt: cached.fetchedAt,
          finalUrl: cached.finalUrl,
        };
      }
      const normalizedAllowed = new Set([...options.allowedHosts].map((h) => h.toLowerCase().replace(/\.$/u, '')));
      const reqHost = bareHost.toLowerCase().replace(/\.$/u, '');
      const finalHost = new URL(cached.finalUrl).hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '');
      if (normalizedAllowed.has(reqHost) && normalizedAllowed.has(finalHost)
        && cached.redirectChainHosts.every((host) => normalizedAllowed.has(host))) {
        return {
          feed: cached.feed,
          cached: true,
          fetchedAt: cached.fetchedAt,
          finalUrl: cached.finalUrl,
        };
      }
    }
  }

  const response = await fetchSafePublic(feedUrl, {
    ...options,
    accept:
      options.accept ??
      'application/rss+xml, application/atom+xml, application/rdf+xml, application/xml, text/xml;q=0.9, */*;q=0.1',
  });

  if (response.status < 200 || response.status >= 300) {
    throw new AppError(502, 'feed_http_error', `订阅源返回异常状态码（${response.status}）。`);
  }

  const feed = parseRssFeed(response.text, response.url);
  const record = cache.set(canonicalKey, feed, response.url, options.cacheTtlMs, (options.now ?? Date.now)(), response.redirectChainHosts);
  return {
    feed: record.feed,
    cached: false,
    fetchedAt: record.fetchedAt,
    finalUrl: record.finalUrl,
  };
}
