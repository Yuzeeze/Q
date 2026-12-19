import { freemem } from 'node:os';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { defaultStudioState, studioStateSchema } from '../shared/studio.ts';
import { AppError, atomicWrite, hasCode } from './filesystem.ts';
import { studioProtection } from './studioProtection.ts';

const courseKeySchema = z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/);
const loadBodySchema = z.strictObject({ courseId: courseKeySchema });
const saveBodySchema = z.strictObject({ state: studioStateSchema });

/**
 * Local DPAPI-encrypted persistence for Study Studio spatial canvas cards, highlights, and templates.
 * Only course keys exist as filenames; all quotes, notes, and AI answers stay DPAPI-protected.
 *
 * Non-destructive compatibility guard:
 * - Refuses to parse-reset or overwrite an existing encrypted file whose schema/version is newer
 *   or unrecognized by the current version (returns 409 `studio_incompatible`).
 * - Writes a `.protected.bak` safety backup before replacing an existing encrypted canvas file.
 */
export function registerStudio(app: FastifyInstance, root: string) {
  const protection = studioProtection();
  app.addHook('onClose', async () => { protection.close(); });
  const dir = join(root, 'studio');
  const cache = new Map<string, { json: string; raw: Buffer }>();
  function remember(id: string, json: string, raw: Buffer) {
    cache.delete(id);
    cache.set(id, { json, raw });
    const limit = freemem() < 1024 ** 3 ? 2 : 8;
    while (cache.size > limit) cache.delete(cache.keys().next().value!);
  }
  const writeQueue = new Map<string, Promise<void>>();

  async function inspectExistingFile(filePath: string, known?: { json: string; raw: Buffer }): Promise<
    | { status: 'missing' }
    | { status: 'valid'; raw: Buffer; state: z.infer<typeof studioStateSchema> }
    | { status: 'incompatible'; message: string }
  > {
    let raw: Buffer;
    try {
      raw = await readFile(filePath);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return { status: 'missing' };
      throw error;
    }

    // Only skip decryption if every byte still matches a validated snapshot.
    if (known?.raw.equals(raw)) return { status: 'valid', raw, state: JSON.parse(known.json) };
    let parsed: unknown;
    try {
      const decrypted = await protection.decrypt(raw);
      parsed = JSON.parse(decrypted);
    } catch {
      return {
        status: 'incompatible',
        message: '本机精读画布加密文件无法解密或已损坏，原文件已保留，已阻止覆盖写入。',
      };
    }

    const version = (parsed as { version?: unknown } | null)?.version;
    if (typeof version === 'number' && version > 1) {
      return {
        status: 'incompatible',
        message: `检测到更高版本的精读画布数据（version=${version}），原文件已保留并已拒绝覆盖，请升级 Q 后再打开。`,
      };
    }

    const validated = studioStateSchema.safeParse(parsed);
    if (!validated.success) {
      return {
        status: 'incompatible',
        message: '检测到包含当前版本无法识别字段或来源类型的精读画布数据，原文件已保留并已阻止覆盖写入。',
      };
    }

    return { status: 'valid', raw, state: validated.data };
  }

  app.post('/api/studio/load', async (request) => {
    const parsed = loadBodySchema.safeParse(request.body);
    if (!parsed.success) throw new AppError(400, 'studio_invalid', '课程标识格式无效。');
    const { courseId } = parsed.data;
    const pending = writeQueue.get(courseId);
    if (pending) await pending.catch(() => {});
    protection.prepare();

    const filePath = join(dir, `${courseId}.protected`);
    const inspected = await inspectExistingFile(filePath, cache.get(courseId)).catch(() => {
      throw new AppError(500, 'studio_read_failed', '无法读取本机精读画布数据。');
    });

    if (inspected.status === 'missing') {
      return defaultStudioState(courseId);
    }
    if (inspected.status === 'incompatible') {
      throw new AppError(409, 'studio_incompatible', inspected.message);
    }

    remember(courseId, JSON.stringify(inspected.state), inspected.raw);
    return inspected.state;
  });

  app.post('/api/studio/save', { bodyLimit: 1024 * 1024 }, async (request) => {
    const parsed = saveBodySchema.safeParse(request.body);
    if (!parsed.success) throw new AppError(400, 'studio_invalid', '精读画布数据格式无效或超出上限。');
    const { state } = parsed.data;
    const serialized = JSON.stringify(state);
    const filePath = join(dir, `${state.courseId}.protected`);
    const backupPath = join(dir, `${state.courseId}.protected.bak`);

    const prev = writeQueue.get(state.courseId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      await mkdir(dir, { recursive: true });
      // Guard against overwriting an existing incompatible/newer canvas file on disk
      const existing = await inspectExistingFile(filePath, cache.get(state.courseId));
      if (existing.status === 'incompatible') {
        throw new AppError(409, 'studio_incompatible', existing.message);
      }
      if (existing.status === 'valid' && cache.get(state.courseId)?.json === serialized &&
          cache.get(state.courseId)?.raw.equals(existing.raw)) return;
      const encrypted = await protection.encrypt(serialized);
      if (existing.status === 'valid') await atomicWrite(backupPath, existing.raw);
      await atomicWrite(filePath, encrypted);
      remember(state.courseId, serialized, Buffer.from(encrypted));
    });
    writeQueue.set(state.courseId, next);
    try { await next; } finally { if (writeQueue.get(state.courseId) === next) writeQueue.delete(state.courseId); }
    return { saved: true, updatedAt: Date.now() };
  });
}
