import { AppError } from './filesystem.ts';
import { fetchSafePublic, isBlockedHostname, isBlockedIp } from './ssrfGuard.ts';
import type { FetchSafePublicOptions } from './ssrfGuard.ts';

const MAX_FEED_INPUT_CHARS = 4 * 1024 * 1024;
const MAX_HTML_INPUT_CHARS = 512 * 1024;
const MAX_ENTRIES = 80;
const MAX_TITLE_LENGTH = 500;
const MAX_SUMMARY_LENGTH = 600;
const MAX_CONTENT_HTML_LENGTH = 60_000;
const MAX_AUTHOR_LENGTH = 240;
const MAX_CATEGORY_COUNT = 16;
const MAX_CATEGORY_LENGTH = 80;
const MAX_URL_LENGTH = 2048;

const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_CACHE_MAX_ENTRIES = 64;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
  times: '×',
  divide: '÷',
  plusmn: '±',
  larr: '←',
  rarr: '→',
  laquo: '«',
  raquo: '»',
};

const DROP_SUBTREE_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'iframe',
  'object',
  'embed',
  'applet',
  'svg',
  'math',
  'canvas',
  'template',
  'nav',
  'footer',
  'form',
  'button',
  'input',
  'select',
  'textarea',
  'head',
  'title',
  'base',
  'link',
  'meta',
  'frame',
  'frameset',
  'portal',
]);

const SAFE_FEED_HTML_TAGS = new Set([
  'p',
  'br',
  'hr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'ins',
  'sub',
  'sup',
  'mark',
  'small',
  'code',
  'pre',
  'kbd',
  'samp',
  'blockquote',
  'q',
  'cite',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'a',
  'img',
  'figure',
  'figcaption',
  'picture',
  'div',
  'span',
  'section',
  'article',
  'main',
  'header',
  'aside',
  'details',
  'summary',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'colgroup',
  'col',
  'abbr',
  'time',
  'ruby',
  'rt',
  'rp',
]);

const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'frame',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const IMAGE_SOURCE_ATTRS = ['data-src', 'data-original', 'data-actualsrc', 'data-lazy-src', 'src'] as const;

export interface RssEnclosure {
  url: string;
  type: string;
  kind: 'audio' | 'video' | 'image';
  length?: number;
}

export interface RssFeedEntry {
  id: string;
  title: string;
  url: string;
  summary: string;
  contentHtml: string;
  publishedAt?: string;
  author?: string;
  categories: string[];
  enclosure?: RssEnclosure;
  thumbnail?: string;
}

export interface ParsedRssFeed {
  format: 'rss' | 'atom' | 'rdf';
  title: string;
  url?: string;
  description?: string;
  updatedAt?: string;
  entries: RssFeedEntry[];
}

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

export interface ClipArticleInput {
  title: string;
  url: string;
  source?: string;
  author?: string;
  publishedAt?: string;
  clippedAt?: string;
  tags?: readonly string[];
  markdown: string;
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

function decodeEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,10});/gu, (match, token: string) => {
    if (token.startsWith('#x') || token.startsWith('#X')) {
      const code = Number.parseInt(token.slice(2), 16);
      if (code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
      return String.fromCodePoint(code);
    }
    if (token.startsWith('#')) {
      const code = Number.parseInt(token.slice(1), 10);
      if (code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[token.toLowerCase()] ?? match;
  });
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return value.slice(0, maxLength).trimEnd();
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/gu, ' ').trim();
}

function resolveSafeHttpUrl(raw: string | undefined, baseUrl?: string): string | undefined {
  if (!raw) return undefined;
  const decoded = decodeEntities(raw).trim();
  if (!decoded || decoded.length > MAX_URL_LENGTH) return undefined;
  // Reject control characters other than tabs/newlines that WHATWG URL handles carefully,
  // and immediately block explicit non-http(s) schemes (even with whitespace obfuscation).
  const compact = decoded.replace(/[\x00-\x20]+/gu, '');
  if (!compact) return undefined;
  try {
    const resolved = baseUrl ? new URL(decoded, baseUrl) : new URL(decoded);
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return undefined;
    if (resolved.href.length > MAX_URL_LENGTH) return undefined;
    return resolved.href;
  } catch {
    return undefined;
  }
}

function resolveMarkdownUrl(raw: string | undefined, baseUrl?: string): string | undefined {
  if (!raw) return undefined;
  const decoded = decodeEntities(raw).trim();
  if (!decoded || decoded.length > MAX_URL_LENGTH) return undefined;
  const compact = decoded.replace(/[\x00-\x20]+/gu, '');
  if (!compact) return undefined;
  if (compact.startsWith('//')) {
    return resolveSafeHttpUrl(compact, baseUrl ?? 'https://example.invalid');
  }
  const hasAbsolute = resolveSafeHttpUrl(decoded, baseUrl);
  if (hasAbsolute) return hasAbsolute;
  // Without a baseUrl, allow clean relative URLs only when they carry no scheme prefix.
  if (!baseUrl && (decoded.startsWith('/') || decoded.startsWith('./') || decoded.startsWith('../') || decoded.startsWith('#'))) {
    const schemeProbe = compact.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/u);
    if (schemeProbe) return undefined;
    if (/[\x00-\x1f\x7f]/u.test(decoded)) return undefined;
    return decoded;
  }
  return undefined;
}

function decodeXmlNodeText(raw: string): string {
  if (!raw.includes('<![CDATA[')) {
    return decodeEntities(raw);
  }
  let result = '';
  let cursor = 0;
  while (cursor < raw.length) {
    const start = raw.indexOf('<![CDATA[', cursor);
    if (start === -1) {
      result += decodeEntities(raw.slice(cursor));
      break;
    }
    if (start > cursor) {
      result += decodeEntities(raw.slice(cursor, start));
    }
    const contentStart = start + 9;
    const end = raw.indexOf(']]>', contentStart);
    if (end === -1) {
      result += raw.slice(contentStart);
      break;
    }
    result += raw.slice(contentStart, end);
    cursor = end + 3;
  }
  return result;
}

function stripXmlCommentsOutsideCdata(xml: string): string {
  let out = '';
  let cursor = 0;
  while (cursor < xml.length) {
    const cdataStart = xml.indexOf('<![CDATA[', cursor);
    const commentStart = xml.indexOf('<!--', cursor);

    if (commentStart === -1) {
      out += xml.slice(cursor);
      break;
    }
    if (cdataStart !== -1 && cdataStart < commentStart) {
      const cdataEnd = xml.indexOf(']]>', cdataStart + 9);
      if (cdataEnd === -1) {
        out += xml.slice(cursor);
        break;
      }
      out += xml.slice(cursor, cdataEnd + 3);
      cursor = cdataEnd + 3;
      continue;
    }
    out += xml.slice(cursor, commentStart);
    const commentEnd = xml.indexOf('-->', commentStart + 4);
    if (commentEnd === -1) break;
    cursor = commentEnd + 3;
  }
  return out;
}

function isTagNameBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function findTagOpenEnd(input: string, openIndex: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = openIndex + 1; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function parseAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = attrText.length;
  while (i < len) {
    while (i < len && /[\s/]/u.test(attrText[i])) i += 1;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/u.test(attrText[i])) i += 1;
    const name = attrText.slice(nameStart, i).toLowerCase();
    while (i < len && /\s/u.test(attrText[i])) i += 1;
    if (!name) {
      i += 1;
      continue;
    }
    if (i < len && attrText[i] === '=') {
      i += 1;
      while (i < len && /\s/u.test(attrText[i])) i += 1;
      if (i < len && (attrText[i] === '"' || attrText[i] === "'")) {
        const quote = attrText[i];
        i += 1;
        const valStart = i;
        while (i < len && attrText[i] !== quote) i += 1;
        attrs[name] = decodeEntities(attrText.slice(valStart, i));
        if (i < len) i += 1;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/u.test(attrText[i])) i += 1;
        attrs[name] = decodeEntities(attrText.slice(valStart, i));
      }
    } else {
      attrs[name] = '';
    }
  }
  return attrs;
}

interface XmlElementMatch {
  attrs: Record<string, string>;
  inner: string;
  selfClosing: boolean;
  start: number;
  end: number;
}

function asciiLower(input: string): string {
  // 1-to-1 UTF-16 ASCII lowercasing so index positions match the original string
  // even when Unicode characters like U+0130 ('İ' -> 'i\u0307') are present.
  return input.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/**
 * Linear-time XML element finder respecting CDATA sections and nested same-named tags.
 */
function findElements(xml: string, tagName: string, limit = Infinity): XmlElementMatch[] {
  const lowerXml = asciiLower(xml);
  const target = asciiLower(tagName);
  const openToken = `<${target}`;
  const closeToken = `</${target}`;
  const matches: XmlElementMatch[] = [];
  let cursor = 0;

  while (cursor < xml.length && matches.length < limit) {
    const cdataIdx = xml.indexOf('<![CDATA[', cursor);
    const openIdx = lowerXml.indexOf(openToken, cursor);
    if (openIdx === -1) break;
    if (cdataIdx !== -1 && cdataIdx < openIdx) {
      const cdataEnd = xml.indexOf(']]>', cdataStartEnd(cdataIdx));
      if (cdataEnd === -1) break;
      cursor = cdataEnd + 3;
      continue;
    }
    if (!isTagNameBoundary(xml[openIdx + openToken.length])) {
      cursor = openIdx + openToken.length;
      continue;
    }
    const openEnd = findTagOpenEnd(xml, openIdx);
    if (openEnd === -1) break;

    const rawHeader = xml.slice(openIdx + openToken.length, openEnd);
    const trimmedHeader = rawHeader.trimEnd();
    const selfClosing = trimmedHeader.endsWith('/');
    const attrs = parseAttributes(selfClosing ? trimmedHeader.slice(0, -1) : trimmedHeader);

    if (selfClosing) {
      matches.push({ attrs, inner: '', selfClosing: true, start: openIdx, end: openEnd + 1 });
      cursor = openEnd + 1;
      continue;
    }

    let depth = 1;
    let scan = openEnd + 1;
    let closeStart = -1;
    let closeEnd = -1;

    while (scan < xml.length && depth > 0) {
      const nextCdata = xml.indexOf('<![CDATA[', scan);
      const nextOpen = lowerXml.indexOf(openToken, scan);
      const nextClose = lowerXml.indexOf(closeToken, scan);

      if (nextClose === -1) break;
      if (nextCdata !== -1 && nextCdata < nextClose && (nextOpen === -1 || nextCdata < nextOpen)) {
        const cdataEnd = xml.indexOf(']]>', nextCdata + 9);
        if (cdataEnd === -1) break;
        scan = cdataEnd + 3;
        continue;
      }
      if (nextOpen !== -1 && nextOpen < nextClose) {
        if (isTagNameBoundary(xml[nextOpen + openToken.length])) {
          const nestedEnd = findTagOpenEnd(xml, nextOpen);
          if (nestedEnd === -1) break;
          if (!xml.slice(nextOpen + openToken.length, nestedEnd).trimEnd().endsWith('/')) {
            depth += 1;
          }
          scan = nestedEnd + 1;
          continue;
        }
        scan = nextOpen + openToken.length;
        continue;
      }
      if (isTagNameBoundary(xml[nextClose + closeToken.length])) {
        const endGt = xml.indexOf('>', nextClose + closeToken.length);
        if (endGt === -1) break;
        depth -= 1;
        if (depth === 0) {
          closeStart = nextClose;
          closeEnd = endGt + 1;
          break;
        }
        scan = endGt + 1;
        continue;
      }
      scan = nextClose + closeToken.length;
    }

    if (closeStart === -1 || closeEnd === -1) {
      cursor = openEnd + 1;
      continue;
    }

    matches.push({
      attrs,
      inner: xml.slice(openEnd + 1, closeStart),
      selfClosing: false,
      start: openIdx,
      end: closeEnd,
    });
    cursor = closeEnd;
  }

  return matches;
}

function cdataStartEnd(cdataIdx: number): number {
  return cdataIdx + 9;
}

function findFirstElement(xml: string, tagNames: readonly string[]): XmlElementMatch | null {
  for (const name of tagNames) {
    const found = findElements(xml, name, 1)[0];
    if (found) return found;
  }
  return null;
}

function removeElements(xml: string, tagName: string): string {
  const found = findElements(xml, tagName);
  if (found.length === 0) return xml;
  let result = '';
  let cursor = 0;
  for (const match of found) {
    result += xml.slice(cursor, match.start);
    cursor = match.end;
  }
  result += xml.slice(cursor);
  return result;
}

function looksLikeHtmlTagStart(input: string, ltIndex: number): boolean {
  const next = input[ltIndex + 1];
  if (!next) return false;
  if (/[a-zA-Z!?]/u.test(next)) return true;
  if (next === '/') {
    const afterSlash = input[ltIndex + 2];
    return afterSlash !== undefined && /[a-zA-Z]/u.test(afterSlash);
  }
  return false;
}

function stripDroppedHtmlSubtrees(html: string): string {
  let out = '';
  let i = 0;
  const len = html.length;
  const dropStack: string[] = [];

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      if (dropStack.length === 0) out += html.slice(i);
      break;
    }
    if (dropStack.length === 0) {
      out += html.slice(i, lt);
    }

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }

    if (!looksLikeHtmlTagStart(html, lt)) {
      if (dropStack.length === 0) out += '<';
      i = lt + 1;
      continue;
    }

    const gt = findTagOpenEnd(html, lt);
    if (gt === -1) {
      // Unterminated tag at EOF — drop safely if inside script/style or suspicious markup.
      break;
    }

    const body = html.slice(lt + 1, gt);
    const tagMatch = body.match(/^(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)/u);
    if (!tagMatch) {
      if (dropStack.length === 0) out += html.slice(lt, gt + 1);
      i = gt + 1;
      continue;
    }

    const isClose = tagMatch[1] === '/';
    const name = tagMatch[2].toLowerCase();
    const selfClosing = !isClose && (body.trimEnd().endsWith('/') || VOID_HTML_TAGS.has(name));

    if (dropStack.length > 0) {
      const top = dropStack[dropStack.length - 1];
      if (isClose && name === top) {
        dropStack.pop();
      } else if (!isClose && !selfClosing && name === top && name !== 'script' && name !== 'style') {
        dropStack.push(name);
      }
      i = gt + 1;
      continue;
    }

    if (!isClose && DROP_SUBTREE_TAGS.has(name)) {
      if (!selfClosing) dropStack.push(name);
      i = gt + 1;
      continue;
    }

    out += html.slice(lt, gt + 1);
    i = gt + 1;
  }

  return out;
}

function pickBestImageSrc(attrs: Record<string, string>, baseUrl?: string): string | undefined {
  for (const attr of IMAGE_SOURCE_ATTRS) {
    const raw = attrs[attr];
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase().startsWith('data:')) continue;
    const resolved = resolveMarkdownUrl(trimmed, baseUrl);
    if (resolved) return resolved;
  }
  return undefined;
}

/**
 * Strips dangerous active tags/event-handlers from feed HTML while promoting WeChat
 * lazy-load `data-src` attributes to safe `src` URLs.
 */
function sanitizeFeedHtml(rawHtml: string, baseUrl?: string): string {
  const bounded = rawHtml.length > MAX_HTML_INPUT_CHARS ? rawHtml.slice(0, MAX_HTML_INPUT_CHARS) : rawHtml;
  const cleaned = stripDroppedHtmlSubtrees(bounded);
  let out = '';
  let i = 0;

  while (i < cleaned.length) {
    const lt = cleaned.indexOf('<', i);
    if (lt === -1) {
      out += cleaned.slice(i);
      break;
    }
    out += cleaned.slice(i, lt);
    if (!looksLikeHtmlTagStart(cleaned, lt)) {
      out += '&lt;';
      i = lt + 1;
      continue;
    }
    const gt = findTagOpenEnd(cleaned, lt);
    if (gt === -1) break;

    const inside = cleaned.slice(lt + 1, gt);
    const tagMatch = inside.match(/^(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)([\s\S]*)$/u);
    if (!tagMatch) {
      i = gt + 1;
      continue;
    }
    const isClose = tagMatch[1] === '/';
    const name = asciiLower(tagMatch[2]);
    const rest = tagMatch[3] ?? '';
    const selfClosing = !isClose && (rest.trimEnd().endsWith('/') || VOID_HTML_TAGS.has(name));

    if (!SAFE_FEED_HTML_TAGS.has(name)) {
      i = gt + 1;
      continue;
    }

    if (isClose) {
      if (!VOID_HTML_TAGS.has(name)) {
        out += `</${name}>`;
      }
      i = gt + 1;
      continue;
    }

    const attrs = parseAttributes(rest.trimEnd().endsWith('/') ? rest.trimEnd().slice(0, -1) : rest);
    const safeAttrs: string[] = [];

    if (name === 'img') {
      const src = pickBestImageSrc(attrs, baseUrl);
      if (src) safeAttrs.push(`src="${escapeHtmlAttr(src)}"`);
      if (attrs.alt) safeAttrs.push(`alt="${escapeHtmlAttr(attrs.alt)}"`);
      if (attrs.title) safeAttrs.push(`title="${escapeHtmlAttr(attrs.title)}"`);
    } else if (name === 'a') {
      const href = resolveMarkdownUrl(attrs.href, baseUrl);
      if (href) safeAttrs.push(`href="${escapeHtmlAttr(href)}"`);
      if (attrs.title) safeAttrs.push(`title="${escapeHtmlAttr(attrs.title)}"`);
    } else {
      for (const [key, value] of Object.entries(attrs)) {
        if (key === 'class' || key === 'title' || key === 'alt' || key === 'start' || key === 'lang' || key === 'colspan' || key === 'rowspan') {
          safeAttrs.push(`${key}="${escapeHtmlAttr(value)}"`);
        }
      }
    }

    const attrPart = safeAttrs.length > 0 ? ` ${safeAttrs.join(' ')}` : '';
    out += selfClosing ? `<${name}${attrPart} />` : `<${name}${attrPart}>`;
    i = gt + 1;
  }

  return truncateText(out.trim(), MAX_CONTENT_HTML_LENGTH);
}

function htmlToPlainText(html: string): string {
  const withoutSubtrees = stripDroppedHtmlSubtrees(html);
  let out = '';
  let i = 0;
  while (i < withoutSubtrees.length) {
    const lt = withoutSubtrees.indexOf('<', i);
    if (lt === -1) {
      out += decodeEntities(withoutSubtrees.slice(i));
      break;
    }
    out += decodeEntities(withoutSubtrees.slice(i, lt));
    if (!looksLikeHtmlTagStart(withoutSubtrees, lt)) {
      out += '<';
      i = lt + 1;
      continue;
    }
    const gt = findTagOpenEnd(withoutSubtrees, lt);
    if (gt === -1) break;
    out += ' ';
    i = gt + 1;
  }
  return collapseWhitespace(out);
}

function escapeMarkdownBrackets(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll('[', '\\[').replaceAll(']', '\\]');
}

function formatMarkdownUrl(url: string): string {
  if (/[\s()<>]/u.test(url)) {
    return `<${url.replaceAll('<', '%3C').replaceAll('>', '%3E')}>`;
  }
  return url;
}

function wrapInlineCode(code: string): string {
  const normalized = code.replace(/\r?\n/gu, ' ').trim();
  if (!normalized) return '';
  let maxRun = 0;
  let run = 0;
  for (const ch of normalized) {
    if (ch === '`') {
      run += 1;
      if (run > maxRun) maxRun = run;
    } else {
      run = 0;
    }
  }
  const fence = '`'.repeat(maxRun + 1);
  const needsSpace = normalized.startsWith('`') || normalized.endsWith('`');
  return needsSpace ? `${fence} ${normalized} ${fence}` : `${fence}${normalized}${fence}`;
}

function wrapCodeBlock(code: string, lang: string): string {
  const body = code.replace(/\r\n?/gu, '\n').replace(/^\n+|\n+$/gu, '');
  let maxRun = 2;
  for (const match of body.matchAll(/`{3,}/gu)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = '`'.repeat(maxRun + 1);
  const safeLang = lang.replace(/[^a-zA-Z0-9_+#.-]/gu, '').slice(0, 32);
  return `\n\n${fence}${safeLang}\n${body}\n${fence}\n\n`;
}

interface ListFrame {
  kind: 'ul' | 'ol';
  index: number;
}

interface LinkFrame {
  href?: string;
  buffer: string;
}

/**
 * Converts untrusted article HTML into crisp, readable offline Markdown.
 * Strips active/boilerplate subtrees (`script`, `style`, `iframe`, `nav`, `footer`,
 * `form`, comments, event handlers), promotes lazy-load `data-src` images, and
 * rejects `javascript:` / `data:` / `vbscript:` URLs.
 */
export function htmlToCleanMarkdown(html: string, baseUrl?: string): string {
  if (typeof html !== 'string' || !html.trim()) return '';
  const bounded = html.length > MAX_HTML_INPUT_CHARS ? html.slice(0, MAX_HTML_INPUT_CHARS) : html;
  const cleaned = stripDroppedHtmlSubtrees(bounded);

  const outputStack: string[] = [''];
  const listStack: ListFrame[] = [];
  const linkStack: LinkFrame[] = [];
  const headingStack: number[] = [];
  const inlineStack: Array<'strong' | 'em' | 'del'> = [];

  let inPre = false;
  let preLang = '';
  let preBuffer = '';
  let inInlineCode = false;
  let inlineCodeBuffer = '';
  let blockquoteDepth = 0;

  const appendText = (chunk: string) => {
    if (!chunk) return;
    if (inPre) {
      preBuffer += chunk;
      return;
    }
    if (inInlineCode) {
      inlineCodeBuffer += chunk;
      return;
    }
    if (linkStack.length > 0) {
      linkStack[linkStack.length - 1].buffer += escapeMarkdownBrackets(chunk);
      return;
    }
    outputStack[outputStack.length - 1] += chunk;
  };

  const append = (chunk: string) => {
    if (!chunk) return;
    if (inPre) {
      preBuffer += chunk;
      return;
    }
    if (inInlineCode) {
      inlineCodeBuffer += chunk;
      return;
    }
    if (linkStack.length > 0) {
      linkStack[linkStack.length - 1].buffer += chunk;
      return;
    }
    outputStack[outputStack.length - 1] += chunk;
  };

  const ensureBlankLine = () => {
    if (inPre || inInlineCode || linkStack.length > 0) return;
    const top = outputStack[outputStack.length - 1];
    if (!top) return;
    if (top.endsWith('\n\n')) return;
    if (top.endsWith('\n')) {
      outputStack[outputStack.length - 1] += '\n';
    } else {
      outputStack[outputStack.length - 1] += '\n\n';
    }
  };

  const ensureNewLine = () => {
    if (inPre || inInlineCode || linkStack.length > 0) return;
    const top = outputStack[outputStack.length - 1];
    if (!top || top.endsWith('\n')) return;
    outputStack[outputStack.length - 1] += '\n';
  };

  let i = 0;
  while (i < cleaned.length) {
    const lt = cleaned.indexOf('<', i);
    if (lt === -1) {
      const text = decodeEntities(cleaned.slice(i));
      appendText(inPre || inInlineCode ? text : text.replace(/\s+/gu, ' '));
      break;
    }

    if (lt > i) {
      const text = decodeEntities(cleaned.slice(i, lt));
      appendText(inPre || inInlineCode ? text : text.replace(/\s+/gu, ' '));
    }

    if (!looksLikeHtmlTagStart(cleaned, lt)) {
      appendText('<');
      i = lt + 1;
      continue;
    }

    const gt = findTagOpenEnd(cleaned, lt);
    if (gt === -1) break;

    const inside = cleaned.slice(lt + 1, gt);
    const match = inside.match(/^(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)([\s\S]*)$/u);
    if (!match) {
      i = gt + 1;
      continue;
    }

    const isClose = match[1] === '/';
    const tag = match[2].toLowerCase();
    const rest = match[3] ?? '';
    const selfClosing = !isClose && rest.trimEnd().endsWith('/');
    const attrs = isClose ? {} : parseAttributes(selfClosing ? rest.trimEnd().slice(0, -1) : rest);

    if (inPre) {
      if (!isClose && tag === 'code' && !preLang && attrs.class) {
        const langMatch = attrs.class.match(/(?:language-|lang-)([a-zA-Z0-9_+#.-]+)/iu);
        if (langMatch) preLang = langMatch[1];
      } else if (!isClose && tag === 'br') {
        preBuffer += '\n';
      } else if (isClose && tag === 'pre') {
        inPre = false;
        const block = wrapCodeBlock(preBuffer, preLang);
        preBuffer = '';
        preLang = '';
        outputStack[outputStack.length - 1] += block;
      }
      i = gt + 1;
      continue;
    }

    if (inInlineCode) {
      if (isClose && tag === 'code') {
        inInlineCode = false;
        const rendered = wrapInlineCode(inlineCodeBuffer);
        inlineCodeBuffer = '';
        append(rendered);
      } else if (!isClose && tag === 'br') {
        inlineCodeBuffer += ' ';
      }
      i = gt + 1;
      continue;
    }

    if (/^h[1-6]$/u.test(tag)) {
      const level = Number(tag[1]);
      if (!isClose) {
        ensureBlankLine();
        headingStack.push(level);
        outputStack.push('');
      } else if (headingStack.length > 0) {
        const poppedLevel = headingStack.pop() ?? level;
        const text = collapseWhitespace(outputStack.pop() ?? '');
        if (text) {
          ensureBlankLine();
          outputStack[outputStack.length - 1] += `${'#'.repeat(poppedLevel)} ${text}\n\n`;
        }
      }
    } else if (tag === 'pre') {
      if (!isClose && !selfClosing) {
        ensureBlankLine();
        inPre = true;
        preLang = '';
        preBuffer = '';
        if (attrs.class) {
          const langMatch = attrs.class.match(/(?:language-|lang-)([a-zA-Z0-9_+#.-]+)/iu);
          if (langMatch) preLang = langMatch[1];
        }
      }
    } else if (tag === 'code') {
      if (!isClose && !selfClosing) {
        inInlineCode = true;
        inlineCodeBuffer = '';
      }
    } else if (tag === 'blockquote') {
      if (!isClose && !selfClosing) {
        ensureBlankLine();
        blockquoteDepth += 1;
        outputStack.push('');
      } else if (isClose && blockquoteDepth > 0) {
        blockquoteDepth -= 1;
        const rawQuote = (outputStack.pop() ?? '').trim();
        if (rawQuote) {
          const quoted = rawQuote
            .split('\n')
            .map((line) => (line.trim() ? `> ${line}` : '>'))
            .join('\n');
          ensureBlankLine();
          outputStack[outputStack.length - 1] += `${quoted}\n\n`;
        }
      }
    } else if (tag === 'ul' || tag === 'ol') {
      if (!isClose && !selfClosing) {
        if (listStack.length === 0) ensureBlankLine();
        else ensureNewLine();
        const startAttr = tag === 'ol' && attrs.start ? Number.parseInt(attrs.start, 10) : 1;
        listStack.push({
          kind: tag,
          index: Number.isInteger(startAttr) && startAttr > 0 ? startAttr : 1,
        });
      } else if (isClose && listStack.length > 0) {
        listStack.pop();
        if (listStack.length === 0) ensureBlankLine();
        else ensureNewLine();
      }
    } else if (tag === 'li') {
      if (!isClose) {
        ensureNewLine();
        const depth = Math.max(0, listStack.length - 1);
        const frame = listStack[listStack.length - 1];
        const indent = '  '.repeat(depth);
        if (frame?.kind === 'ol') {
          const bullet = `${indent}${frame.index}. `;
          frame.index += 1;
          outputStack[outputStack.length - 1] += bullet;
        } else {
          outputStack[outputStack.length - 1] += `${indent}- `;
        }
      } else {
        ensureNewLine();
      }
    } else if (tag === 'a') {
      if (!isClose && !selfClosing) {
        linkStack.push({
          href: resolveMarkdownUrl(attrs.href, baseUrl),
          buffer: '',
        });
      } else if (isClose && linkStack.length > 0) {
        const frame = linkStack.pop();
        if (frame) {
          const label = collapseWhitespace(frame.buffer);
          if (frame.href && label) {
            append(`[${label}](${formatMarkdownUrl(frame.href)})`);
          } else if (frame.href) {
            append(`<${frame.href}>`);
          } else if (label) {
            append(label.replaceAll('\\[', '[').replaceAll('\\]', ']').replaceAll('\\\\', '\\'));
          }
        }
      }
    } else if (tag === 'img') {
      if (!isClose) {
        const src = pickBestImageSrc(attrs, baseUrl);
        if (src) {
          const alt = escapeMarkdownBrackets(collapseWhitespace(attrs.alt ?? ''));
          append(`![${alt}](${formatMarkdownUrl(src)})`);
        }
      }
    } else if (tag === 'strong' || tag === 'b') {
      if (!isClose && !selfClosing) {
        inlineStack.push('strong');
        append('**');
      } else if (isClose && inlineStack.at(-1) === 'strong') {
        inlineStack.pop();
        append('**');
      }
    } else if (tag === 'em' || tag === 'i') {
      if (!isClose && !selfClosing) {
        inlineStack.push('em');
        append('*');
      } else if (isClose && inlineStack.at(-1) === 'em') {
        inlineStack.pop();
        append('*');
      }
    } else if (tag === 'del' || tag === 's' || tag === 'strike') {
      if (!isClose && !selfClosing) {
        inlineStack.push('del');
        append('~~');
      } else if (isClose && inlineStack.at(-1) === 'del') {
        inlineStack.pop();
        append('~~');
      }
    } else if (tag === 'br') {
      if (!isClose) append('\n');
    } else if (tag === 'hr') {
      if (!isClose) {
        ensureBlankLine();
        outputStack[outputStack.length - 1] += '---\n\n';
      }
    } else if (tag === 'p' || tag === 'figure' || tag === 'figcaption' || tag === 'article' || tag === 'section' || tag === 'main') {
      ensureBlankLine();
    } else if (tag === 'div' || tag === 'tr' || tag === 'header') {
      ensureNewLine();
    } else if ((tag === 'td' || tag === 'th') && isClose) {
      append(' | ');
    }

    i = gt + 1;
  }

  // Flush any unclosed inline constructs cleanly.
  if (inPre && preBuffer) {
    outputStack[outputStack.length - 1] += wrapCodeBlock(preBuffer, preLang);
  }
  if (inInlineCode && inlineCodeBuffer) {
    outputStack[outputStack.length - 1] += wrapInlineCode(inlineCodeBuffer);
  }
  while (linkStack.length > 0) {
    const frame = linkStack.pop();
    if (!frame) break;
    const label = collapseWhitespace(frame.buffer);
    if (frame.href && label) {
      outputStack[outputStack.length - 1] += `[${label}](${formatMarkdownUrl(frame.href)})`;
    } else if (label) {
      outputStack[outputStack.length - 1] += label.replaceAll('\\[', '[').replaceAll('\\]', ']').replaceAll('\\\\', '\\');
    }
  }
  while (outputStack.length > 1) {
    const fragment = outputStack.pop() ?? '';
    outputStack[outputStack.length - 1] += fragment;
  }

  return normalizeMarkdownSpacing(outputStack[0]);
}

function normalizeMarkdownSpacing(markdown: string): string {
  const lines = markdown.replace(/\r\n?/gu, '\n').split('\n');
  const normalized: string[] = [];
  let inFence = false;
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = line.match(/^(`{3,})/u);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceLen = fenceMatch[1].length;
      } else if (fenceMatch[1].length >= fenceLen && line.trim() === fenceMatch[1]) {
        inFence = false;
        fenceLen = 0;
      }
      normalized.push(line);
      continue;
    }
    if (inFence) {
      normalized.push(line);
      continue;
    }
    const withoutEmptyEmphasis = line
      .replace(/\*\*\s*\*\*/gu, '')
      .replace(/~~\s*~~/gu, '')
      .replace(/[ \t]+$/gu, '');
    const isListLine = /^ *(?:[-*+] |\d+\. )/u.test(withoutEmptyEmphasis);
    const cleanedLine = isListLine ? withoutEmptyEmphasis : withoutEmptyEmphasis.replace(/^ +/u, '');
    normalized.push(cleanedLine);
  }

  return normalized
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

function normalizeIsoDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = collapseWhitespace(raw);
  if (!cleaned) return undefined;
  let parsed = Date.parse(cleaned);
  if (!Number.isFinite(parsed)) {
    // Handle space-separated ISO timestamps like "2026-12-08 14:30:00".
    const isoLike = cleaned.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?)$/u);
    if (isoLike) {
      parsed = Date.parse(`${isoLike[1]}T${isoLike[2]}Z`);
    }
  }
  if (!Number.isFinite(parsed)) return undefined;
  const date = new Date(parsed);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

function classifyEnclosureKind(type: string, medium: string | undefined, url: string): 'audio' | 'video' | 'image' | null {
  const lowerType = type.toLowerCase();
  if (lowerType.startsWith('audio/')) return 'audio';
  if (lowerType.startsWith('video/')) return 'video';
  if (lowerType.startsWith('image/')) return 'image';

  const lowerMedium = medium?.toLowerCase();
  if (lowerMedium === 'audio' || lowerMedium === 'video' || lowerMedium === 'image') {
    return lowerMedium;
  }

  let pathname = '';
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    pathname = url.toLowerCase();
  }
  if (/\.(?:mp3|m4a|ogg|oga|wav|opus|aac|flac)$/u.test(pathname)) return 'audio';
  if (/\.(?:mp4|m4v|webm|mov|mkv|ogv|m3u8)$/u.test(pathname)) return 'video';
  if (/\.(?:jpg|jpeg|png|webp|gif|avif|bmp|svg)$/u.test(pathname)) return 'image';
  return null;
}

function parseOptionalLength(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function buildEnclosure(
  rawUrl: string | undefined,
  rawType: string | undefined,
  rawLength: string | undefined,
  medium: string | undefined,
  baseUrl?: string,
): RssEnclosure | undefined {
  const url = resolveSafeHttpUrl(rawUrl, baseUrl);
  if (!url) return undefined;
  const type = truncateText(collapseWhitespace(rawType ?? ''), 120);
  const kind = classifyEnclosureKind(type, medium, url);
  if (!kind) return undefined;
  const length = parseOptionalLength(rawLength);
  return {
    url,
    type: type || `${kind}/*`,
    kind,
    ...(length !== undefined ? { length } : {}),
  };
}

function extractFirstImageFromHtml(html: string, baseUrl?: string): string | undefined {
  let cursor = 0;
  const lower = asciiLower(html);
  while (cursor < html.length) {
    const idx = lower.indexOf('<img', cursor);
    if (idx === -1) break;
    if (!isTagNameBoundary(html[idx + 4])) {
      cursor = idx + 4;
      continue;
    }
    const end = findTagOpenEnd(html, idx);
    if (end === -1) break;
    const rawAttrs = html.slice(idx + 4, end).trimEnd();
    const attrs = parseAttributes(rawAttrs.endsWith('/') ? rawAttrs.slice(0, -1) : rawAttrs);
    const candidate = pickBestImageSrc(attrs, baseUrl);
    if (candidate) {
      const width = Number.parseInt(attrs.width ?? '', 10);
      const height = Number.parseInt(attrs.height ?? '', 10);
      if (width !== 1 && height !== 1) return candidate;
    }
    cursor = end + 1;
  }
  return undefined;
}

function cleanRssAuthor(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const text = htmlToPlainText(raw);
  if (!text) return undefined;
  // RFC 822 author style: "user@example.com (Display Name)"
  const parenMatch = text.match(/^[^\s@]+@[^\s@]+\s*\(([^()]+)\)$/u);
  const resolved = parenMatch ? collapseWhitespace(parenMatch[1]) : text;
  return resolved ? truncateText(resolved, MAX_AUTHOR_LENGTH) : undefined;
}

function collectUniqueStrings(values: readonly string[], maxCount: number, maxLength: number): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const clean = truncateText(collapseWhitespace(raw), maxLength);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(clean);
    if (result.length >= maxCount) break;
  }
  return result;
}

function extractMediaEnclosureAndThumbnail(
  block: string,
  baseUrl?: string,
): { enclosure?: RssEnclosure; thumbnail?: string } {
  let enclosure: RssEnclosure | undefined;
  let thumbnail: string | undefined;

  for (const encEl of findElements(block, 'enclosure', 4)) {
    const candidate = buildEnclosure(encEl.attrs.url, encEl.attrs.type, encEl.attrs.length, undefined, baseUrl);
    if (candidate) {
      enclosure = candidate;
      if (candidate.kind === 'image' && !thumbnail) thumbnail = candidate.url;
      break;
    }
  }

  for (const thumbEl of findElements(block, 'media:thumbnail', 4)) {
    const candidate = resolveSafeHttpUrl(thumbEl.attrs.url, baseUrl);
    if (candidate) {
      thumbnail = candidate;
      break;
    }
  }

  if (!thumbnail) {
    const itunesImg = findFirstElement(block, ['itunes:image']);
    const candidate = resolveSafeHttpUrl(itunesImg?.attrs.href ?? itunesImg?.attrs.url, baseUrl);
    if (candidate) thumbnail = candidate;
  }

  for (const mediaEl of findElements(block, 'media:content', 6)) {
    const candidate = buildEnclosure(
      mediaEl.attrs.url,
      mediaEl.attrs.type,
      mediaEl.attrs.filesize,
      mediaEl.attrs.medium,
      baseUrl,
    );
    if (!candidate) continue;
    if (!enclosure && (candidate.kind === 'audio' || candidate.kind === 'video')) {
      enclosure = candidate;
    }
    if (!thumbnail && candidate.kind === 'image') {
      thumbnail = candidate.url;
    }
    if (!enclosure) {
      enclosure = candidate;
    }
  }

  return { enclosure, thumbnail };
}

function parseRssLikeItem(block: string, itemAttrs: Record<string, string>, baseUrl?: string, index = 0): RssFeedEntry | null {
  const titleRaw = decodeXmlNodeText(findFirstElement(block, ['title'])?.inner ?? '');
  const title = truncateText(htmlToPlainText(titleRaw), MAX_TITLE_LENGTH);

  const linkEl = findFirstElement(block, ['link']);
  const linkText = linkEl ? collapseWhitespace(decodeXmlNodeText(linkEl.inner)) : '';
  const atomLink = findElements(block, 'atom:link', 6).find(
    (el) => !el.attrs.rel || el.attrs.rel.toLowerCase() === 'alternate',
  );
  const guidEl = findFirstElement(block, ['guid']);
  const guidText = guidEl ? collapseWhitespace(decodeXmlNodeText(guidEl.inner)) : '';
  const guidIsPermalink = guidEl?.attrs.ispermalink?.toLowerCase() !== 'false';

  const url =
    resolveSafeHttpUrl(linkText, baseUrl) ??
    resolveSafeHttpUrl(atomLink?.attrs.href, baseUrl) ??
    resolveSafeHttpUrl(itemAttrs['rdf:about'], baseUrl) ??
    (guidIsPermalink ? resolveSafeHttpUrl(guidText, baseUrl) : undefined) ??
    '';

  const contentEncoded = findFirstElement(block, ['content:encoded']);
  const descriptionEl = findFirstElement(block, ['description']);
  const summaryFallbackEl = findFirstElement(block, ['itunes:summary', 'media:description']);

  const rawContentHtml = contentEncoded
    ? decodeXmlNodeText(contentEncoded.inner)
    : descriptionEl
      ? decodeXmlNodeText(descriptionEl.inner)
      : '';
  const contentHtml = rawContentHtml ? sanitizeFeedHtml(rawContentHtml, url || baseUrl) : '';

  const rawSummarySource = descriptionEl
    ? decodeXmlNodeText(descriptionEl.inner)
    : summaryFallbackEl
      ? decodeXmlNodeText(summaryFallbackEl.inner)
      : rawContentHtml;
  const summary = truncateText(htmlToPlainText(rawSummarySource), MAX_SUMMARY_LENGTH);

  if (!title && !url && !summary) return null;

  const dateEl = findFirstElement(block, ['pubdate', 'dc:date', 'published', 'updated', 'a10:updated']);
  const publishedAt = normalizeIsoDate(dateEl ? decodeXmlNodeText(dateEl.inner) : undefined);

  const authorEl = findFirstElement(block, ['dc:creator', 'author', 'itunes:author']);
  const author = cleanRssAuthor(authorEl ? decodeXmlNodeText(authorEl.inner) : undefined);

  const categoryEls = [...findElements(block, 'category', MAX_CATEGORY_COUNT * 2), ...findElements(block, 'dc:subject', MAX_CATEGORY_COUNT)];
  const categories = collectUniqueStrings(
    categoryEls.map((el) => htmlToPlainText(decodeXmlNodeText(el.inner))),
    MAX_CATEGORY_COUNT,
    MAX_CATEGORY_LENGTH,
  );

  const media = extractMediaEnclosureAndThumbnail(block, url || baseUrl);
  const thumbnail = media.thumbnail ?? extractFirstImageFromHtml(contentHtml, url || baseUrl);

  const id = truncateText(guidText || url || `${title}#${index}`, 512);

  return {
    id,
    title: title || url || '(无标题)',
    url,
    summary,
    contentHtml,
    ...(publishedAt ? { publishedAt } : {}),
    ...(author ? { author } : {}),
    categories,
    ...(media.enclosure ? { enclosure: media.enclosure } : {}),
    ...(thumbnail ? { thumbnail } : {}),
  };
}

function pickAtomLink(links: readonly XmlElementMatch[], baseUrl?: string): string | undefined {
  let htmlAlt: string | undefined;
  let anyAlt: string | undefined;
  let fallback: string | undefined;

  for (const link of links) {
    const href = resolveSafeHttpUrl(link.attrs.href, baseUrl);
    if (!href) continue;
    const rel = (link.attrs.rel ?? 'alternate').trim().toLowerCase();
    const type = (link.attrs.type ?? '').trim().toLowerCase();
    if (rel === 'alternate') {
      if (!htmlAlt && (type === 'text/html' || type === 'application/xhtml+xml')) {
        htmlAlt = href;
      }
      if (!anyAlt) anyAlt = href;
    } else if (!fallback && rel !== 'self' && rel !== 'hub' && rel !== 'enclosure') {
      fallback = href;
    }
  }
  return htmlAlt ?? anyAlt ?? fallback;
}

function escapePlainTextToHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/\r?\n/gu, '<br />');
}

function readAtomTextPayload(el: XmlElementMatch | null): { rawHtml: string; plain: string } {
  if (!el) return { rawHtml: '', plain: '' };
  const type = (el.attrs.type ?? 'text').trim().toLowerCase();
  if (type === 'xhtml') {
    const inner = el.inner.trim();
    return { rawHtml: inner, plain: htmlToPlainText(inner) };
  }
  const decoded = decodeXmlNodeText(el.inner);
  if (type === 'html' || /<[a-zA-Z][^>]*>/u.test(decoded)) {
    return { rawHtml: decoded, plain: htmlToPlainText(decoded) };
  }
  return { rawHtml: escapePlainTextToHtml(decoded.trim()), plain: collapseWhitespace(decoded) };
}

function parseAtomFeed(feedEl: XmlElementMatch, baseUrl?: string): ParsedRssFeed {
  const xmlBase = resolveSafeHttpUrl(feedEl.attrs['xml:base'], baseUrl) ?? baseUrl;
  const headerXml = removeElements(removeElements(feedEl.inner, 'entry'), 'atom:entry');

  const feedTitle = truncateText(
    htmlToPlainText(decodeXmlNodeText(findFirstElement(headerXml, ['title', 'atom:title'])?.inner ?? '')),
    MAX_TITLE_LENGTH,
  );
  const feedLinks = [...findElements(headerXml, 'link', 12), ...findElements(headerXml, 'atom:link', 12)];
  const feedUrl = pickAtomLink(feedLinks, xmlBase);
  const effectiveBase = feedUrl ?? xmlBase;

  const subtitleEl = findFirstElement(headerXml, ['subtitle', 'atom:subtitle', 'tagline']);
  const description = subtitleEl
    ? truncateText(readAtomTextPayload(subtitleEl).plain, MAX_SUMMARY_LENGTH) || undefined
    : undefined;
  const updatedEl = findFirstElement(headerXml, ['updated', 'atom:updated']);
  const updatedAt = normalizeIsoDate(updatedEl ? decodeXmlNodeText(updatedEl.inner) : undefined);

  const entryEls = [
    ...findElements(feedEl.inner, 'entry', MAX_ENTRIES),
  ];
  const atomPrefixed = entryEls.length === 0 ? findElements(feedEl.inner, 'atom:entry', MAX_ENTRIES) : [];
  const allEntries = entryEls.length > 0 ? entryEls : atomPrefixed;

  const entries: RssFeedEntry[] = [];
  for (let i = 0; i < allEntries.length && entries.length < MAX_ENTRIES; i += 1) {
    const entryEl = allEntries[i];
    const entryBase = resolveSafeHttpUrl(entryEl.attrs['xml:base'], effectiveBase) ?? effectiveBase;
    const block = entryEl.inner;

    const titleEl = findFirstElement(block, ['title', 'atom:title']);
    const title = truncateText(
      htmlToPlainText(decodeXmlNodeText(titleEl?.inner ?? '')),
      MAX_TITLE_LENGTH,
    );

    const links = [...findElements(block, 'link', 16), ...findElements(block, 'atom:link', 16)];
    const url = pickAtomLink(links, entryBase) ?? '';

    const contentEl = findFirstElement(block, ['content', 'atom:content']);
    const summaryEl = findFirstElement(block, ['summary', 'atom:summary']);
    const contentData = readAtomTextPayload(contentEl);
    const summaryData = readAtomTextPayload(summaryEl);

    const rawHtml = contentData.rawHtml || summaryData.rawHtml;
    const contentHtml = rawHtml ? sanitizeFeedHtml(rawHtml, url || entryBase) : '';
    const summary = truncateText(summaryData.plain || contentData.plain, MAX_SUMMARY_LENGTH);

    if (!title && !url && !summary) continue;

    const publishedEl = findFirstElement(block, ['published', 'atom:published', 'updated', 'atom:updated', 'issued']);
    const publishedAt = normalizeIsoDate(publishedEl ? decodeXmlNodeText(publishedEl.inner) : undefined);

    const authorEls = [...findElements(block, 'author', 12), ...findElements(block, 'atom:author', 12)];
    const authorNames = collectUniqueStrings(
      authorEls.map((el) => {
        const nameEl = findFirstElement(el.inner, ['name', 'atom:name']);
        const rawName = nameEl ? decodeXmlNodeText(nameEl.inner) : decodeXmlNodeText(el.inner);
        return htmlToPlainText(rawName);
      }),
      8,
      80,
    );
    const author = authorNames.length > 0 ? truncateText(authorNames.join(', '), MAX_AUTHOR_LENGTH) : undefined;

    const categoryEls = [...findElements(block, 'category', MAX_CATEGORY_COUNT * 2), ...findElements(block, 'atom:category', MAX_CATEGORY_COUNT)];
    const categories = collectUniqueStrings(
      categoryEls.map((el) => el.attrs.label || el.attrs.term || htmlToPlainText(decodeXmlNodeText(el.inner))),
      MAX_CATEGORY_COUNT,
      MAX_CATEGORY_LENGTH,
    );

    const media = extractMediaEnclosureAndThumbnail(block, url || entryBase);
    let enclosure = media.enclosure;
    if (!enclosure) {
      for (const link of links) {
        if ((link.attrs.rel ?? '').toLowerCase() !== 'enclosure') continue;
        const candidate = buildEnclosure(link.attrs.href, link.attrs.type, link.attrs.length, undefined, entryBase);
        if (candidate) {
          enclosure = candidate;
          break;
        }
      }
    }

    const thumbnail =
      media.thumbnail ??
      (enclosure?.kind === 'image' ? enclosure.url : undefined) ??
      extractFirstImageFromHtml(contentHtml, url || entryBase);

    const idText = collapseWhitespace(decodeXmlNodeText(findFirstElement(block, ['id', 'atom:id'])?.inner ?? ''));
    const id = truncateText(idText || url || `${title}#${i}`, 512);

    entries.push({
      id,
      title: title || url || '(无标题)',
      url,
      summary,
      contentHtml,
      ...(publishedAt ? { publishedAt } : {}),
      ...(author ? { author } : {}),
      categories,
      ...(enclosure ? { enclosure } : {}),
      ...(thumbnail ? { thumbnail } : {}),
    });
  }

  return {
    format: 'atom',
    title: feedTitle || effectiveBase || 'Atom Feed',
    ...(feedUrl ? { url: feedUrl } : {}),
    ...(description ? { description } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    entries,
  };
}

/**
 * Parses RSS 2.0, Atom 1.0, and RDF/RSS 1.0 XML payloads into bounded, sanitized entries.
 */
export function parseRssFeed(xml: string, baseUrl?: string): ParsedRssFeed {
  if (typeof xml !== 'string' || !xml.trim()) {
    throw new AppError(422, 'invalid_feed', '订阅内容为空。');
  }
  if (xml.length > MAX_FEED_INPUT_CHARS) {
    throw new AppError(413, 'feed_too_large', '订阅文件体积超过解析上限。');
  }

  const stripped = stripXmlCommentsOutsideCdata(xml.replace(/^\uFEFF/u, ''));

  const rdfEl = findFirstElement(stripped, ['rdf:rdf']);
  if (rdfEl) {
    const channelEl = findFirstElement(rdfEl.inner, ['channel']);
    const header = channelEl ? channelEl.inner : '';
    const feedTitle = truncateText(htmlToPlainText(decodeXmlNodeText(findFirstElement(header, ['title'])?.inner ?? '')), MAX_TITLE_LENGTH);
    const feedUrl = resolveSafeHttpUrl(collapseWhitespace(decodeXmlNodeText(findFirstElement(header, ['link'])?.inner ?? '')), baseUrl);
    const desc = truncateText(htmlToPlainText(decodeXmlNodeText(findFirstElement(header, ['description'])?.inner ?? '')), MAX_SUMMARY_LENGTH);
    const updatedAt = normalizeIsoDate(decodeXmlNodeText(findFirstElement(header, ['dc:date', 'lastbuilddate'])?.inner ?? ''));
    const effectiveBase = feedUrl ?? baseUrl;

    const itemEls = findElements(rdfEl.inner, 'item', MAX_ENTRIES);
    const entries: RssFeedEntry[] = [];
    for (let i = 0; i < itemEls.length; i += 1) {
      const parsed = parseRssLikeItem(itemEls[i].inner, itemEls[i].attrs, effectiveBase, i);
      if (parsed) entries.push(parsed);
    }

    return {
      format: 'rdf',
      title: feedTitle || effectiveBase || 'RDF Feed',
      ...(feedUrl ? { url: feedUrl } : {}),
      ...(desc ? { description: desc } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      entries,
    };
  }

  const rssEl = findFirstElement(stripped, ['rss']);
  const channelEl = rssEl ? findFirstElement(rssEl.inner, ['channel']) : findFirstElement(stripped, ['channel']);
  if (rssEl || channelEl) {
    const channelBody = channelEl ? channelEl.inner : (rssEl?.inner ?? '');
    const header = removeElements(channelBody, 'item');
    const feedTitle = truncateText(htmlToPlainText(decodeXmlNodeText(findFirstElement(header, ['title'])?.inner ?? '')), MAX_TITLE_LENGTH);
    const feedUrl = resolveSafeHttpUrl(collapseWhitespace(decodeXmlNodeText(findFirstElement(header, ['link'])?.inner ?? '')), baseUrl);
    const desc = truncateText(htmlToPlainText(decodeXmlNodeText(findFirstElement(header, ['description'])?.inner ?? '')), MAX_SUMMARY_LENGTH);
    const updatedAt = normalizeIsoDate(
      decodeXmlNodeText(findFirstElement(header, ['lastbuilddate', 'pubdate', 'dc:date'])?.inner ?? ''),
    );
    const effectiveBase = feedUrl ?? baseUrl;

    const itemEls = findElements(channelBody, 'item', MAX_ENTRIES);
    const entries: RssFeedEntry[] = [];
    for (let i = 0; i < itemEls.length; i += 1) {
      const parsed = parseRssLikeItem(itemEls[i].inner, itemEls[i].attrs, effectiveBase, i);
      if (parsed) entries.push(parsed);
    }

    return {
      format: 'rss',
      title: feedTitle || effectiveBase || 'RSS Feed',
      ...(feedUrl ? { url: feedUrl } : {}),
      ...(desc ? { description: desc } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      entries,
    };
  }

  const atomEl = findFirstElement(stripped, ['feed', 'atom:feed']);
  if (atomEl) {
    return parseAtomFeed(atomEl, baseUrl);
  }

  throw new AppError(422, 'invalid_feed', '无法识别的 RSS / Atom / RDF 订阅格式。');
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

function escapeYamlDoubleQuoted(value: string, maxLength: number): string {
  // Collapse all line breaks (including Unicode line/paragraph separators) and strip C0/C1 controls
  // so untrusted strings can never break out of YAML frontmatter.
  const singleLine = value
    .replace(/[\r\n\u0085\u2028\u2029]+/gu, ' ')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, '')
    .trim();
  const bounded = truncateText(singleLine, maxLength);
  const escaped = bounded
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\t', '\\t');
  return `"${escaped}"`;
}

/**
 * Formats a clipped article with strictly escaped YAML frontmatter and Markdown body.
 */
export function clipArticleMarkdown(input: ClipArticleInput): string {
  const safeUrl = resolveSafeHttpUrl(input.url);
  if (!safeUrl) {
    throw new AppError(400, 'invalid_url', '剪藏文章的来源网址必须是有效的 HTTP/HTTPS 地址。');
  }

  const lines: string[] = ['---'];
  lines.push(`title: ${escapeYamlDoubleQuoted(input.title || safeUrl, MAX_TITLE_LENGTH)}`);
  lines.push(`url: ${escapeYamlDoubleQuoted(safeUrl, MAX_URL_LENGTH)}`);

  if (input.source && input.source.trim()) {
    lines.push(`source: ${escapeYamlDoubleQuoted(input.source, MAX_TITLE_LENGTH)}`);
  }
  if (input.author && input.author.trim()) {
    lines.push(`author: ${escapeYamlDoubleQuoted(input.author, MAX_AUTHOR_LENGTH)}`);
  }
  if (input.publishedAt) {
    const normalized = normalizeIsoDate(input.publishedAt) ?? input.publishedAt;
    if (normalized.trim()) {
      lines.push(`published_at: ${escapeYamlDoubleQuoted(normalized, 64)}`);
    }
  }
  if (input.clippedAt) {
    const normalized = normalizeIsoDate(input.clippedAt) ?? input.clippedAt;
    if (normalized.trim()) {
      lines.push(`clipped_at: ${escapeYamlDoubleQuoted(normalized, 64)}`);
    }
  }
  if (input.tags && input.tags.length > 0) {
    const safeTags = collectUniqueStrings(input.tags, MAX_CATEGORY_COUNT, MAX_CATEGORY_LENGTH);
    if (safeTags.length > 0) {
      lines.push('tags:');
      for (const tag of safeTags) {
        lines.push(`  - ${escapeYamlDoubleQuoted(tag, MAX_CATEGORY_LENGTH)}`);
      }
    }
  }

  lines.push('---', '');

  const body = (input.markdown ?? '').replace(/\r\n?/gu, '\n').trim();
  if (body) {
    lines.push(body, '');
  }
  return lines.join('\n');
}
