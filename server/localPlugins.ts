import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { z } from 'zod';
import { relativePathSchema } from '../shared/actions.ts';
import { pluginPackageSchema, type PluginPackage } from '../shared/plugins.ts';
import { AppError } from './filesystem.ts';
import type { RootStore } from './roots.ts';
import { checkPath } from './resources.ts';

const MAX_LOCAL_PLUGINS = 16;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_CODE_BYTES = 192 * 1024;
const MAX_ENTRIES_SCANNED = 256;

const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

type LocalPluginManifest = PluginPackage;

export interface LocalPluginScanItem {
  path: string;
  manifest: LocalPluginManifest;
  hash: string;
  modifiedAt: number;
}

export interface LocalPluginScanError {
  path: string;
  message: string;
}

export interface ScanLocalPluginsInput {
  rootId: string;
  folder?: string;
}

export interface ScanLocalPluginsResult {
  plugins: LocalPluginScanItem[];
  errors: LocalPluginScanError[];
  limited: boolean;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function containsReservedKeys(value: unknown, depth = 0): boolean {
  if (depth > 16 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some((item) => containsReservedKeys(item, depth + 1));
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (RESERVED_KEYS.has(key)) return true;
    if (containsReservedKeys(obj[key], depth + 1)) return true;
  }
  return false;
}

async function readSafeUtf8(path: string, limitBytes: number): Promise<{ text: string; modifiedAt: number }> {
  const flags =
    process.platform === 'win32'
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const expected = await lstat(path, { bigint: true });
  const file = await open(path, flags);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || expected.isSymbolicLink() || info.nlink > 1 || info.ino !== expected.ino || info.dev !== expected.dev) {
      throw new AppError(400, 'invalid_file', '插件文件无效或存在硬链接。');
    }
    if (info.size > BigInt(limitBytes)) {
      throw new AppError(413, 'file_too_large', '插件文件超过大小上限。');
    }
    const bytes = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
    if (decoded.includes('\u0000')) {
      throw new AppError(415, 'invalid_encoding', '插件文件包含非法空字符。');
    }
    return { text: decoded, modifiedAt: Number(info.mtimeNs / 1_000_000n) };
  } finally {
    await file.close();
  }
}

function parseJsonStrict(raw: string): unknown {
  const parsed: unknown = JSON.parse(raw);
  if (containsReservedKeys(parsed)) {
    throw new AppError(400, 'invalid_plugin', '插件清单位含保留属性名。');
  }
  return parsed;
}

function formatZodIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return '插件清单校验失败。';
  const where = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
  return `${where}${issue.message}`;
}

export interface LocalPluginScanner {
  scan(input: ScanLocalPluginsInput): Promise<ScanLocalPluginsResult>;
}

/**
 * Scans an authorized root folder for `.mlw-plugin.json` / `.json` single-file
 * plugins and `<dir>/manifest.json` (+ optional `<dir>/index.js`) bundles.
 * Strictly validates manifests with Zod; NEVER evaluates JS on the server.
 */
export function createLocalPluginScanner(roots: RootStore): LocalPluginScanner {
  async function scan(input: ScanLocalPluginsInput): Promise<ScanLocalPluginsResult> {
    const root = await roots.get(input.rootId);
    const folder = input.folder ?? '';
    const scanDir = await checkPath(root.directory, folder, true);

    const candidates: Array<{ kind: 'single' | 'bundle'; relPath: string; name: string }> = [];
    let inspected = 0;
    let limited = false;

    for await (const entry of await opendir(scanDir)) {
      inspected += 1;
      if (inspected > MAX_ENTRIES_SCANNED) {
        limited = true;
        break;
      }
      if (entry.isSymbolicLink() || entry.name.startsWith('.') || !relativePathSchema.safeParse(entry.name).success) {
        continue;
      }
      const relPath = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isFile() && /\.json$/iu.test(entry.name)) {
        candidates.push({ kind: 'single', relPath, name: entry.name });
      } else if (entry.isDirectory()) {
        candidates.push({ kind: 'bundle', relPath, name: entry.name });
      }
    }

    // Prioritize `.mlw-plugin.json` and deterministic alphabetical order.
    candidates.sort((a, b) => {
      const aMlw = /\.mlw-plugin\.json$/iu.test(a.name) ? 0 : 1;
      const bMlw = /\.mlw-plugin\.json$/iu.test(b.name) ? 0 : 1;
      return aMlw - bMlw || a.relPath.localeCompare(b.relPath);
    });

    const plugins: LocalPluginScanItem[] = [];
    const errors: LocalPluginScanError[] = [];
    const seenIds = new Set<string>();

    for (const candidate of candidates) {
      if (plugins.length >= MAX_LOCAL_PLUGINS) {
        limited = true;
        break;
      }

      if (candidate.kind === 'single') {
        try {
          const canonical = await checkPath(root.directory, candidate.relPath, false);
          const { text, modifiedAt } = await readSafeUtf8(canonical, MAX_MANIFEST_BYTES);
          const parsedJson = parseJsonStrict(text);
          const validated = pluginPackageSchema.safeParse(parsedJson);
          if (!validated.success) {
            errors.push({ path: candidate.relPath, message: formatZodIssue(validated.error) });
            continue;
          }
          if (seenIds.has(validated.data.id)) {
            errors.push({ path: candidate.relPath, message: `插件 ID "${validated.data.id}" 重复。` });
            continue;
          }
          seenIds.add(validated.data.id);
          plugins.push({
            path: candidate.relPath,
            manifest: validated.data,
            hash: digest(JSON.stringify(validated.data)),
            modifiedAt,
          });
        } catch (error) {
          errors.push({
            path: candidate.relPath,
            message: error instanceof Error ? error.message : '读取插件清单失败。',
          });
        }
        continue;
      }

      // Bundle directory: `<dir>/manifest.json` + optional `<dir>/index.js`
      const manifestRel = `${candidate.relPath}/manifest.json`;
      let manifestCanonical: string;
      try {
        manifestCanonical = await checkPath(root.directory, manifestRel, false);
      } catch (error) {
        if (error instanceof AppError && error.code === 'file_missing') {
          continue; // Ordinary subdirectory without manifest.json
        }
        errors.push({
          path: manifestRel,
          message: error instanceof Error ? error.message : '插件目录校验失败。',
        });
        continue;
      }

      try {
        const { text, modifiedAt } = await readSafeUtf8(manifestCanonical, MAX_MANIFEST_BYTES);
        const parsedJson = parseJsonStrict(text);
        if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
          errors.push({ path: manifestRel, message: 'manifest.json 必须是 JSON 对象。' });
          continue;
        }

        const merged: Record<string, unknown> = { ...(parsedJson as Record<string, unknown>) };
        let latestModifiedAt = modifiedAt;

        if (merged.code === undefined || merged.code === '') {
          const indexRel = `${candidate.relPath}/index.js`;
          const indexCanonical = await checkPath(root.directory, indexRel, false);
          const codeFile = await readSafeUtf8(indexCanonical, MAX_CODE_BYTES);
          merged.code = codeFile.text;
          latestModifiedAt = Math.max(latestModifiedAt, codeFile.modifiedAt);
        }

        const validated = pluginPackageSchema.safeParse(merged);
        if (!validated.success) {
          errors.push({ path: manifestRel, message: formatZodIssue(validated.error) });
          continue;
        }
        if (seenIds.has(validated.data.id)) {
          errors.push({ path: manifestRel, message: `插件 ID "${validated.data.id}" 重复。` });
          continue;
        }
        seenIds.add(validated.data.id);
        plugins.push({
          path: manifestRel,
          manifest: validated.data,
          hash: digest(JSON.stringify(validated.data)),
          modifiedAt: latestModifiedAt,
        });
      } catch (error) {
        errors.push({
          path: manifestRel,
          message: error instanceof Error ? error.message : '读取插件包失败。',
        });
      }
    }

    return { plugins, errors, limited };
  }

  return { scan };
}
