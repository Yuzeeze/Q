import { opendir } from 'node:fs/promises';
import { relativePathSchema } from '../shared/actions.ts';
import { parseDashboardImport } from '../shared/dashboardImport.ts';
import type { InsightSource } from '../shared/homeWidgets.ts';
import { AppError, hasCode } from './filesystem.ts';
import { checkPath, readBounded } from './resources.ts';
import type { RootStore } from './roots.ts';

export type DashboardFolderQuery = { rootId: string; folder: string; kind: InsightSource; filePattern?: string };
const extensions: Record<InsightSource, RegExp> = {
  duowei: /\.duowei$/iu, annotations: /\.json$/iu, wechat: /\.(?:json|duowei)$/iu,
};
const MAX_FILES = 60;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 6000;

function matchesPattern(name: string, pattern?: string) {
  if (!pattern) return true;
  const text = name.toLowerCase();
  const glob = pattern.toLowerCase();
  let file = 0;
  let index = 0;
  let star = -1;
  let expansion = 0;
  while (file < text.length) {
    if (glob[index] === '?' || glob[index] === text[file]) { index++; file++; }
    else if (glob[index] === '*') { star = index++; expansion = file; }
    else if (star !== -1) { index = star + 1; file = ++expansion; }
    else return false;
  }
  while (glob[index] === '*') index++;
  return index === glob.length;
}

export async function readDashboardFolder(roots: RootStore, query: DashboardFolderQuery) {
  const root = await roots.get(query.rootId);
  const directory = await checkPath(root.directory, query.folder, true);
  const files: { name: string; text: string }[] = [];
  let inspected = 0;
  let scanned = 0;
  let totalBytes = 0;
  let limited = false;
  const skip = (error: unknown) => error instanceof AppError && [400, 403, 404, 409, 413].includes(error.status)
    || hasCode(error, 'ENOENT') || hasCode(error, 'EACCES') || hasCode(error, 'EPERM');

  async function walk(current: string, prefix: string, depth: number) {
    if (depth > 20) { limited = true; return; }
    for await (const entry of await opendir(current)) {
      if (++inspected > MAX_ENTRIES || scanned >= MAX_FILES || totalBytes >= MAX_BYTES) { limited = true; return; }
      if (entry.isSymbolicLink() || entry.name.startsWith('.') || !relativePathSchema.safeParse(entry.name).success) continue;
      const path = prefix ? prefix + '/' + entry.name : entry.name;
      try {
        if (entry.isDirectory()) {
          await walk(await checkPath(root.directory, path, true), path, depth + 1);
          continue;
        }
        if (!entry.isFile() || !extensions[query.kind].test(entry.name) || !matchesPattern(entry.name, query.filePattern)) continue;
        scanned++;
        const file = await readBounded(await checkPath(root.directory, path), MAX_BYTES - totalBytes);
        totalBytes += file.bytes.length;
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes);
          const json: unknown = JSON.parse(text);
          if (json && typeof json === 'object' && !Array.isArray(json)) files.push({ name: path, text });
          else limited = true;
        } catch { limited = true; }
      } catch (error) {
        if (!skip(error)) throw error;
        limited = true;
      }
    }
  }
  await walk(directory, query.folder, 0);
  files.sort((a, b) => a.name.localeCompare(b.name));
  return { source: query.folder || root.label, ...parseDashboardImport(query.kind, files), scannedAt: Date.now(), limited };
}

export type DashboardFolderResult = Awaited<ReturnType<typeof readDashboardFolder>>;
