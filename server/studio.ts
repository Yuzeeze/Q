import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { defaultStudioState, studioStateSchema } from '../shared/studio.ts';
import { AppError, atomicWrite, hasCode } from './filesystem.ts';
import { protection } from './chatgpt.ts';

const courseKeySchema = z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/);
const loadBodySchema = z.strictObject({ courseId: courseKeySchema });
const saveBodySchema = z.strictObject({ state: studioStateSchema });

/**
 * Local DPAPI-encrypted persistence for Study Studio spatial canvas cards, highlights, and templates.
 * Only course keys exist as filenames; all quotes, notes, and AI answers stay DPAPI-protected.
 */
export function registerStudio(app: FastifyInstance, root: string) {
  const dir = join(root, 'studio');
  const cache = new Map<string, string>();
  const writeQueue = new Map<string, Promise<void>>();

  app.post('/api/studio/load', async (request) => {
    const parsed = loadBodySchema.safeParse(request.body);
    if (!parsed.success) throw new AppError(400, 'studio_invalid', '课程标识格式无效。');
    const { courseId } = parsed.data;
    const pending = writeQueue.get(courseId);
    if (pending) await pending.catch(() => {});
    const hit = cache.get(courseId);
    if (hit) return JSON.parse(hit);

    const filePath = join(dir, `${courseId}.protected`);
    try {
      const raw = await readFile(filePath);
      const decrypted = await protection.decrypt(raw);
      const state = studioStateSchema.parse(JSON.parse(decrypted));
      cache.set(courseId, JSON.stringify(state));
      return state;
    } catch (error) {
      if (hasCode(error, 'ENOENT')) {
        return defaultStudioState(courseId);
      }
      throw new AppError(500, 'studio_read_failed', '无法读取本机精读画布数据。');
    }
  });

  app.post('/api/studio/save', { bodyLimit: 1024 * 1024 }, async (request) => {
    const parsed = saveBodySchema.safeParse(request.body);
    if (!parsed.success) throw new AppError(400, 'studio_invalid', '精读画布数据格式无效或超出上限。');
    const { state } = parsed.data;
    const serialized = JSON.stringify(state);
    cache.set(state.courseId, serialized);
    const prev = writeQueue.get(state.courseId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      await mkdir(dir, { recursive: true });
      const filePath = join(dir, `${state.courseId}.protected`);
      await atomicWrite(filePath, await protection.encrypt(serialized));
    });
    writeQueue.set(state.courseId, next);
    await next;
    return { saved: true, updatedAt: Date.now() };
  });
}
