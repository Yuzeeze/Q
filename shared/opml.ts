export const OPML_MAX_FEEDS = 300;
export const OPML_MAX_DEPTH = 8;
export const OPML_MAX_INPUT_CHARS = 2 * 1024 * 1024;
export const OPML_MAX_TITLE_LENGTH = 240;
export const OPML_MAX_CATEGORY_LENGTH = 240;
export const OPML_MAX_CATEGORY_SEGMENT_LENGTH = 80;
export const OPML_MAX_DESCRIPTION_LENGTH = 600;
export const OPML_MAX_TYPE_LENGTH = 40;
export const OPML_MAX_URL_LENGTH = 1600;
export const OPML_CATEGORY_SEPARATOR = ' / ';

export type OpmlFeedItem = {
  title: string;
  xmlUrl: string;
  htmlUrl?: string;
  category: string;
  description?: string;
  type?: string;
};

export type ParseOpmlOptions = {
  maxFeeds?: number;
  maxDepth?: number;
  maxInputChars?: number;
};

export type OpmlDocument = {
  isOpml: boolean;
  title?: string;
  feeds: OpmlFeedItem[];
  truncated: boolean;
  skippedInvalid: number;
  duplicatesRemoved: number;
  depthCapped: number;
};

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

const DISALLOWED_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu;
const CONTROL_OR_LINEBREAK_RE = /[\u0000-\u001F\u007F]+/gu;
const WHITESPACE_RUN_RE = /\s+/gu;
const ENTITY_RE = /&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos));/gu;
const XML_ESCAPE_RE = /[&<>"']/gu;

function isAllowedXmlCodePoint(codePoint: number): boolean {
  if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return false;
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return false;
  if (codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d) return true;
  if (codePoint < 0x20 || codePoint === 0x7f) return false;
  if (codePoint === 0xfffe || codePoint === 0xffff) return false;
  return true;
}

export function decodeXmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(ENTITY_RE, (match, dec?: string, hex?: string, named?: string) => {
    if (named) return NAMED_ENTITIES[named] ?? match;
    const codePoint = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex ?? '', 16);
    if (codePoint === 0 || (codePoint > 0 && codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d) || codePoint === 0x7f) {
      return '';
    }
    return isAllowedXmlCodePoint(codePoint) ? String.fromCodePoint(codePoint) : match;
  });
}

export function escapeXml(input: string): string {
  const cleaned = input.replace(DISALLOWED_CONTROL_RE, '');
  return cleaned.replace(XML_ESCAPE_RE, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&apos;';
      default: return ch;
    }
  });
}

function cleanText(raw: string | undefined, maxLength: number): string {
  if (!raw) return '';
  const collapsed = raw.replace(CONTROL_OR_LINEBREAK_RE, ' ').replace(WHITESPACE_RUN_RE, ' ').trim();
  return collapsed.length > maxLength ? collapsed.slice(0, maxLength).trimEnd() : collapsed;
}

function cleanCategorySegments(segments: readonly string[], maxDepth: number): string[] {
  const result: string[] = [];
  for (const segment of segments) {
    if (result.length >= maxDepth) break;
    const cleaned = cleanText(segment, OPML_MAX_CATEGORY_SEGMENT_LENGTH);
    if (cleaned) result.push(cleaned);
  }
  return result;
}

function formatCategory(segments: readonly string[]): string {
  if (segments.length === 0) return '';
  const kept: string[] = [];
  let length = 0;
  for (const segment of segments) {
    const addition = kept.length === 0 ? segment.length : OPML_CATEGORY_SEPARATOR.length + segment.length;
    if (length + addition <= OPML_MAX_CATEGORY_LENGTH) {
      kept.push(segment);
      length += addition;
      continue;
    }
    const remaining = OPML_MAX_CATEGORY_LENGTH - length - (kept.length === 0 ? 0 : OPML_CATEGORY_SEPARATOR.length);
    if (remaining > 0) {
      const clipped = segment.slice(0, remaining).trimEnd();
      if (clipped) kept.push(clipped);
    }
    break;
  }
  return kept.join(OPML_CATEGORY_SEPARATOR);
}

function parseCategoryAttribute(raw: string | undefined, maxDepth: number): string[] {
  if (!raw) return [];
  const firstTag = raw.split(',')[0]?.trim() ?? '';
  if (!firstTag) return [];
  if (firstTag.includes(OPML_CATEGORY_SEPARATOR)) {
    return cleanCategorySegments(firstTag.split(OPML_CATEGORY_SEPARATOR), maxDepth);
  }
  if (firstTag.startsWith('/')) {
    return cleanCategorySegments(firstTag.split('/'), maxDepth);
  }
  return cleanCategorySegments([firstTag], maxDepth);
}

export function sanitizeOpmlUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > OPML_MAX_URL_LENGTH) return undefined;
  if (CONTROL_OR_LINEBREAK_RE.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (!parsed.hostname || parsed.username || parsed.password) return undefined;
    parsed.hash = '';
    const href = parsed.href;
    return href.length <= OPML_MAX_URL_LENGTH ? href : undefined;
  } catch {
    return undefined;
  }
}

export function normalizeFeedUrlKey(url: string): string {
  const parsed = new URL(url);
  let pathname = parsed.pathname;
  while (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1);
  }
  return `${parsed.protocol}//${parsed.host}${pathname}${parsed.search}`;
}

function isWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function localTagName(raw: string): string {
  const colon = raw.lastIndexOf(':');
  return (colon >= 0 ? raw.slice(colon + 1) : raw).toLowerCase();
}

function skipWhitespace(source: string, start: number): number {
  let index = start;
  while (index < source.length && isWhitespaceCode(source.charCodeAt(index))) {
    index += 1;
  }
  return index;
}

function scanDoctype(source: string, start: number): number {
  let index = start + 9; // past '<!DOCTYPE'
  let bracketDepth = 0;
  let quote = 0;
  while (index < source.length) {
    const code = source.charCodeAt(index);
    if (quote !== 0) {
      if (code === quote) quote = 0;
      index += 1;
      continue;
    }
    if (code === 0x22 || code === 0x27) {
      quote = code;
      index += 1;
      continue;
    }
    if (code === 0x5b) { // '['
      bracketDepth += 1;
      index += 1;
      continue;
    }
    if (code === 0x5d && bracketDepth > 0) { // ']'
      bracketDepth -= 1;
      index += 1;
      continue;
    }
    if (bracketDepth > 0 && code === 0x3c && source.slice(index, index + 8).toUpperCase() === '<!ENTITY') {
      throw new Error('OPML 不支持 DTD 实体声明。');
    }
    if (bracketDepth === 0 && code === 0x3e) { // '>'
      return index + 1;
    }
    index += 1;
  }
  return source.length;
}

function parseAttributes(source: string, start: number): {
  attrs: Map<string, string>;
  selfClosing: boolean;
  nextIndex: number;
} {
  const attrs = new Map<string, string>();
  let index = start;
  let selfClosing = false;
  const len = source.length;

  while (index < len) {
    index = skipWhitespace(source, index);
    if (index >= len) break;

    const ch = source.charCodeAt(index);
    if (ch === 0x3e) { // '>'
      index += 1;
      break;
    }
    if (ch === 0x2f) { // '/'
      if (source.charCodeAt(index + 1) === 0x3e) {
        selfClosing = true;
        index += 2;
        break;
      }
      index += 1;
      continue;
    }

    const nameStart = index;
    while (index < len) {
      const code = source.charCodeAt(index);
      if (isWhitespaceCode(code) || code === 0x3d || code === 0x3e || code === 0x2f) break;
      index += 1;
    }
    const rawName = source.slice(nameStart, index);
    if (!rawName) {
      index += 1;
      continue;
    }
    const attrName = rawName.toLowerCase();
    index = skipWhitespace(source, index);

    if (index >= len || source.charCodeAt(index) !== 0x3d) { // '='
      if (!attrs.has(attrName)) attrs.set(attrName, '');
      continue;
    }
    index = skipWhitespace(source, index + 1);
    if (index >= len) break;

    const quoteCode = source.charCodeAt(index);
    let rawValue = '';
    if (quoteCode === 0x22 || quoteCode === 0x27) { // '"' or "'"
      const quoteChar = quoteCode === 0x22 ? '"' : "'";
      const valueStart = index + 1;
      const closeIndex = source.indexOf(quoteChar, valueStart);
      if (closeIndex === -1) {
        rawValue = source.slice(valueStart);
        index = len;
      } else {
        rawValue = source.slice(valueStart, closeIndex);
        index = closeIndex + 1;
      }
    } else {
      const valueStart = index;
      while (index < len) {
        const code = source.charCodeAt(index);
        if (isWhitespaceCode(code) || code === 0x3e) break;
        if (code === 0x2f && source.charCodeAt(index + 1) === 0x3e) break;
        index += 1;
      }
      rawValue = source.slice(valueStart, index);
    }

    if (!attrs.has(attrName)) {
      attrs.set(attrName, decodeXmlEntities(rawValue));
    }
  }

  return { attrs, selfClosing, nextIndex: index };
}

function clampBound(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export function parseOpmlDocument(rawXml: string, options: ParseOpmlOptions = {}): OpmlDocument {
  const maxInputChars = clampBound(options.maxInputChars, OPML_MAX_INPUT_CHARS, 64, OPML_MAX_INPUT_CHARS);
  if (rawXml.length > maxInputChars) {
    throw new Error('OPML 文件内容过大。');
  }
  const maxFeeds = clampBound(options.maxFeeds, OPML_MAX_FEEDS, 1, OPML_MAX_FEEDS);
  const maxDepth = clampBound(options.maxDepth, OPML_MAX_DEPTH, 1, OPML_MAX_DEPTH);

  const source = rawXml.charCodeAt(0) === 0xfeff ? rawXml.slice(1) : rawXml;
  const len = source.length;
  const feeds: OpmlFeedItem[] = [];
  const seenKeys = new Set<string>();
  const stack: (string | null)[] = [];

  let sawOpml = false;
  let inHead = false;
  let inHeadTitle = false;
  let headTitleChunks: string[] = [];
  let title: string | undefined;
  let inBody = false;
  let ignoredOutlineDepth = 0;
  let truncated = false;
  let skippedInvalid = 0;
  let duplicatesRemoved = 0;
  let depthCapped = 0;

  let index = 0;
  while (index < len) {
    const lt = source.indexOf('<', index);
    if (lt === -1) {
      if (inHeadTitle) headTitleChunks.push(decodeXmlEntities(source.slice(index)));
      break;
    }
    if (inHeadTitle && lt > index) {
      headTitleChunks.push(decodeXmlEntities(source.slice(index, lt)));
    }
    index = lt;

    if (source.startsWith('<!--', index)) {
      const end = source.indexOf('-->', index + 4);
      index = end === -1 ? len : end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', index)) {
      const end = source.indexOf(']]>', index + 9);
      const text = end === -1 ? source.slice(index + 9) : source.slice(index + 9, end);
      if (inHeadTitle) headTitleChunks.push(text);
      index = end === -1 ? len : end + 3;
      continue;
    }
    if (source.startsWith('<?', index)) {
      const end = source.indexOf('?>', index + 2);
      index = end === -1 ? len : end + 2;
      continue;
    }
    if (source.slice(index, index + 9).toUpperCase() === '<!DOCTYPE') {
      index = scanDoctype(source, index);
      continue;
    }
    if (source.startsWith('<!', index)) {
      const end = source.indexOf('>', index + 2);
      index = end === -1 ? len : end + 1;
      continue;
    }

    if (source.charCodeAt(index + 1) === 0x2f) { // '</'
      const nameStart = skipWhitespace(source, index + 2);
      let nameEnd = nameStart;
      while (nameEnd < len) {
        const code = source.charCodeAt(nameEnd);
        if (isWhitespaceCode(code) || code === 0x3e) break;
        nameEnd += 1;
      }
      const tag = localTagName(source.slice(nameStart, nameEnd));
      const closeGt = source.indexOf('>', nameEnd);
      index = closeGt === -1 ? len : closeGt + 1;

      if (tag === 'title' && inHeadTitle) {
        inHeadTitle = false;
        const cleanedTitle = cleanText(headTitleChunks.join(''), OPML_MAX_TITLE_LENGTH);
        if (cleanedTitle && title === undefined) title = cleanedTitle;
        headTitleChunks = [];
      } else if (tag === 'head') {
        inHead = false;
        inHeadTitle = false;
        headTitleChunks = [];
      } else if (tag === 'body') {
        inBody = false;
        stack.length = 0;
        ignoredOutlineDepth = 0;
      } else if (tag === 'outline' && inBody) {
        if (ignoredOutlineDepth > 0) {
          ignoredOutlineDepth -= 1;
        } else if (stack.length > 0) {
          stack.pop();
        }
      }
      continue;
    }

    const nameStart = index + 1;
    let nameEnd = nameStart;
    while (nameEnd < len) {
      const code = source.charCodeAt(nameEnd);
      if (isWhitespaceCode(code) || code === 0x3e || code === 0x2f) break;
      nameEnd += 1;
    }
    const rawTag = source.slice(nameStart, nameEnd);
    if (!rawTag) {
      index += 1;
      continue;
    }
    const tag = localTagName(rawTag);
    const { attrs, selfClosing, nextIndex } = parseAttributes(source, nameEnd);
    index = nextIndex > index ? nextIndex : index + 1;

    if (tag === 'opml') {
      sawOpml = true;
      continue;
    }
    if (tag === 'head') {
      if (!selfClosing) inHead = true;
      continue;
    }
    if (tag === 'title' && inHead && !selfClosing && title === undefined) {
      inHeadTitle = true;
      headTitleChunks = [];
      continue;
    }
    if (tag === 'body') {
      if (!selfClosing) inBody = true;
      continue;
    }
    if (tag !== 'outline' || !inBody) {
      continue;
    }

    if (ignoredOutlineDepth > 0) {
      if (!selfClosing) ignoredOutlineDepth += 1;
      if (attrs.has('xmlurl')) depthCapped += 1;
      continue;
    }

    const rawXmlUrl = attrs.get('xmlurl');
    const isFeed = rawXmlUrl !== undefined && rawXmlUrl.trim().length > 0;

    if (isFeed) {
      const safeXmlUrl = sanitizeOpmlUrl(rawXmlUrl);
      if (!safeXmlUrl) {
        skippedInvalid += 1;
      } else {
        const key = normalizeFeedUrlKey(safeXmlUrl);
        if (seenKeys.has(key)) {
          duplicatesRemoved += 1;
        } else if (feeds.length >= maxFeeds) {
          truncated = true;
        } else {
          seenKeys.add(key);
          const itemTitle = cleanText(attrs.get('title'), OPML_MAX_TITLE_LENGTH)
            || cleanText(attrs.get('text'), OPML_MAX_TITLE_LENGTH)
            || cleanText(safeXmlUrl, OPML_MAX_TITLE_LENGTH);
          const folderSegments = stack.filter((segment): segment is string => segment !== null);
          const categorySegments = folderSegments.length > 0
            ? folderSegments
            : parseCategoryAttribute(attrs.get('category'), maxDepth);
          const item: OpmlFeedItem = {
            title: itemTitle,
            xmlUrl: safeXmlUrl,
            category: formatCategory(categorySegments),
          };
          const safeHtmlUrl = sanitizeOpmlUrl(attrs.get('htmlurl'));
          if (safeHtmlUrl) item.htmlUrl = safeHtmlUrl;
          const description = cleanText(attrs.get('description'), OPML_MAX_DESCRIPTION_LENGTH);
          if (description) item.description = description;
          const type = cleanText(attrs.get('type'), OPML_MAX_TYPE_LENGTH);
          if (type) item.type = type;
          feeds.push(item);
        }
      }

      if (!selfClosing) {
        if (stack.length >= maxDepth) {
          ignoredOutlineDepth = 1;
        } else {
          stack.push(null);
        }
      }
      continue;
    }

    if (stack.length >= maxDepth) {
      depthCapped += 1;
      if (!selfClosing) ignoredOutlineDepth = 1;
      continue;
    }

    if (!selfClosing) {
      const folderName = cleanText(attrs.get('title'), OPML_MAX_CATEGORY_SEGMENT_LENGTH)
        || cleanText(attrs.get('text'), OPML_MAX_CATEGORY_SEGMENT_LENGTH);
      stack.push(folderName || null);
    }
  }

  return {
    isOpml: sawOpml,
    ...(title !== undefined ? { title } : {}),
    feeds,
    truncated,
    skippedInvalid,
    duplicatesRemoved,
    depthCapped,
  };
}

export function parseOpml(rawXml: string, options?: ParseOpmlOptions): OpmlFeedItem[] {
  return parseOpmlDocument(rawXml, options).feeds;
}

type FolderNode = {
  children: Map<string, FolderNode>;
  feeds: OpmlFeedItem[];
};

function createFolderNode(): FolderNode {
  return { children: new Map(), feeds: [] };
}

function renderFeedOutline(feed: OpmlFeedItem, indent: string): string {
  const titleAttr = escapeXml(feed.title);
  const typeAttr = escapeXml(feed.type || 'rss');
  const xmlUrlAttr = escapeXml(feed.xmlUrl);
  const parts = [
    `text="${titleAttr}"`,
    `title="${titleAttr}"`,
    `type="${typeAttr}"`,
    `xmlUrl="${xmlUrlAttr}"`,
  ];
  if (feed.htmlUrl) parts.push(`htmlUrl="${escapeXml(feed.htmlUrl)}"`);
  if (feed.description) parts.push(`description="${escapeXml(feed.description)}"`);
  return `${indent}<outline ${parts.join(' ')} />`;
}

function renderFolderNode(node: FolderNode, depth: number, lines: string[]): void {
  const indent = '  '.repeat(depth);
  for (const feed of node.feeds) {
    lines.push(renderFeedOutline(feed, indent));
  }
  for (const [folderName, child] of node.children) {
    const escaped = escapeXml(folderName);
    lines.push(`${indent}<outline text="${escaped}" title="${escaped}">`);
    renderFolderNode(child, depth + 1, lines);
    lines.push(`${indent}</outline>`);
  }
}

export function exportOpml(feeds: readonly OpmlFeedItem[], title = 'My Learning Workspace 订阅'): string {
  const root = createFolderNode();
  const seenKeys = new Set<string>();
  let exportedCount = 0;

  for (const raw of feeds) {
    if (exportedCount >= OPML_MAX_FEEDS) break;
    const safeXmlUrl = sanitizeOpmlUrl(raw.xmlUrl);
    if (!safeXmlUrl) continue;
    const key = normalizeFeedUrlKey(safeXmlUrl);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const safeTitle = cleanText(raw.title, OPML_MAX_TITLE_LENGTH) || cleanText(safeXmlUrl, OPML_MAX_TITLE_LENGTH);
    const segments = cleanCategorySegments(raw.category ? raw.category.split(OPML_CATEGORY_SEPARATOR) : [], OPML_MAX_DEPTH);
    const sanitized: OpmlFeedItem = {
      title: safeTitle,
      xmlUrl: safeXmlUrl,
      category: formatCategory(segments),
    };
    const safeHtmlUrl = sanitizeOpmlUrl(raw.htmlUrl);
    if (safeHtmlUrl) sanitized.htmlUrl = safeHtmlUrl;
    const safeDescription = cleanText(raw.description, OPML_MAX_DESCRIPTION_LENGTH);
    if (safeDescription) sanitized.description = safeDescription;
    const safeType = cleanText(raw.type, OPML_MAX_TYPE_LENGTH);
    if (safeType) sanitized.type = safeType;

    let cursor = root;
    for (const segment of segments) {
      let next = cursor.children.get(segment);
      if (!next) {
        next = createFolderNode();
        cursor.children.set(segment, next);
      }
      cursor = next;
    }
    cursor.feeds.push(sanitized);
    exportedCount += 1;
  }

  const safeDocTitle = escapeXml(cleanText(title, OPML_MAX_TITLE_LENGTH) || 'My Learning Workspace 订阅');
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    '  <head>',
    `    <title>${safeDocTitle}</title>`,
    '  </head>',
    '  <body>',
  ];
  renderFolderNode(root, 2, lines);
  lines.push('  </body>', '</opml>');
  return lines.join('\n') + '\n';
}
