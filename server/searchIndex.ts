import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { relativePathSchema } from '../shared/actions.ts';
import { fileKind, MAX_NOTE_BYTES } from '../shared/files.ts';
import type { FileKind, RootGrant } from '../shared/files.ts';
import { AppError, hasCode } from './filesystem.ts';
import type { RootStore } from './roots.ts';
import { inside } from './roots.ts';

const MAX_INDEX_FILES = 2_000;
const MAX_INSPECTED_ENTRIES = 20_000;
const MAX_TOTAL_TEXT_BYTES = 24 * 1024 * 1024;
const MAX_SCAN_DEPTH = 30;
const MAX_QUERY_LENGTH = 120;
const MAX_SNIPPET_LENGTH = 160;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const DEFAULT_CACHE_TTL_MS = 30_000;
const RECENT_WEEK_MS = 7 * 86_400_000;

export interface SearchQuery {
  query: string;
  rootId?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface SearchHit {
  rootId: string;
  rootLabel: string;
  path: string;
  kind: FileKind;
  title: string;
  heading?: string;
  line?: number;
  snippet: string;
  modifiedAt: number;
  score: number;
}

export interface SearchResult {
  items: SearchHit[];
  limited: boolean;
}

export interface SearchIndexOptions {
  cacheTtlMs?: number;
  now?: () => number;
}

export interface SearchIndexService {
  search(query: SearchQuery): Promise<SearchResult>;
  invalidateRoot(rootId: string): void;
  clearCache(): void;
}

interface IndexedHeading {
  text: string;
  lower: string;
  line: number;
}

interface IndexedDocument {
  path: string;
  lowerPath: string;
  kind: FileKind;
  title: string;
  lowerTitle: string;
  modifiedAt: number;
  headings: IndexedHeading[];
  lines: string[];
  lowerText: string;
}

interface RootIndexCache {
  directory: string;
  docs: IndexedDocument[];
  limited: boolean;
  expiresAt: number;
}

async function checkAuthorizedPath(root: string, relPath: string, directory = false): Promise<string> {
  if (!relPath && directory) return root;
  if (!relativePathSchema.safeParse(relPath).success) {
    throw new AppError(400, 'invalid_file', '路径无效。');
  }
  let current = root;
  const pieces = relPath.split('/');
  try {
    for (const [index, piece] of pieces.entries()) {
      current = join(current, piece);
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new AppError(403, 'symlink_denied', '不支持符号链接或目录联接。');
      }
      const expectDir = directory || index < pieces.length - 1;
      if (expectDir ? !info.isDirectory() : !info.isFile() || info.nlink > 1) {
        throw new AppError(400, 'invalid_file', '文件类型无效。');
      }
    }
    const canonical = await realpath(current);
    if (!inside(root, canonical)) {
      throw new AppError(403, 'path_escape', '路径越界。');
    }
    return canonical;
  } catch (error) {
    if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR')) {
      throw new AppError(404, 'file_missing', '文件不存在。');
    }
    throw error;
  }
}

async function readBoundedMarkdown(path: string, limit: number): Promise<Buffer | null> {
  const flags =
    process.platform === 'win32'
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const expected = await lstat(path, { bigint: true });
  if (expected.isSymbolicLink() || !expected.isFile() || expected.nlink > 1 || expected.size > BigInt(limit)) {
    return null;
  }
  const file = await open(path, flags);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.nlink > 1 || info.ino !== expected.ino || info.dev !== expected.dev || info.size > BigInt(limit)) {
      return null;
    }
    const bytes = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset === bytes.length ? bytes : bytes.subarray(0, offset);
  } finally {
    await file.close();
  }
}

function stripFileExtension(path: string): string {
  return basename(path).replace(/\.(?:md|pdf)$/iu, '');
}

function parseMarkdownForIndex(relPath: string, text: string, modifiedAt: number): IndexedDocument {
  const cleanText = text.replace(/^\uFEFF/u, '');
  const lines = cleanText.split(/\r?\n/u);
  const headings: IndexedHeading[] = [];
  let title = '';
  let bodyStart = 0;

  if (lines.length >= 2 && /^---\s*$/u.test(lines[0])) {
    for (let i = 1; i < lines.length; i += 1) {
      if (/^(?:---|\.\.\.)\s*$/u.test(lines[i])) {
        bodyStart = i + 1;
        break;
      }
      const titleMatch = lines[i].match(/^title\s*:\s*(.+)$/iu);
      if (titleMatch && !title) {
        title = titleMatch[1].trim().replace(/^['"]|['"]$/gu, '');
      }
    }
  }

  let inFence = false;
  for (let i = bodyStart; i < lines.length; i += 1) {
    const trimmed = lines[i].trimStart();
    if (/^(?:`{3,}|~{3,})/u.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/u);
    if (headingMatch) {
      const headingText = headingMatch[2].trim();
      if (headingText) {
        headings.push({ text: headingText, lower: headingText.toLowerCase(), line: i + 1 });
        if (!title && headingMatch[1].length === 1) {
          title = headingText;
        }
      }
    }
  }

  const finalTitle = title || stripFileExtension(relPath);
  return {
    path: relPath,
    lowerPath: relPath.toLowerCase(),
    kind: 'markdown',
    title: finalTitle,
    lowerTitle: finalTitle.toLowerCase(),
    modifiedAt,
    headings,
    lines,
    lowerText: cleanText.toLowerCase(),
  };
}

function buildSnippet(lines: readonly string[], matchLineIndex: number, firstToken: string): string {
  const raw = lines[matchLineIndex] ?? '';
  const collapsed = raw.replace(/\s+/gu, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= MAX_SNIPPET_LENGTH) return collapsed;

  const lower = collapsed.toLowerCase();
  const idx = firstToken ? lower.indexOf(firstToken) : -1;
  if (idx === -1) {
    return `${collapsed.slice(0, MAX_SNIPPET_LENGTH - 1).trimEnd()}…`;
  }

  const half = Math.floor((MAX_SNIPPET_LENGTH - firstToken.length) / 2);
  let start = Math.max(0, idx - half);
  let end = Math.min(collapsed.length, start + MAX_SNIPPET_LENGTH - 2);
  if (end - start < MAX_SNIPPET_LENGTH - 2) {
    start = Math.max(0, end - (MAX_SNIPPET_LENGTH - 2));
  }
  const prefix = start > 0 ? '…' : '';
  const suffix = end < collapsed.length ? '…' : '';
  return `${prefix}${collapsed.slice(start, end).trim()}${suffix}`;
}

function nearestHeadingForLine(headings: readonly IndexedHeading[], line: number): string | undefined {
  let latest: string | undefined;
  for (const h of headings) {
    if (h.line <= line) latest = h.text;
    else break;
  }
  return latest;
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new AppError(499, 'search_aborted', '搜索请求已取消。');
  }
}

/**
 * Authorized-root full-text Markdown & PDF filename search engine with bounded scan,
 * 30s per-root caching, abort handling, and plain-text context snippets.
 */
export function createSearchIndexService(
  roots: RootStore,
  options: SearchIndexOptions = {},
): SearchIndexService {
  const cacheTtlMs = Math.max(0, Math.floor(options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS));
  const nowFn = options.now ?? Date.now;
  const cache = new Map<string, RootIndexCache>();
  let cacheGeneration = 0;

  function invalidateRoot(rootId: string): void {
    cacheGeneration++;
    cache.delete(rootId);
  }

  function clearCache(): void {
    cacheGeneration++;
    cache.clear();
  }

  async function indexRoot(
    root: RootGrant,
    budget: { files: number; inspected: number; textBytes: number; limited: boolean },
    signal?: AbortSignal,
  ): Promise<RootIndexCache> {
    const generation = cacheGeneration;
    const nowMs = nowFn();
    if (cacheTtlMs > 0) {
      const hit = cache.get(root.id);
      if (hit && hit.directory === root.directory && hit.expiresAt > nowMs) return hit;
      if (hit) cache.delete(root.id);
    }

    const docs: IndexedDocument[] = [];
    let rootLimited = false;

    async function walk(currentDir: string, prefix: string, depth: number): Promise<void> {
      checkAborted(signal);
      if (depth > MAX_SCAN_DEPTH) {
        rootLimited = true;
        budget.limited = true;
        return;
      }

      for await (const entry of await opendir(currentDir)) {
        checkAborted(signal);
        budget.inspected += 1;
        if (budget.inspected > MAX_INSPECTED_ENTRIES || budget.files >= MAX_INDEX_FILES) {
          rootLimited = true;
          budget.limited = true;
          break;
        }
        if (entry.isSymbolicLink() || entry.name.startsWith('.') || !relativePathSchema.safeParse(entry.name).success) {
          continue;
        }
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;

        if (entry.isDirectory()) {
          try {
            const childDir = await checkAuthorizedPath(root.directory, relPath, true);
            await walk(childDir, relPath, depth + 1);
          } catch (error) {
            if (error instanceof AppError && [400, 403, 404].includes(error.status)) continue;
            if (hasCode(error, 'EACCES') || hasCode(error, 'EPERM') || hasCode(error, 'ENOENT')) {
              rootLimited = true;
              budget.limited = true;
              continue;
            }
            throw error;
          }
          continue;
        }

        if (!entry.isFile()) continue;
        const kind = fileKind(entry.name);
        if (!kind) continue;

        try {
          const canonical = await checkAuthorizedPath(root.directory, relPath, false);
          const info = await lstat(canonical);
          if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) continue;

          budget.files += 1;
          if (kind === 'pdf') {
            const title = stripFileExtension(relPath);
            docs.push({
              path: relPath,
              lowerPath: relPath.toLowerCase(),
              kind: 'pdf',
              title,
              lowerTitle: title.toLowerCase(),
              modifiedAt: info.mtimeMs,
              headings: [],
              lines: [],
              lowerText: '',
            });
            continue;
          }

          if (info.size <= MAX_NOTE_BYTES && budget.textBytes + info.size <= MAX_TOTAL_TEXT_BYTES) {
            const bytes = await readBoundedMarkdown(canonical, MAX_NOTE_BYTES);
            if (bytes) {
              budget.textBytes += bytes.length;
              try {
                const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
                if (!decoded.includes('\u0000')) {
                  docs.push(parseMarkdownForIndex(relPath, decoded, info.mtimeMs));
                  continue;
                }
              } catch {
                // Fall back to filename-only entry for unreadable markdown files.
              }
            }
          } else if (budget.textBytes + info.size > MAX_TOTAL_TEXT_BYTES) {
            rootLimited = true;
            budget.limited = true;
          }

          const fallbackTitle = stripFileExtension(relPath);
          docs.push({
            path: relPath,
            lowerPath: relPath.toLowerCase(),
            kind: 'markdown',
            title: fallbackTitle,
            lowerTitle: fallbackTitle.toLowerCase(),
            modifiedAt: info.mtimeMs,
            headings: [],
            lines: [],
            lowerText: '',
          });
        } catch (error) {
          if (error instanceof AppError && [400, 403, 404].includes(error.status)) continue;
          if (hasCode(error, 'ENOENT') || hasCode(error, 'EACCES') || hasCode(error, 'EPERM')) continue;
          throw error;
        }
      }
    }

    const rootDir = await checkAuthorizedPath(root.directory, '', true);
    await walk(rootDir, '', 0);

    const cached: RootIndexCache = {
      directory: root.directory,
      docs,
      limited: rootLimited,
      expiresAt: nowMs + cacheTtlMs,
    };
    if (cacheTtlMs > 0 && !rootLimited && generation === cacheGeneration) {
      cache.set(root.id, cached);
    }
    return cached;
  }

  async function search(query: SearchQuery): Promise<SearchResult> {
    checkAborted(query.signal);
    if (typeof query.query !== 'string') {
      throw new AppError(400, 'invalid_query', '搜索词无效。');
    }
    const trimmed = query.query.trim();
    if (!trimmed) return { items: [], limited: false };
    if (trimmed.length > MAX_QUERY_LENGTH) {
      throw new AppError(400, 'invalid_query', '搜索词过长。');
    }

    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(query.limit ?? DEFAULT_LIMIT)));
    const lowerQuery = trimmed.toLowerCase();
    const tokens = [...new Set(lowerQuery.split(/\s+/u).filter(Boolean))].slice(0, 8);
    if (tokens.length === 0) return { items: [], limited: false };

    const targetRoots: RootGrant[] = query.rootId
      ? [await roots.get(query.rootId)]
      : await roots.watchable();

    const nowMs = nowFn();
    const budget = { files: 0, inspected: 0, textBytes: 0, limited: false };
    const hits: SearchHit[] = [];

    for (const root of targetRoots) {
      checkAborted(query.signal);
      let indexed: RootIndexCache;
      try {
        indexed = await indexRoot(root, budget, query.signal);
      } catch (error) {
        if (error instanceof AppError && error.code === 'search_aborted') throw error;
        if (query.rootId) throw error;
        continue;
      }
      if (indexed.limited) budget.limited = true;

      for (const doc of indexed.docs) {
        let score = 0;
        let matchedHeading: string | undefined;
        let matchedLine: number | undefined;
        let snippet = '';

        const allInTitle = tokens.every((t) => doc.lowerTitle.includes(t));
        const allInPath = tokens.every((t) => doc.lowerPath.includes(t));
        const allInAny =
          allInTitle ||
          allInPath ||
          (doc.kind === 'markdown' && tokens.every((t) => doc.lowerPath.includes(t) || doc.lowerTitle.includes(t) || doc.lowerText.includes(t)));

        if (!allInAny) continue;

        if (doc.lowerTitle === lowerQuery) score += 120;
        else if (doc.lowerTitle.startsWith(lowerQuery)) score += 90;
        else if (allInTitle) score += 65;

        if (allInPath) score += 35;

        if (doc.kind === 'markdown') {
          const hitHeading = doc.headings.find((h) => tokens.every((t) => h.lower.includes(t)));
          if (hitHeading) {
            score += 45;
            matchedHeading = hitHeading.text;
            matchedLine = hitHeading.line;
          }

          let bodyLineIdx = -1;
          for (let i = 0; i < doc.lines.length; i += 1) {
            const lowerLine = doc.lines[i].toLowerCase();
            if (tokens.every((t) => lowerLine.includes(t))) {
              bodyLineIdx = i;
              score += 25;
              break;
            }
          }
          if (bodyLineIdx === -1) {
            for (let i = 0; i < doc.lines.length; i += 1) {
              const lowerLine = doc.lines[i].toLowerCase();
              if (tokens.some((t) => lowerLine.includes(t))) {
                bodyLineIdx = i;
                score += 15;
                break;
              }
            }
          }

          if (bodyLineIdx >= 0) {
            if (matchedLine === undefined) {
              matchedLine = bodyLineIdx + 1;
              matchedHeading = nearestHeadingForLine(doc.headings, matchedLine);
            }
            snippet = buildSnippet(doc.lines, bodyLineIdx, tokens[0]);
          } else if (doc.lines.length > 0) {
            const firstNonEmpty = doc.lines.findIndex((line) => line.trim() !== '' && !/^---$/u.test(line.trim()));
            if (firstNonEmpty >= 0) {
              snippet = buildSnippet(doc.lines, firstNonEmpty, tokens[0]);
            }
          }
        } else {
          snippet = doc.path;
        }

        if (nowMs - doc.modifiedAt <= RECENT_WEEK_MS) {
          score += 5;
        }

        hits.push({
          rootId: root.id,
          rootLabel: root.label,
          path: doc.path,
          kind: doc.kind,
          title: doc.title,
          ...(matchedHeading ? { heading: matchedHeading } : {}),
          ...(matchedLine !== undefined ? { line: matchedLine } : {}),
          snippet,
          modifiedAt: doc.modifiedAt,
          score,
        });
      }
    }

    hits.sort((a, b) => b.score - a.score || b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path));
    return {
      items: hits.slice(0, limit),
      limited: budget.limited || hits.length > limit,
    };
  }

  return { search, invalidateRoot, clearCache };
}
