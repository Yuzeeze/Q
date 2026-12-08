import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { relativePathSchema } from '../shared/actions.ts';
import { fileKind, MAX_NOTE_BYTES } from '../shared/files.ts';
import {
  appendMarkdownTask,
  parseMarkdownTasks,
  updateMarkdownTaskStatus,
  updateMarkdownTaskTitle,
} from '../shared/markdownTasks.ts';
import type { MarkdownTaskStatus } from '../shared/markdownTasks.ts';
import { AppError, atomicWrite, hasCode, withWriteLock } from './filesystem.ts';
import type { RootStore } from './roots.ts';
import { inside } from './roots.ts';

const MAX_SCAN_FILES = 500;
const MAX_INSPECTED_ENTRIES = 16_000;
const MAX_TOTAL_READ_BYTES = 8 * 1024 * 1024;
const MAX_SCAN_DEPTH = 30;
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

const digest = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
const invalidFile = () => new AppError(400, 'invalid_file', '文件路径、类型或格式无效。');
const conflictError = () => new AppError(409, 'note_conflict', '磁盘上的笔记已变化，请刷新后再试。');

export interface MarkdownTaskItem {
  id: string;
  rootId: string;
  path: string;
  line: number;
  lineIndex: number;
  rawLine: string;
  lineHash: string;
  fileVersion: string;
  status: MarkdownTaskStatus;
  title: string;
  dueAt?: string;
  writable: boolean;
}

export interface ScanMarkdownTasksInput {
  rootId: string;
  folder?: string;
  excludeFolders?: readonly string[];
}

export interface ScanMarkdownTasksResult {
  tasks: MarkdownTaskItem[];
  limited: boolean;
  scannedFiles: number;
}

export interface ToggleMarkdownTaskInput {
  rootId: string;
  path: string;
  line: number;
  status: MarkdownTaskStatus;
  expectedRawLine?: string;
  lineHash?: string;
  fileVersion?: string;
  expectedMtimeMs?: number;
}

export interface ToggleMarkdownTaskResult {
  fileVersion: string;
  lineHash: string;
  rawLine: string;
  status: MarkdownTaskStatus;
  backupFile: string;
}

export interface RenameMarkdownTaskInput {
  rootId: string;
  path: string;
  line: number;
  title: string;
  expectedRawLine?: string;
  lineHash?: string;
  fileVersion?: string;
  expectedMtimeMs?: number;
}

export interface RenameMarkdownTaskResult {
  fileVersion: string;
  lineHash: string;
  rawLine: string;
  title: string;
  backupFile: string;
}

export interface CreateMarkdownTaskInput {
  rootId: string;
  path: string;
  title: string;
  status?: MarkdownTaskStatus;
  dueAt?: string;
}

export interface CreateMarkdownTaskResult {
  task: MarkdownTaskItem;
  createdFile: boolean;
  fileVersion: string;
  backupFile?: string;
}

async function checkAuthorizedPath(root: string, relPath: string, directory = false): Promise<string> {
  if (!relPath && directory) return root;
  if (!relativePathSchema.safeParse(relPath).success) throw invalidFile();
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
        throw invalidFile();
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

interface BoundedReadResult {
  bytes: Buffer;
  version: string;
  mode: number;
  mtimeMs: number;
}

async function readAuthorizedFile(path: string, limit: number): Promise<BoundedReadResult> {
  const flags =
    process.platform === 'win32'
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const expected = await lstat(path, { bigint: true });
  const file = await open(path, flags);
  try {
    const info = await file.stat({ bigint: true });
    if (
      !info.isFile() ||
      expected.isSymbolicLink() ||
      info.nlink > 1 ||
      info.ino !== expected.ino ||
      info.dev !== expected.dev
    ) {
      throw invalidFile();
    }
    if (info.size > BigInt(limit)) {
      throw new AppError(413, 'file_too_large', '笔记文件超过大小上限。');
    }
    const bytes = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw conflictError();
      offset += bytesRead;
    }
    const restat = await file.stat({ bigint: true });
    if (restat.mtimeNs !== info.mtimeNs || restat.size !== info.size || restat.ctimeNs !== info.ctimeNs) {
      throw conflictError();
    }
    return {
      bytes,
      version: digest(`${info.mtimeNs.toString()}:${info.ino}:${digest(bytes)}`),
      mode: Number(info.mode & 0o777n),
      mtimeMs: Number(info.mtimeNs / 1_000_000n),
    };
  } finally {
    await file.close();
  }
}

function decodeUtf8PreservingBom(bytes: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new AppError(415, 'invalid_encoding', '仅支持 UTF-8 编码的 Markdown 文件。');
  }
  if (text.includes('\u0000')) {
    throw new AppError(415, 'invalid_encoding', '不支持包含二进制空字符的文件。');
  }
  return text;
}

function normalizeExcludes(excludeFolders?: readonly string[]): string[] {
  if (!excludeFolders || excludeFolders.length === 0) return [];
  const normalized: string[] = [];
  for (const raw of excludeFolders) {
    const cleaned = raw.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/gu, '');
    if (cleaned) normalized.push(cleaned);
  }
  return normalized;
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

function extractLineAt(text: string, lineNumber: number): string | null {
  if (!Number.isInteger(lineNumber) || lineNumber < 1) return null;
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  if (body.length === 0) return null;
  let currentLine = 1;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const code = body.charCodeAt(i);
    if (code === 0x0d && body.charCodeAt(i + 1) === 0x0a) {
      if (currentLine === lineNumber) return body.slice(start, i);
      currentLine += 1;
      i += 1;
      start = i + 1;
    } else if (code === 0x0a) {
      if (currentLine === lineNumber) return body.slice(start, i);
      currentLine += 1;
      start = i + 1;
    }
  }
  if (start < body.length && currentLine === lineNumber) {
    return body.slice(start);
  }
  return null;
}

function lockKeyForPath(canonicalPath: string): string {
  return digest(process.platform === 'win32' ? canonicalPath.toLocaleLowerCase('en-US') : canonicalPath);
}

export interface MarkdownTaskService {
  scan(input: ScanMarkdownTasksInput): Promise<ScanMarkdownTasksResult>;
  toggle(input: ToggleMarkdownTaskInput): Promise<ToggleMarkdownTaskResult>;
  rename(input: RenameMarkdownTaskInput): Promise<RenameMarkdownTaskResult>;
  create(input: CreateMarkdownTaskInput): Promise<CreateMarkdownTaskResult>;
}

/**
 * Authorized-root Markdown task scanner and byte-preserving writer using
 * `shared/markdownTasks.ts`, `withWriteLock`, and `atomicWrite` with 409 conflict guards.
 */
export function createMarkdownTaskService(roots: RootStore, dataDirectory: string): MarkdownTaskService {
  async function scan(input: ScanMarkdownTasksInput): Promise<ScanMarkdownTasksResult> {
    const root = await roots.get(input.rootId);
    const folder = input.folder ?? '';
    const startDir = await checkAuthorizedPath(root.directory, folder, true);
    const excludes = normalizeExcludes(input.excludeFolders);

    const tasks: MarkdownTaskItem[] = [];
    let limited = false;
    let scannedFiles = 0;
    let inspected = 0;
    let totalBytes = 0;

    async function walk(currentDir: string, prefix: string, depth: number): Promise<void> {
      if (depth > MAX_SCAN_DEPTH) {
        limited = true;
        return;
      }
      for await (const entry of await opendir(currentDir)) {
        inspected += 1;
        if (inspected > MAX_INSPECTED_ENTRIES || scannedFiles >= MAX_SCAN_FILES || totalBytes >= MAX_TOTAL_READ_BYTES) {
          limited = true;
          break;
        }
        if (entry.isSymbolicLink() || entry.name.startsWith('.') || !relativePathSchema.safeParse(entry.name).success) {
          continue;
        }
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (isExcluded(relPath, excludes)) continue;

        if (entry.isDirectory()) {
          try {
            const childDir = await checkAuthorizedPath(root.directory, relPath, true);
            await walk(childDir, relPath, depth + 1);
          } catch (error) {
            if (error instanceof AppError && [400, 403, 404].includes(error.status)) continue;
            if (hasCode(error, 'EACCES') || hasCode(error, 'EPERM') || hasCode(error, 'ENOENT')) {
              limited = true;
              continue;
            }
            throw error;
          }
          continue;
        }

        if (!entry.isFile() || fileKind(entry.name) !== 'markdown') continue;

        try {
          const canonical = await checkAuthorizedPath(root.directory, relPath, false);
          const data = await readAuthorizedFile(canonical, MAX_NOTE_BYTES);
          if (totalBytes + data.bytes.length > MAX_TOTAL_READ_BYTES) {
            limited = true;
            break;
          }
          totalBytes += data.bytes.length;
          scannedFiles += 1;
          const text = decodeUtf8PreservingBom(data.bytes);
          const parsedTasks = parseMarkdownTasks(text, relPath);
          for (const item of parsedTasks) {
            tasks.push({
              id: `${root.id}:${item.path}#L${item.line}`,
              rootId: root.id,
              path: item.path,
              line: item.line,
              lineIndex: item.line - 1,
              rawLine: item.rawLine,
              lineHash: digest(item.rawLine),
              fileVersion: data.version,
              status: item.status,
              title: item.title,
              ...(item.dueAt !== undefined ? { dueAt: item.dueAt } : {}),
              writable: root.writable,
            });
          }
        } catch (error) {
          if (error instanceof AppError && [400, 403, 404, 409, 413, 415].includes(error.status)) continue;
          if (hasCode(error, 'ENOENT') || hasCode(error, 'EACCES') || hasCode(error, 'EPERM')) continue;
          throw error;
        }
      }
    }

    await walk(startDir, folder, 0);
    tasks.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
    return { tasks, limited, scannedFiles };
  }

  async function mutateExistingTask(params: {
    rootId: string;
    path: string;
    line: number;
    expectedRawLine?: string;
    lineHash?: string;
    fileVersion?: string;
    expectedMtimeMs?: number;
    apply: (text: string, currentRawLine: string) => { ok: true; content: string } | { ok: false; reason: 'stale' | 'invalid' };
  }): Promise<{ fileVersion: string; rawLine: string; lineHash: string; backupFile: string }> {
    if (fileKind(params.path) !== 'markdown') throw invalidFile();
    if (params.expectedRawLine === undefined && params.lineHash === undefined) {
      throw new AppError(400, 'missing_line_guard', '必须提供 expectedRawLine 或 lineHash 以防止误改错行。');
    }

    const root = await roots.get(params.rootId);
    if (!root.writable) {
      throw new AppError(403, 'read_only_root', '该授权目录仅允许只读访问。');
    }

    const canonical = await checkAuthorizedPath(root.directory, params.path, false);
    const key = lockKeyForPath(canonical);
    const lockPath = join(dataDirectory, 'note-locks', `${key}.lock`);

    return withWriteLock(lockPath, async () => {
      const current = await readAuthorizedFile(canonical, MAX_NOTE_BYTES);
      if (params.fileVersion !== undefined && current.version !== params.fileVersion) {
        throw conflictError();
      }
      if (params.expectedMtimeMs !== undefined && Math.abs(current.mtimeMs - params.expectedMtimeMs) > 1) {
        throw conflictError();
      }

      const currentText = decodeUtf8PreservingBom(current.bytes);
      const currentRawLine = extractLineAt(currentText, params.line);
      if (currentRawLine === null) throw conflictError();
      if (params.expectedRawLine !== undefined && currentRawLine !== params.expectedRawLine) {
        throw conflictError();
      }
      if (params.lineHash !== undefined && digest(currentRawLine) !== params.lineHash) {
        throw conflictError();
      }

      const updated = params.apply(currentText, currentRawLine);
      if (!updated.ok) {
        if (updated.reason === 'stale') throw conflictError();
        throw new AppError(400, 'invalid_task', '目标行不是有效的 Markdown 任务或新内容无效。');
      }

      const nextBytes = Buffer.from(updated.content, 'utf8');
      if (nextBytes.length > MAX_NOTE_BYTES) {
        throw new AppError(413, 'file_too_large', '写入后的笔记超过 1 MiB 上限。');
      }

      const backupFile = `note-backups/${key}.md`;
      if (!nextBytes.equals(current.bytes)) {
        await mkdir(join(dataDirectory, 'note-backups'), { recursive: true });
        await atomicWrite(join(dataDirectory, backupFile), current.bytes);
        await atomicWrite(canonical, nextBytes, current.mode, async () => {
          const latest = await readAuthorizedFile(canonical, MAX_NOTE_BYTES);
          if (latest.version !== current.version) throw conflictError();
        });
      }

      const saved = await readAuthorizedFile(canonical, MAX_NOTE_BYTES);
      if (!saved.bytes.equals(nextBytes)) throw conflictError();
      const savedText = decodeUtf8PreservingBom(saved.bytes);
      const nextRawLine = extractLineAt(savedText, params.line);
      if (nextRawLine === null) throw conflictError();

      return {
        fileVersion: saved.version,
        rawLine: nextRawLine,
        lineHash: digest(nextRawLine),
        backupFile,
      };
    });
  }

  async function toggle(input: ToggleMarkdownTaskInput): Promise<ToggleMarkdownTaskResult> {
    const result = await mutateExistingTask({
      rootId: input.rootId,
      path: input.path,
      line: input.line,
      expectedRawLine: input.expectedRawLine,
      lineHash: input.lineHash,
      fileVersion: input.fileVersion,
      expectedMtimeMs: input.expectedMtimeMs,
      apply: (text, currentRawLine) => updateMarkdownTaskStatus(text, input.line, currentRawLine, input.status),
    });
    return {
      ...result,
      status: input.status,
    };
  }

  async function rename(input: RenameMarkdownTaskInput): Promise<RenameMarkdownTaskResult> {
    const result = await mutateExistingTask({
      rootId: input.rootId,
      path: input.path,
      line: input.line,
      expectedRawLine: input.expectedRawLine,
      lineHash: input.lineHash,
      fileVersion: input.fileVersion,
      expectedMtimeMs: input.expectedMtimeMs,
      apply: (text, currentRawLine) => updateMarkdownTaskTitle(text, input.line, currentRawLine, input.title),
    });
    const parsed = parseMarkdownTasks(result.rawLine, input.path)[0];
    return {
      ...result,
      title: parsed?.title ?? input.title.trim(),
    };
  }

  async function create(input: CreateMarkdownTaskInput): Promise<CreateMarkdownTaskResult> {
    if (fileKind(input.path) !== 'markdown' || !relativePathSchema.safeParse(input.path).success) {
      throw invalidFile();
    }
    const root = await roots.get(input.rootId);
    if (!root.writable) {
      throw new AppError(403, 'read_only_root', '该授权目录仅允许只读访问。');
    }

    const parts = input.path.split('/');
    const parentRel = parts.slice(0, -1).join('/');
    const fileName = parts[parts.length - 1];
    const canonicalParent = await checkAuthorizedPath(root.directory, parentRel, true);
    const targetPath = join(canonicalParent, fileName);
    if (!inside(root.directory, dirname(targetPath))) {
      throw new AppError(403, 'path_escape', '路径超出了授权目录。');
    }

    const key = lockKeyForPath(targetPath);
    const lockPath = join(dataDirectory, 'note-locks', `${key}.lock`);
    const status = input.status ?? 'todo';

    return withWriteLock(lockPath, async () => {
      const existingStat = await lstat(targetPath).catch((error: unknown) => {
        if (hasCode(error, 'ENOENT')) return null;
        throw error;
      });

      if (existingStat === null) {
        const appended = appendMarkdownTask('', input.title, status, input.dueAt);
        if (!appended.ok) {
          throw new AppError(400, 'invalid_task', '任务标题或截止日期无效。');
        }
        const bytes = Buffer.from(appended.content, 'utf8');
        if (bytes.length > MAX_NOTE_BYTES) {
          throw new AppError(413, 'file_too_large', '笔记超过 1 MiB 上限。');
        }
        const handle = await open(targetPath, 'wx', 0o600).catch((error: unknown) => {
          if (hasCode(error, 'EEXIST')) throw conflictError();
          throw error;
        });
        try {
          await handle.writeFile(bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
        const canonicalCreated = await checkAuthorizedPath(root.directory, input.path, false);
        const saved = await readAuthorizedFile(canonicalCreated, MAX_NOTE_BYTES);
        const savedText = decodeUtf8PreservingBom(saved.bytes);
        const createdTask = parseMarkdownTasks(savedText, input.path).at(-1);
        if (!createdTask) {
          throw new AppError(500, 'task_create_failed', '创建任务后未能解析新任务。');
        }
        return {
          createdFile: true,
          fileVersion: saved.version,
          task: {
            id: `${root.id}:${createdTask.path}#L${createdTask.line}`,
            rootId: root.id,
            path: createdTask.path,
            line: createdTask.line,
            lineIndex: createdTask.line - 1,
            rawLine: createdTask.rawLine,
            lineHash: digest(createdTask.rawLine),
            fileVersion: saved.version,
            status: createdTask.status,
            title: createdTask.title,
            ...(createdTask.dueAt !== undefined ? { dueAt: createdTask.dueAt } : {}),
            writable: root.writable,
          },
        };
      }

      if (existingStat.isSymbolicLink()) {
        throw new AppError(403, 'symlink_denied', '不支持符号链接或目录联接。');
      }
      const canonical = await checkAuthorizedPath(root.directory, input.path, false);
      const current = await readAuthorizedFile(canonical, MAX_NOTE_BYTES);
      const currentText = decodeUtf8PreservingBom(current.bytes);
      const appended = appendMarkdownTask(currentText, input.title, status, input.dueAt);
      if (!appended.ok) {
        throw new AppError(400, 'invalid_task', '任务标题或截止日期无效。');
      }
      const hasBom = current.bytes.subarray(0, 3).equals(UTF8_BOM);
      const bodyBytes = Buffer.from(appended.content.startsWith('\uFEFF') ? appended.content.slice(1) : appended.content, 'utf8');
      const nextBytes = hasBom ? Buffer.concat([UTF8_BOM, bodyBytes]) : bodyBytes;
      if (nextBytes.length > MAX_NOTE_BYTES) {
        throw new AppError(413, 'file_too_large', '写入后的笔记超过 1 MiB 上限。');
      }

      const backupFile = `note-backups/${key}.md`;
      await mkdir(join(dataDirectory, 'note-backups'), { recursive: true });
      await atomicWrite(join(dataDirectory, backupFile), current.bytes);
      await atomicWrite(canonical, nextBytes, current.mode, async () => {
        const latest = await readAuthorizedFile(canonical, MAX_NOTE_BYTES);
        if (latest.version !== current.version) throw conflictError();
      });

      const saved = await readAuthorizedFile(canonical, MAX_NOTE_BYTES);
      const savedText = decodeUtf8PreservingBom(saved.bytes);
      const createdTask = parseMarkdownTasks(savedText, input.path).at(-1);
      if (!createdTask) {
        throw new AppError(500, 'task_create_failed', '追加任务后未能解析新任务。');
      }

      return {
        createdFile: false,
        fileVersion: saved.version,
        backupFile,
        task: {
          id: `${root.id}:${createdTask.path}#L${createdTask.line}`,
          rootId: root.id,
          path: createdTask.path,
          line: createdTask.line,
          lineIndex: createdTask.line - 1,
          rawLine: createdTask.rawLine,
          lineHash: digest(createdTask.rawLine),
          fileVersion: saved.version,
          status: createdTask.status,
          title: createdTask.title,
          ...(createdTask.dueAt !== undefined ? { dueAt: createdTask.dueAt } : {}),
          writable: root.writable,
        },
      };
    });
  }

  return { scan, toggle, rename, create };
}
