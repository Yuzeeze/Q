import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { idSchema, relativePathSchema, titleSchema } from '../shared/actions.ts';
import { MAX_PLUGIN_CODE_CHARS, pluginIcons, pluginSlots } from '../shared/plugins.ts';
import { AppError, hasCode } from './filesystem.ts';
import type { RootStore } from './roots.ts';
import { inside } from './roots.ts';

export const MAX_LOCAL_PLUGINS = 16;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_CODE_BYTES = 192 * 1024;
const MAX_ENTRIES_SCANNED = 256;

const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/u, '请输入 6 位十六进制颜色');

export const localPluginPermissions = [
  'read:courses',
  'read:tasks',
  'read:habits',
  'read:focus',
  'read:sky',
  'read:review',
  'action:navigate',
  'write:tasks',
  'write:habits',
  'write:focus',
  'write:note-append',
] as const;

export type LocalPluginPermission = (typeof localPluginPermissions)[number];
const localPermissionSchema = z.enum(localPluginPermissions);

const dataKeySchema = idSchema.refine((key) => !RESERVED_KEYS.has(key), '字段名保留');
const fieldBase = { key: dataKeySchema, label: titleSchema };

const localFieldSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...fieldBase, kind: z.literal('text'), default: z.string().max(500), maxLength: z.number().int().min(1).max(500).optional() }),
  z.strictObject({ ...fieldBase, kind: z.literal('textarea'), default: z.string().max(2000) }),
  z.strictObject({ ...fieldBase, kind: z.literal('number'), default: z.number().finite().min(-1e9).max(1e9) }),
  z.strictObject({ ...fieldBase, kind: z.literal('checkbox'), default: z.boolean() }),
  z.strictObject({ ...fieldBase, kind: z.literal('date'), default: z.union([z.literal(''), z.iso.date()]) }),
  z.strictObject({ ...fieldBase, kind: z.literal('color'), default: hexColorSchema }),
  z.strictObject({
    ...fieldBase,
    kind: z.literal('select'),
    default: z.string().max(120),
    options: z.array(z.strictObject({ value: z.string().min(1).max(120), label: z.string().min(1).max(120) })).min(1).max(24),
  }).refine(({ options, default: fallback }) => options.some(({ value }) => value === fallback), '默认值必须在选项内'),
]);

const localCommandSchema = z.strictObject({
  id: idSchema,
  title: z.string().trim().min(1).max(60),
  description: z.string().trim().max(120).optional(),
});

/**
 * Strict Zod v4 validator accepting v1, v2, and v3 plugin manifests without ever
 * evaluating plugin code on the server.
 */
export const localPluginManifestSchema = z
  .strictObject({
    format: z.literal('mlw-plugin'),
    apiVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    id: idSchema,
    name: titleSchema,
    version: z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/u, '版本号格式须为 x.y.z'),
    description: z.string().max(800),
    icon: z.enum(pluginIcons).optional(),
    slots: z
      .array(z.enum(pluginSlots))
      .min(1)
      .max(pluginSlots.length)
      .refine((items) => new Set(items).size === items.length, '插件槽位重复')
      .optional(),
    permissions: z
      .array(localPermissionSchema)
      .max(localPluginPermissions.length)
      .refine((items) => new Set(items).size === items.length, '插件权限重复')
      .optional(),
    commands: z
      .array(localCommandSchema)
      .max(8)
      .refine((items) => new Set(items.map(({ id }) => id)).size === items.length, '插件命令 ID 重复')
      .optional(),
    fields: z.array(localFieldSchema).max(20),
    code: z.string().trim().min(1).max(MAX_PLUGIN_CODE_CHARS),
  })
  .refine(({ fields }) => new Set(fields.map((field) => field.key)).size === fields.length, '插件字段名重复');

export type LocalPluginManifest = z.infer<typeof localPluginManifestSchema>;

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

async function checkAuthorizedPath(root: string, relPath: string, directory = false): Promise<string> {
  if (!relPath && directory) return root;
  if (!relativePathSchema.safeParse(relPath).success) {
    throw new AppError(400, 'invalid_file', '插件目录路径格式无效。');
  }
  let current = root;
  const pieces = relPath.split('/');
  try {
    for (const [index, piece] of pieces.entries()) {
      current = join(current, piece);
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new AppError(403, 'symlink_denied', '插件目录不支持符号链接或目录联接。');
      }
      const expectDir = directory || index < pieces.length - 1;
      if (expectDir ? !info.isDirectory() : !info.isFile() || info.nlink > 1) {
        throw new AppError(400, 'invalid_file', '插件文件类型无效或包含硬链接。');
      }
    }
    const canonical = await realpath(current);
    if (!inside(root, canonical)) {
      throw new AppError(403, 'path_escape', '路径超出了授权目录。');
    }
    return canonical;
  } catch (error) {
    if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR')) {
      throw new AppError(404, 'file_missing', '目标插件文件或目录不存在。');
    }
    throw error;
  }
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
    const scanDir = await checkAuthorizedPath(root.directory, folder, true);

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
          const canonical = await checkAuthorizedPath(root.directory, candidate.relPath, false);
          const { text, modifiedAt } = await readSafeUtf8(canonical, MAX_MANIFEST_BYTES);
          const parsedJson = parseJsonStrict(text);
          const validated = localPluginManifestSchema.safeParse(parsedJson);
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
        manifestCanonical = await checkAuthorizedPath(root.directory, manifestRel, false);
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
          const indexCanonical = await checkAuthorizedPath(root.directory, indexRel, false);
          const codeFile = await readSafeUtf8(indexCanonical, MAX_CODE_BYTES);
          merged.code = codeFile.text;
          latestModifiedAt = Math.max(latestModifiedAt, codeFile.modifiedAt);
        }

        const validated = localPluginManifestSchema.safeParse(merged);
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
