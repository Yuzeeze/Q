import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  aiAnchorSchema,
  providerSchema,
  type AiAnchor,
  type AiThreadSummary,
  type Provider,
} from '../shared/ai.ts';
import { AppError, atomicWrite, hasCode } from './filesystem.ts';
import { protection } from './chatgpt.ts';

const anchorsMapSchema = z.record(
  z.string().regex(/^\d{1,4}$/),
  z.array(aiAnchorSchema).max(6),
);

const archive = z.strictObject({
  provider: providerSchema,
  model: z.string().min(1).max(200),
  title: z.string().trim().min(1).max(120),
  courseId: z.string().min(1).max(120).optional(),
  courseName: z.string().trim().min(1).max(120).optional(),
  accountId: z.string().regex(/^[0-9a-f]{8,64}$/).optional(),
  updatedAt: z.number().int().min(0).optional(),
  anchors: anchorsMapSchema.optional(),
  input: z.array(z.strictObject({
    role: z.enum(['assistant', 'user']),
    content: z.string().min(1).max(32000),
  })).min(2).max(400),
}).refine(({ input }) => input.length % 2 === 0 && input.every((item, i) => item.role === (i % 2 ? 'assistant' : 'user')));

type ArchiveChat = z.infer<typeof archive>;

const idSchema = z.string().regex(/^\d{13}-[0-9a-f-]{36}$/);
const sourceFilterSchema = z.strictObject({
  rootId: z.string().min(1).max(120),
  path: z.string().min(1).max(1000),
});

const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('save'), id: idSchema.optional(), chat: archive }),
  z.strictObject({ action: z.literal('list'), provider: providerSchema }),
  z.strictObject({
    action: z.literal('summaries'),
    provider: providerSchema,
    courseId: z.string().min(1).max(120).optional(),
    query: z.string().max(120).optional(),
    source: sourceFilterSchema.optional(),
  }),
  z.strictObject({ action: z.enum(['read', 'delete']), provider: providerSchema, id: idSchema }),
  z.strictObject({
    action: z.literal('rename'),
    provider: providerSchema,
    id: idSchema,
    title: z.string().trim().min(1).max(120),
  }),
]);

function summarize(id: string, chat: ArchiveChat): AiThreadSummary {
  const createdMs = Number(id.slice(0, 13));
  return {
    id,
    provider: chat.provider,
    model: chat.model,
    title: chat.title,
    ...(chat.courseId ? { courseId: chat.courseId } : {}),
    ...(chat.courseName ? { courseName: chat.courseName } : {}),
    ...(chat.accountId ? { accountId: chat.accountId } : {}),
    updatedAt: chat.updatedAt ?? (Number.isFinite(createdMs) ? createdMs : Date.now()),
    turnCount: Math.floor(chat.input.length / 2),
    ...(chat.anchors && Object.keys(chat.anchors).length > 0 ? { anchors: chat.anchors } : {}),
    ...(!chat.courseId && !chat.accountId ? { legacy: true } : {}),
  };
}

function matchesSource(anchors: Record<string, AiAnchor[]> | undefined, source: { rootId: string; path: string }): boolean {
  if (!anchors) return false;
  return Object.values(anchors).some((list) =>
    list.some((item) => item.rootId === source.rootId && item.path === source.path),
  );
}

// Snapshots and index are DPAPI-protected. Only timestamp filenames and provider folders exist in plaintext.
export function registerHistory(app: FastifyInstance, root: string) {
  const summaryCache = new Map<Provider, Map<string, AiThreadSummary>>();

  async function loadProviderSummaries(provider: Provider, dir: string): Promise<Map<string, AiThreadSummary>> {
    const entries = (await readdir(dir)).filter((entry) => idSchema.safeParse(entry).success);
    const entrySet = new Set(entries);
    let cached = summaryCache.get(provider);

    if (!cached) {
      cached = new Map();
      const indexFile = join(dir, 'index.protected');
      try {
        const raw = await readFile(indexFile);
        const parsed = JSON.parse(await protection.decrypt(raw)) as AiThreadSummary[];
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item && typeof item.id === 'string' && entrySet.has(item.id)) {
              cached.set(item.id, item);
            }
          }
        }
      } catch (err) {
        if (!hasCode(err, 'ENOENT')) {
          // Index missing or unreadable: rebuild transparently from encrypted thread files below.
        }
      }
      summaryCache.set(provider, cached);
    }

    // Prune deleted files
    for (const key of Array.from(cached.keys())) {
      if (!entrySet.has(key)) cached.delete(key);
    }

    // Hydrate any unindexed (e.g. legacy) files
    let dirty = false;
    for (const entry of entries) {
      if (cached.has(entry)) continue;
      try {
        const raw = await readFile(join(dir, entry));
        const chat = archive.parse(JSON.parse(await protection.decrypt(raw)));
        if (chat.provider === provider) {
          cached.set(entry, summarize(entry, chat));
          dirty = true;
        }
      } catch {
        // Skip corrupt or undecryptable legacy entry without crashing listing.
      }
    }

    if (dirty && cached.size > 0) {
      await persistIndex(dir, cached);
    }
    return cached;
  }

  async function persistIndex(dir: string, map: Map<string, AiThreadSummary>) {
    try {
      const payload = JSON.stringify(Array.from(map.values()));
      await atomicWrite(join(dir, 'index.protected'), await protection.encrypt(payload));
    } catch {
      // Index is purely an optimization; primary thread files remain source of truth.
    }
  }

  app.post('/api/ai/history', { bodyLimit: 512 * 1024 }, async (request) => {
    const result = command.safeParse(request.body);
    if (!result.success) throw new AppError(400, 'invalid_history', '对话过长或格式错误，请分段保存。');
    const data = result.data;
    const provider = data.action === 'save' ? data.chat.provider : data.provider;
    const dir = join(root, 'history', provider);
    await mkdir(dir, { recursive: true });

    if (data.action === 'save') {
      const name = data.id ?? `${Date.now()}-${randomUUID()}`;
      await atomicWrite(join(dir, name), await protection.encrypt(JSON.stringify(data.chat)));
      const map = summaryCache.get(provider);
      if (map) {
        map.set(name, summarize(name, data.chat));
        await persistIndex(dir, map);
      }
      return { id: name };
    }

    if (data.action === 'list') {
      return (await readdir(dir)).filter((entry) => idSchema.safeParse(entry).success).sort().reverse();
    }

    if (data.action === 'summaries') {
      const map = await loadProviderSummaries(provider, dir);
      const q = data.query?.trim().toLowerCase() ?? '';
      let list = Array.from(map.values());
      if (data.courseId) {
        list = list.filter((item) => item.courseId === data.courseId);
      }
      if (data.source) {
        const src = data.source;
        list = list.filter((item) => matchesSource(item.anchors, src));
      }
      if (q) {
        list = list.filter((item) => {
          if (item.title.toLowerCase().includes(q)) return true;
          if (item.courseName?.toLowerCase().includes(q)) return true;
          if (item.anchors) {
            for (const anchorList of Object.values(item.anchors)) {
              for (const anchor of anchorList) {
                if (
                  anchor.title.toLowerCase().includes(q)
                  || anchor.heading?.toLowerCase().includes(q)
                  || anchor.excerpt?.toLowerCase().includes(q)
                ) {
                  return true;
                }
              }
            }
          }
          return false;
        });
      }
      list.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
      return list;
    }

    const filePath = join(dir, data.id);
    if (data.action === 'delete') {
      await unlink(filePath).catch((err) => {
        if (!hasCode(err, 'ENOENT')) throw err;
      });
      const map = summaryCache.get(provider);
      if (map) {
        map.delete(data.id);
        await persistIndex(dir, map);
      }
      return { removed: true };
    }

    if (data.action === 'rename') {
      const chat = archive.parse(JSON.parse(await protection.decrypt(await readFile(filePath))));
      if (chat.provider !== provider) throw new AppError(409, 'provider_mismatch', '对话服务不匹配。');
      const updated: ArchiveChat = { ...chat, title: data.title, updatedAt: Date.now() };
      await atomicWrite(filePath, await protection.encrypt(JSON.stringify(updated)));
      const map = summaryCache.get(provider);
      if (map) {
        map.set(data.id, summarize(data.id, updated));
        await persistIndex(dir, map);
      }
      return { id: data.id, title: updated.title, updatedAt: updated.updatedAt };
    }

    const chat = archive.parse(JSON.parse(await protection.decrypt(await readFile(filePath))));
    if (chat.provider !== provider) throw new AppError(409, 'provider_mismatch', '对话服务不匹配。');
    return chat;
  });
}
