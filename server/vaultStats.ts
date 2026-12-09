import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { relativePathSchema } from '../shared/actions.ts';
import { fileKind, MAX_NOTE_BYTES } from '../shared/files.ts';
import { AppError, hasCode } from './filesystem.ts';
import type { RootStore } from './roots.ts';
import { inside } from './roots.ts';
import { localDay } from '../shared/home.ts';

const MAX_VAULT_FILES = 5_000;
const MAX_INSPECTED_ENTRIES = 50_000;
const MAX_TOTAL_MARKDOWN_BYTES = 32 * 1024 * 1024;
const MAX_SCAN_DEPTH = 30;
const DEFAULT_CACHE_TTL_MS = 60_000;
const MIN_VALID_BIRTH_MS = Date.UTC(1995, 0, 1);

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const LATIN_WORD_RE = /[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/gu;
const HEX_COLOR_RE = /^(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/u;
const BODY_TAG_RE = /(?:^|[\s(（【[,，;；])#([\p{L}\p{N}_][\p{L}\p{N}_/-]{0,63})/gu;
const FILENAME_DATE_RE = /(?:^|[^0-9])(\d{4})-(\d{2})-(\d{2})(?:$|[^0-9])/u;

export interface VaultStatsQuery {
  rootId: string;
  folder?: string;
  excludeFolders?: readonly string[];
  force?: boolean;
}

export interface VaultStats {
  markdownCount: number;
  pdfCount: number;
  folderCount: number;
  modifiedToday: number;
  createdToday: number;
  modifiedThisWeek: number;
  tagCount: number;
  estimatedWords: number;
  vaultAgeDays: number;
  limited: boolean;
  scannedFiles: number;
  computedAt: number;
}

export interface VaultStatsServiceOptions {
  cacheTtlMs?: number;
  now?: () => number;
}

export interface VaultStatsService {
  getStats(query: VaultStatsQuery): Promise<VaultStats>;
  onThisDay(query: VaultStatsQuery & { today: string; useFrontmatterDate?: boolean }): Promise<OnThisDayResult>;
  invalidateRoot(rootId: string): void;
  clearCache(): void;
}

export type OnThisDayResult = { files: { path: string; date: string }[]; limited: boolean };

interface CacheEntry {
  rootId: string;
  stats: VaultStats;
  expiresAt: number;
}

async function checkAuthorizedPath(root: string, relPath: string, directory = false): Promise<string> {
  if (!relPath && directory) return root;
  if (!relativePathSchema.safeParse(relPath).success) {
    throw new AppError(400, 'invalid_file', '文件路径或目录格式无效。');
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
        throw new AppError(400, 'invalid_file', '文件路径或类型无效。');
      }
    }
    const canonical = await realpath(current);
    if (!inside(root, canonical)) {
      throw new AppError(403, 'path_escape', '路径超出了授权目录。');
    }
    return canonical;
  } catch (error) {
    if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR')) {
      throw new AppError(404, 'file_missing', '目标文件或目录不存在。');
    }
    throw error;
  }
}

async function readBoundedMarkdown(path: string, limit: number, prefixOnly = false): Promise<Buffer | null> {
  const flags =
    process.platform === 'win32'
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const expected = await lstat(path, { bigint: true });
  if (expected.isSymbolicLink() || !expected.isFile() || expected.nlink > 1 || (!prefixOnly && expected.size > BigInt(limit))) {
    return null;
  }
  const file = await open(path, flags);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.nlink > 1 || info.ino !== expected.ino || info.dev !== expected.dev || (!prefixOnly && info.size > BigInt(limit))) {
      return null;
    }
    const bytes = Buffer.alloc(Math.min(limit, Number(info.size)));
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

function normalizeExcludes(excludeFolders?: readonly string[]): string[] {
  if (!excludeFolders || excludeFolders.length === 0) return [];
  const list: string[] = [];
  for (const raw of excludeFolders) {
    const cleaned = raw.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/gu, '');
    if (cleaned) list.push(cleaned);
  }
  return list;
}

function isExcluded(relPath: string, excludes: readonly string[]): boolean {
  if (excludes.length === 0) return false;
  const candidate = process.platform === 'win32' ? relPath.toLowerCase() : relPath;
  for (const ex of excludes) {
    const target = process.platform === 'win32' ? ex.toLowerCase() : ex;
    if (candidate === target || candidate.startsWith(`${target}/`)) return true;
  }
  return false;
}

async function walkVault(root: string, folder: string, excludes: readonly string[], maxFiles: number,
  visit: (path: string, canonical: string, kind: 'markdown' | 'pdf', info: Stats) => Promise<void>, markdownOnly = false) {
  const start = await checkAuthorizedPath(root, folder, true);
  let scannedFiles = 0;
  let inspected = 0;
  let limited = false;
  const skippable = (error: unknown) => error instanceof AppError ? [400, 403, 404].includes(error.status)
    : hasCode(error, 'ENOENT') || hasCode(error, 'EACCES') || hasCode(error, 'EPERM');
  async function walk(current: string, prefix: string, depth: number) {
    if (depth > MAX_SCAN_DEPTH) { limited = true; return; }
    for await (const entry of await opendir(current)) {
      if (++inspected > MAX_INSPECTED_ENTRIES || scannedFiles >= maxFiles) { limited = true; break; }
      if (entry.isSymbolicLink() || entry.name.startsWith('.') || !relativePathSchema.safeParse(entry.name).success) continue;
      const path = prefix ? prefix + '/' + entry.name : entry.name;
      if (isExcluded(path, excludes)) continue;
      if (entry.isDirectory()) {
        try {
          await walk(await checkAuthorizedPath(root, path, true), path, depth + 1);
        } catch (error) {
          if (!skippable(error)) throw error;
          if (!(error instanceof AppError)) limited = true;
        }
        continue;
      }
      const kind = fileKind(entry.name);
      if (!entry.isFile() || !kind || (markdownOnly && kind !== 'markdown')) continue;
      try {
        const canonical = await checkAuthorizedPath(root, path, false);
        const info = await lstat(canonical);
        if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) continue;
        scannedFiles++;
        await visit(path, canonical, kind, info);
      } catch (error) {
        if (!skippable(error)) throw error;
      }
    }
  }
  await walk(start, folder, 0);
  return { scannedFiles, limited };
}

function startOfLocalDayMs(now: Date): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

function startOfLocalIsoWeekMs(now: Date): number {
  const dayOfWeek = now.getDay(); // 0 = Sun, 1 = Mon, ...
  const daysSinceMonday = (dayOfWeek + 6) % 7;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysSinceMonday).getTime();
}

function parseFilenameDateMs(fileName: string, nowMs: number): number | null {
  const match = FILENAME_DATE_RE.exec(fileName);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1995 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  const ms = date.getTime();
  return ms <= nowMs ? ms : null;
}

function addNormalizedTag(tags: Set<string>, raw: string): void {
  const cleaned = raw
    .trim()
    .replace(/^['"`#]+|['"`,;]+$/gu, '')
    .replace(/^\/+|\/+$/gu, '')
    .toLowerCase();
  if (!cleaned || cleaned.length > 64) return;
  if (/^\d+$/u.test(cleaned) || HEX_COLOR_RE.test(cleaned)) return;
  tags.add(cleaned);
}

function extractMarkdownMetrics(text: string, tags: Set<string>): number {
  const lines = text.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  let bodyStart = 0;

  if (lines.length >= 2 && /^---\s*$/u.test(lines[0])) {
    let fmEnd = -1;
    for (let i = 1; i < lines.length; i += 1) {
      if (/^(?:---|\.\.\.)\s*$/u.test(lines[i])) {
        fmEnd = i;
        break;
      }
    }
    if (fmEnd > 0) {
      bodyStart = fmEnd + 1;
      let inTagsList = false;
      for (let i = 1; i < fmEnd; i += 1) {
        const line = lines[i];
        const keyMatch = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/u);
        if (keyMatch) {
          const key = keyMatch[1].toLowerCase();
          const value = keyMatch[2].trim();
          if (key === 'tags' || key === 'tag') {
            if (!value) {
              inTagsList = true;
            } else {
              inTagsList = false;
              const inner = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
              for (const part of inner.split(/[,，]/u)) {
                addNormalizedTag(tags, part);
              }
            }
          } else {
            inTagsList = false;
          }
          continue;
        }
        if (inTagsList) {
          const listItem = line.match(/^\s*-\s+(.+)$/u);
          if (listItem) {
            addNormalizedTag(tags, listItem[1]);
          } else if (line.trim() !== '') {
            inTagsList = false;
          }
        }
      }
    }
  }

  let words = 0;
  let fence: { char: '`' | '~'; length: number } | null = null;

  for (let i = bodyStart; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.replace(/^ {0,3}/u, '');
    if (!fence) {
      const openFence = trimmed.match(/^(`{3,}|~{3,})(.*)$/u);
      if (openFence && !(openFence[1][0] === '`' && openFence[2].includes('`'))) {
        fence = { char: openFence[1][0] as '`' | '~', length: openFence[1].length };
        continue;
      }
    } else {
      const closeFence = trimmed.match(/^(`{3,}|~{3,})\s*$/u);
      if (closeFence && closeFence[1][0] === fence.char && closeFence[1].length >= fence.length) {
        fence = null;
      }
      continue;
    }

    // Strip inline code spans before tag detection to avoid `#define` / CSS colors inside backticks.
    const withoutInlineCode = line.replace(/`+[^`]*`+/gu, ' ');
    for (const match of withoutInlineCode.matchAll(BODY_TAG_RE)) {
      addNormalizedTag(tags, match[1]);
    }

    const cjk = line.match(CJK_CHAR_RE);
    if (cjk) words += cjk.length;
    const latin = line.match(LATIN_WORD_RE);
    if (latin) words += latin.length;
  }

  return words;
}

/**
 * Authorized-root vault statistics scanner (up to 5,000 files, 32 MiB Markdown cap)
 * with 60s caching and root-level invalidation for `RootWatcher`.
 */
export function createVaultStatsService(
  roots: RootStore,
  options: VaultStatsServiceOptions = {},
): VaultStatsService {
  const cacheTtlMs = Math.max(0, Math.floor(options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS));
  const nowFn = options.now ?? Date.now;
  const cache = new Map<string, CacheEntry>();

  function cacheKey(rootId: string, folder: string, excludes: readonly string[]): string {
    return `${rootId}\0${folder}\0${[...excludes].sort().join('\0')}`;
  }

  function invalidateRoot(rootId: string): void {
    for (const [key, entry] of cache) {
      if (entry.rootId === rootId) cache.delete(key);
    }
  }

  function clearCache(): void {
    cache.clear();
  }

  async function getStats(query: VaultStatsQuery): Promise<VaultStats> {
    const folder = query.folder ?? '';
    const excludes = normalizeExcludes(query.excludeFolders);
    const root = await roots.get(query.rootId);
    const key = cacheKey(query.rootId, root.directory + '\0' + folder, excludes);
    const nowMs = nowFn();

    if (!query.force && cacheTtlMs > 0) {
      const hit = cache.get(key);
      if (hit && hit.expiresAt > nowMs) return hit.stats;
      if (hit) cache.delete(key);
    }

    const nowDate = new Date(nowMs);
    const todayStart = startOfLocalDayMs(nowDate);
    const weekStart = startOfLocalIsoWeekMs(nowDate);

    let markdownCount = 0;
    let pdfCount = 0;
    let modifiedToday = 0;
    let createdToday = 0;
    let modifiedThisWeek = 0;
    let estimatedWords = 0;
    let earliestMs = Number.POSITIVE_INFINITY;
    let limited = false;
    let totalMarkdownBytes = 0;

    const foldersWithContent = new Set<string>();
    const tags = new Set<string>();

    const scan = await walkVault(root.directory, folder, excludes, MAX_VAULT_FILES, async (relPath, canonical, kind, info) => {
      const parentFolder = dirname(relPath);
      if (parentFolder && parentFolder !== '.') {
        foldersWithContent.add(parentFolder);
      }

      const mtimeMs = info.mtimeMs;
      const birthMs = info.birthtimeMs >= MIN_VALID_BIRTH_MS && info.birthtimeMs <= nowMs + 86_400_000
        ? info.birthtimeMs
        : mtimeMs;
      const fileDateMs = parseFilenameDateMs(basename(relPath), nowMs);
      earliestMs = Math.min(earliestMs, mtimeMs, birthMs, fileDateMs ?? Number.POSITIVE_INFINITY);

      if (kind === 'pdf') {
        pdfCount += 1;
        return;
      }

      markdownCount += 1;
      if (mtimeMs >= todayStart) modifiedToday += 1;
      if (birthMs >= todayStart) createdToday += 1;
      if (mtimeMs >= weekStart) modifiedThisWeek += 1;

      if (info.size <= MAX_NOTE_BYTES && totalMarkdownBytes + info.size <= MAX_TOTAL_MARKDOWN_BYTES) {
        const bytes = await readBoundedMarkdown(canonical, MAX_NOTE_BYTES);
        if (bytes) {
          totalMarkdownBytes += bytes.length;
          try {
            const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            if (!decoded.includes('\u0000')) {
              estimatedWords += extractMarkdownMetrics(decoded, tags);
            }
          } catch {
            // Skip non-UTF8 or binary files safely without breaking vault scan.
          }
        }
      } else if (totalMarkdownBytes + info.size > MAX_TOTAL_MARKDOWN_BYTES) {
        limited = true;
      }
    });
    const { scannedFiles } = scan;
    limited ||= scan.limited;

    const vaultAgeDays =
      scannedFiles === 0 || !Number.isFinite(earliestMs)
        ? 0
        : Math.max(1, Math.floor(Math.max(0, nowMs - earliestMs) / 86_400_000) + 1);

    const stats: VaultStats = {
      markdownCount,
      pdfCount,
      folderCount: foldersWithContent.size,
      modifiedToday,
      createdToday,
      modifiedThisWeek,
      tagCount: tags.size,
      estimatedWords,
      vaultAgeDays,
      limited,
      scannedFiles,
      computedAt: nowMs,
    };

    if (cacheTtlMs > 0) {
      if (cache.size >= 64) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, { rootId: query.rootId, stats, expiresAt: nowMs + cacheTtlMs });
    }

    return stats;
  }

  async function onThisDay(query: VaultStatsQuery & { today: string; useFrontmatterDate?: boolean }): Promise<OnThisDayResult> {
    const root = await roots.get(query.rootId);
    const now = Date.parse(query.today + 'T23:59:59');
    const files: OnThisDayResult['files'] = [];
    const { limited } = await walkVault(root.directory, query.folder ?? '', normalizeExcludes(query.excludeFolders), 2000,
      async (path, canonical, _kind, info) => {
        let date: string | undefined;
        if (query.useFrontmatterDate !== false) {
          const bytes = await readBoundedMarkdown(canonical, 512, true);
          const block = bytes?.toString('utf8').match(/^\ufeff?---[^\S\r\n]*\r?\n([\s\S]*?)\r?\n---[^\S\r\n]*(?:\r?\n|$)/u)?.[1];
          for (const key of ['date', 'created']) {
            const raw = block?.match(new RegExp('^' + key + ':\\s*["\']?(\\d{4}-\\d{2}-\\d{2})(?!\\d)', 'mu'))?.[1];
            if (raw) {
              const parsed = new Date(raw + 'T12:00:00');
              if (Number.isFinite(parsed.getTime()) && localDay(parsed) === raw) { date = raw; break; }
            }
          }
        }
        const fromName = parseFilenameDateMs(basename(path), now);
        const fallback = fromName ?? (info.birthtimeMs >= MIN_VALID_BIRTH_MS ? info.birthtimeMs : info.mtimeMs);
        date ??= localDay(new Date(fallback));
        if (date.slice(0, 4) < query.today.slice(0, 4) && date.slice(5) === query.today.slice(5)) files.push({ path, date });
      }, true);
    files.sort((a, b) => b.date.localeCompare(a.date) || a.path.localeCompare(b.path));
    return { files, limited };
  }

  return { getStats, onThisDay, invalidateRoot, clearCache };
}
