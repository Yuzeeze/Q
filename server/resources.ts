import { createHash, randomBytes } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, open, opendir, realpath, stat } from 'node:fs/promises';
import { join, parse, posix, relative, sep } from 'node:path';
import type { FileLocation } from '../shared/actions.ts';
import { obsidianPathUri, relativePathSchema } from '../shared/actions.ts';
import type {
  FileKind, FileListing, ImageMimeType, LibraryQuery, NoteDocument, NoteSaveResult, RootGrant,
} from '../shared/files.ts';
import { fileKind, MAX_ASSET_BYTES, MAX_NOTE_BYTES, MAX_PDF_BYTES, MAX_VIDEO_BYTES } from '../shared/files.ts';
import { AppError, atomicWrite, hasCode, withWriteLock } from './filesystem.ts';
import type { RootStore } from './roots.ts';
import { inside } from './roots.ts';

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const invalidFile = () => new AppError(400, 'invalid_file', '文件路径、类型或格式无效。');
const changedFile = () => new AppError(409, 'note_conflict', '磁盘上的文件已变化。请查看磁盘版本后再处理。');

const mimeExtensions: Record<ImageMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

function detectImageMime(bytes: Uint8Array): ImageMimeType | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && (Buffer.from(bytes.subarray(0, 6)).toString('ascii') === 'GIF87a'
    || Buffer.from(bytes.subarray(0, 6)).toString('ascii') === 'GIF89a')) return 'image/gif';
  if (bytes.length >= 12 && Buffer.from(bytes.subarray(0, 4)).toString('ascii') === 'RIFF'
    && Buffer.from(bytes.subarray(8, 12)).toString('ascii') === 'WEBP') return 'image/webp';
}

function videoMimeType(path: string): string {
  if (/\.webm$/iu.test(path)) return 'video/webm';
  return 'video/mp4';
}

function safeTargetPath(candidate: string, dataPath: string): boolean {
  if (candidate === parse(candidate).root) return false;
  if (process.platform === 'win32' && !/^[a-z]:[\\/]/iu.test(candidate)) return false;
  if (inside(dataPath, candidate) || inside(candidate, dataPath)) return false;
  return true;
}

async function readBounded(path: string, limit: number, allowLinks = false) {
  const flags = process.platform === 'win32' || allowLinks
    ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const expected = allowLinks ? await stat(path, { bigint: true }) : await lstat(path, { bigint: true });
  const file = await open(path, flags);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || (!allowLinks && (expected.isSymbolicLink() || info.nlink > 1))
      || info.ino !== expected.ino || info.dev !== expected.dev) throw invalidFile();
    if (info.size > BigInt(limit)) throw new AppError(413, 'file_too_large', '文件超过大小限制。');
    const bytes = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw changedFile();
      offset += bytesRead;
    }
    const restat = await file.stat({ bigint: true });
    if (restat.mtimeNs !== info.mtimeNs || restat.size !== info.size || restat.ctimeNs !== info.ctimeNs) throw changedFile();
    return { bytes, version: digest(info.mtimeNs.toString() + ':' + info.ino + ':' + digest(bytes)), mode: Number(info.mode & 0o777n) };
  } finally {
    await file.close();
  }
}

export function createResources(roots: RootStore, dataDirectory: string) {
  async function resolvedDataPath() {
    await mkdir(dataDirectory, { recursive: true });
    return realpath(dataDirectory);
  }

  async function checkPath(root: RootGrant, path: string, directory = false) {
    if (!path && directory) return root.directory;
    if (!relativePathSchema.safeParse(path).success) throw invalidFile();
    let current = root.directory;
    const pieces = path.split('/');
    try {
      for (const [index, piece] of pieces.entries()) {
        current = join(current, piece);
        const info = await lstat(current);
        const expectedDirectory = directory || index < pieces.length - 1;
        if (info.isSymbolicLink()) {
          if (!root.followLinks) throw new AppError(403, 'symlink_denied', '不支持符号链接或目录联接（可在目录授权中勾选允许跟随链接）。');
          const resolved = await stat(current);
          if (expectedDirectory ? !resolved.isDirectory() : !resolved.isFile()) throw invalidFile();
          continue;
        }
        if (expectedDirectory ? !info.isDirectory() : !info.isFile() || (!root.followLinks && info.nlink > 1)) throw invalidFile();
      }
      const canonical = await realpath(current);
      if (!root.followLinks) {
        if (!inside(root.directory, canonical)) throw new AppError(403, 'path_escape', '路径超出了授权目录。');
      } else {
        const dataPath = await resolvedDataPath();
        if (!inside(root.directory, canonical) && !safeTargetPath(canonical, dataPath)) {
          throw new AppError(403, 'path_escape', '链接目标指向不受允许的系统或应用数据目录。');
        }
      }
      return canonical;
    } catch (error) {
      if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR')) throw new AppError(404, 'file_missing', '目标文件或目录不存在。');
      throw error;
    }
  }

  async function resolveFile(location: FileLocation, type: FileKind) {
    if (fileKind(location.path) !== type) throw invalidFile();
    const root = await roots.get(location.rootId);
    return { path: await checkPath(root, location.path), root };
  }

  async function locate(path: string, type: FileKind, preferredRoot?: string): Promise<FileLocation> {
    if (fileKind(path) !== type) throw invalidFile();
    const matches = (await roots.list()).filter(({ directory }) => inside(directory, path));
    const root = matches.find(({ id }) => id === preferredRoot)
      ?? matches.sort((a, b) => b.directory.length - a.directory.length)[0];
    if (!root) throw new AppError(403, 'root_not_granted', '此文件不在授权目录中。请在设置 → 目录授权中添加它所在的目录。');
    const location = { rootId: root.id, path: relative(root.directory, path).split(sep).join('/') };
    await resolveFile(location, type);
    return location;
  }

  async function list(query: LibraryQuery): Promise<FileListing> {
    const root = await roots.get(query.rootId);
    const initial = await checkPath(root, query.folder, true);
    const result: FileListing = { files: [], limited: false };
    const needle = query.search.trim().toLocaleLowerCase();
    const visitedDirs = new Set<string>([initial]);
    let inspected = 0;

    async function scan(current: string, prefix: string, depth: number) {
      if (depth > 30) {
        result.limited = true;
        return;
      }
      for await (const entry of await opendir(current)) {
        inspected++;
        if (inspected > 16000 || result.files.length >= 500) {
          result.limited = true;
          break;
        }
        if (entry.name.startsWith('.') || !relativePathSchema.safeParse(entry.name).success) continue;
        if (entry.isSymbolicLink() && !root.followLinks) continue;
        const tail = prefix ? prefix + '/' + entry.name : entry.name;
        let isDir = entry.isDirectory();
        let isFile = entry.isFile();
        if (entry.isSymbolicLink() && root.followLinks) {
          const targetInfo = await stat(join(current, entry.name)).catch(() => undefined);
          if (!targetInfo) continue;
          isDir = targetInfo.isDirectory();
          isFile = targetInfo.isFile();
        }
        if (isDir) {
          const child = await checkPath(root, tail, true).catch(() => undefined);
          if (!child || visitedDirs.has(child)) continue;
          visitedDirs.add(child);
          await scan(child, tail, depth + 1).catch((error: unknown) => {
            if (!hasCode(error, 'EACCES') && !hasCode(error, 'EPERM')) throw error;
            result.limited = true;
          });
          continue;
        }
        const kind = fileKind(entry.name);
        if (isFile && kind && (query.kind === 'all' || query.kind === kind) && tail.toLocaleLowerCase().includes(needle)) {
          result.files.push({ path: tail, kind });
        }
      }
    }

    await scan(initial, query.folder, 0);
    result.files.sort((a, b) => a.path.localeCompare(b.path));
    return result;
  }

  async function inspectNote(location: FileLocation) {
    const { path, root } = await resolveFile(location, 'markdown');
    const data = await readBounded(path, MAX_NOTE_BYTES, root.followLinks);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(data.bytes);
      if (text.includes('\u0000')) throw invalidFile();
    } catch {
      throw new AppError(415, 'invalid_encoding', '只能编辑 UTF-8 编码的 Markdown。');
    }
    const note: NoteDocument = { text, version: data.version, writable: root.writable, obsidianUri: obsidianPathUri(path) };
    return { ...data, note, path };
  }

  async function note(location: FileLocation) {
    return (await inspectNote(location)).note;
  }

  async function ensureSafeParentDir(root: RootGrant, relativeDir: string): Promise<string> {
    if (!relativeDir || relativeDir === '.') return root.directory;
    if (!relativePathSchema.safeParse(relativeDir).success) throw invalidFile();
    let current = root.directory;
    for (const piece of relativeDir.split('/')) {
      current = join(current, piece);
      const info = await lstat(current).catch((error: unknown) => {
        if (hasCode(error, 'ENOENT')) return null;
        throw error;
      });
      if (!info) {
        await mkdir(current);
      } else if (info.isSymbolicLink()) {
        if (!root.followLinks) throw new AppError(403, 'symlink_denied', '目标路径包含未允许的目录链接。');
        const resolved = await stat(current);
        if (!resolved.isDirectory()) throw invalidFile();
      } else if (!info.isDirectory()) {
        throw invalidFile();
      }
    }
    const canonical = await realpath(current);
    const dataPath = await resolvedDataPath();
    if (!root.followLinks && !inside(root.directory, canonical)) throw new AppError(403, 'path_escape', '路径超出了授权目录。');
    if (root.followLinks && !inside(root.directory, canonical) && !safeTargetPath(canonical, dataPath)) {
      throw new AppError(403, 'path_escape', '链接目标超出允许范围。');
    }
    return canonical;
  }

  async function createNote(location: FileLocation, text: string): Promise<NoteDocument> {
    if (fileKind(location.path) !== 'markdown') throw invalidFile();
    const root = await roots.get(location.rootId);
    if (!root.writable) throw new AppError(403, 'read_only_root', '该目录仅授权读取，无法新建笔记。');
    const dirPart = posix.dirname(location.path);
    const filePart = posix.basename(location.path);
    const parentCanonical = await ensureSafeParentDir(root, dirPart === '.' ? '' : dirPart);
    const target = join(parentCanonical, filePart);
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > MAX_NOTE_BYTES) throw new AppError(413, 'file_too_large', '笔记超过 1 MiB。');
    const handle = await open(target, 'wx', 0o600).catch((error: unknown) => {
      if (hasCode(error, 'EEXIST')) throw new AppError(409, 'file_exists', '同名 Markdown 笔记已存在，请更换文件名。');
      throw error;
    });
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return note(location);
  }

  async function saveNote(location: FileLocation, version: string, text: string): Promise<NoteSaveResult> {
    const { path, root } = await resolveFile(location, 'markdown');
    if (!root.writable) throw new AppError(403, 'read_only_root', '该目录仅授权读取。');
    const key = digest(process.platform === 'win32' ? path.toLocaleLowerCase('en-US') : path);
    return withWriteLock(join(dataDirectory, 'note-locks', key + '.lock'), async () => {
      const current = await inspectNote(location);
      if (!current.note.writable || current.path !== path || current.version !== version) throw changedFile();
      const encodingMark = current.bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? current.bytes.subarray(0, 3) : Buffer.alloc(0);
      const bytes = Buffer.concat([encodingMark, Buffer.from(text, 'utf8')]);
      if (bytes.length > MAX_NOTE_BYTES) throw new AppError(413, 'file_too_large', '笔记超过 1 MiB。');
      const backupFile = 'note-backups/' + key + '.md';
      if (!bytes.equals(current.bytes)) {
        await mkdir(join(dataDirectory, 'note-backups'), { recursive: true });
        await atomicWrite(join(dataDirectory, backupFile), current.bytes);
        // Atomic replace acts on `path` (realpath), so symlinks remain intact when followLinks is enabled.
        await atomicWrite(path, bytes, current.mode, async () => {
          const latest = await inspectNote(location);
          if (!latest.note.writable || latest.path !== path || latest.version !== version) throw changedFile();
        });
      }
      const saved = await inspectNote(location);
      if (!saved.bytes.equals(bytes)) throw changedFile();
      return { note: saved.note, backupFile };
    });
  }

  async function readNoteAsset(rootId: string, notePath: string, rawRef: string): Promise<{ bytes: Buffer; mimeType: ImageMimeType }> {
    const root = await roots.get(rootId);
    await checkPath(root, notePath, false);
    let cleaned = rawRef.trim().replace(/^!\[\[/u, '').replace(/\]\]$/u, '').split('|')[0].split('#')[0].trim();
    try { cleaned = decodeURIComponent(cleaned); } catch { /* keep raw */ }
    cleaned = cleaned.replaceAll('\\', '/').replace(/^\.\//u, '');
    if (!cleaned || /^[a-z]+:/iu.test(cleaned) || cleaned.startsWith('/')) throw invalidFile();

    const noteDir = posix.dirname(notePath);
    const baseDir = noteDir === '.' ? '' : noteDir;
    const candidates: string[] = [];

    const relativeCandidate = posix.normalize(baseDir ? baseDir + '/' + cleaned : cleaned);
    if (relativeCandidate && relativeCandidate !== '.' && !relativeCandidate.startsWith('..') && !relativeCandidate.startsWith('/')) {
      candidates.push(relativeCandidate);
    }
    if (!cleaned.includes('/')) {
      const assetsCandidate = baseDir ? baseDir + '/assets/' + cleaned : 'assets/' + cleaned;
      if (!candidates.includes(assetsCandidate)) candidates.push(assetsCandidate);
      if (!candidates.includes(cleaned)) candidates.push(cleaned);
    } else if (!cleaned.startsWith('..') && !candidates.includes(cleaned)) {
      candidates.push(cleaned);
    }

    let resolvedPath: string | undefined;
    for (const candidate of candidates) {
      if (!relativePathSchema.safeParse(candidate).success) continue;
      const found = await checkPath(root, candidate, false).catch(() => undefined);
      if (found) {
        resolvedPath = found;
        break;
      }
    }
    if (!resolvedPath) throw new AppError(404, 'asset_missing', '未在授权目录中找到该图片。');
    const { bytes } = await readBounded(resolvedPath, MAX_ASSET_BYTES, root.followLinks);
    const mimeType = detectImageMime(bytes);
    if (!mimeType) throw new AppError(415, 'unsupported_image', '只支持 PNG、JPEG、WebP 或 GIF 图片。');
    return { bytes, mimeType };
  }

  async function saveNoteAsset(rootId: string, notePath: string, mimeType: ImageMimeType, dataBase64: string) {
    const root = await roots.get(rootId);
    if (!root.writable) throw new AppError(403, 'read_only_root', '该目录仅授权读取，无法保存粘贴图片。');
    await checkPath(root, notePath, false);
    const raw = dataBase64.replace(/^data:[^;]+;base64,/iu, '');
    const bytes = Buffer.from(raw, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_ASSET_BYTES) {
      throw new AppError(413, 'asset_too_large', '图片大小超过 10 MiB 限制。');
    }
    const detected = detectImageMime(bytes);
    if (!detected || detected !== mimeType) {
      throw new AppError(415, 'unsupported_image', '图片文件内容与格式不匹配，仅支持 PNG、JPEG、WebP 或 GIF。');
    }
    const noteDir = posix.dirname(notePath);
    const assetsRelDir = noteDir === '.' ? 'assets' : noteDir + '/assets';
    const assetsCanonical = await ensureSafeParentDir(root, assetsRelDir);
    const now = new Date();
    const stamp = [
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
      '-',
      String(now.getHours()).padStart(2, '0'),
      String(now.getMinutes()).padStart(2, '0'),
      String(now.getSeconds()).padStart(2, '0'),
    ].join('');
    const filename = stamp + '-' + randomBytes(2).toString('hex') + '.' + mimeExtensions[mimeType];
    const target = join(assetsCanonical, filename);
    const handle = await open(target, 'wx', 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const relativePath = 'assets/' + filename;
    return { relativePath, markdown: '![](' + relativePath + ')' };
  }

  async function openMedia(location: FileLocation, kind: 'pdf' | 'video', rangeHeader?: string) {
    const { path, root } = await resolveFile(location, kind);
    const info = root.followLinks ? await stat(path) : await lstat(path);
    if (!info.isFile() || (!root.followLinks && (info.isSymbolicLink() || info.nlink > 1))) throw invalidFile();
    const limit = kind === 'pdf' ? MAX_PDF_BYTES : MAX_VIDEO_BYTES;
    if (info.size > limit) throw new AppError(413, 'file_too_large', '文件超过大小限制。');
    if (kind === 'pdf') {
      const handle = await open(path, constants.O_RDONLY);
      try {
        const probe = Buffer.alloc(Math.min(1024, info.size));
        await handle.read(probe, 0, probe.length, 0);
        if (!probe.includes('%PDF-')) throw invalidFile();
      } finally {
        await handle.close();
      }
    }
    const contentType = kind === 'pdf' ? 'application/pdf' : videoMimeType(location.path);
    const headers: Record<string, string | number> = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      ...(kind === 'pdf' ? { 'Content-Disposition': 'attachment' } : {}),
    };
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/iu.exec(rangeHeader.trim());
      if (!match || (!match[1] && !match[2])) {
        throw new AppError(416, 'range_not_satisfiable', '无效的 Range 请求头。');
      }
      const total = info.size;
      let start: number;
      let end: number;
      if (match[1] === '') {
        const suffix = Number(match[2]);
        if (!Number.isFinite(suffix) || suffix <= 0) throw new AppError(416, 'range_not_satisfiable', '无效的 Range 请求。');
        start = Math.max(0, total - suffix);
        end = total - 1;
      } else {
        start = Number(match[1]);
        end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
        throw new AppError(416, 'range_not_satisfiable', '请求的字节范围超出文件大小。');
      }
      headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
      headers['Content-Length'] = end - start + 1;
      return { status: 206 as const, headers, stream: createReadStream(path, { start, end }) };
    }
    headers['Content-Length'] = info.size;
    return { status: 200 as const, headers, stream: createReadStream(path) };
  }

  async function pdf(location: FileLocation) {
    const { path, root } = await resolveFile(location, 'pdf');
    const { bytes } = await readBounded(path, MAX_PDF_BYTES, root.followLinks);
    if (!bytes.subarray(0, 1024).includes('%PDF-')) throw invalidFile();
    return bytes;
  }

  return { list, locate, note, createNote, saveNote, readNoteAsset, saveNoteAsset, openMedia, pdf };
}
