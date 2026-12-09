import { createHash, randomUUID } from 'node:crypto';
import { link, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { idSchema, relativePathSchema } from '../shared/actions.ts';
import { sanitizeOpmlUrl } from '../shared/opml.ts';
import type { Workspace } from '../shared/workspace.ts';
import { AppError, hasCode } from './filesystem.ts';
import { inspectRasterImage } from './rasterImage.ts';
import { checkPath } from './resources.ts';
import type { RootStore } from './roots.ts';
import { clipArticleMarkdown, fetchRssFeed, htmlToCleanMarkdown, RssFeedCache } from './rssProxy.ts';
import { createRssStateStore, rssStatePatchSchema } from './rssState.ts';
import { fetchSafePublic } from './ssrfGuard.ts';
import type { FetchSafePublicOptions } from './ssrfGuard.ts';

const publicUrl = z.string().max(1600).refine((url) => Boolean(sanitizeOpmlUrl(url)));
const articleSchema = z.strictObject({
  title: z.string().trim().min(1).max(300), url: publicUrl, source: z.string().max(240).optional(),
  author: z.string().max(240).optional(), publishedAt: z.string().max(64).optional(), markdown: z.string().max(32_000),
});
const clipSchema = z.strictObject({
  rootId: idSchema, folder: z.union([z.literal(''), relativePathSchema]),
  article: articleSchema, fetchFullPage: z.boolean().optional(), filename: z.string().max(160).optional(),
});

function validate<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new AppError(400, 'invalid_input', 'RSS 请求参数无效。');
  return result.data;
}

function fileStem(title: string) {
  const base = title.replace(/\.md$/iu, '').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/gu, ' ')
    .trim().replace(/^\.+|[ .]+$/gu, '').slice(0, 90).trim().replace(/[.]+$/u, '') || 'RSS 剪藏';
  return /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(base) ? '_' + base : base;
}

async function saveClipping(roots: RootStore, input: z.infer<typeof clipSchema>, markdown: string) {
  const root = await roots.get(input.rootId);
  if (!root.writable) throw new AppError(403, 'read_only_root', '该目录仅授权读取。');
  const directory = await checkPath(root.directory, input.folder, true);
  const text = clipArticleMarkdown({ ...input.article, markdown });
  const stem = fileStem(input.filename || input.article.title);
  const temp = join(directory, '.mlw-' + randomUUID() + '.tmp');
  let createdTemp = false;
  try {
    const file = await open(temp, 'wx');
    createdTemp = true;
    try { await file.writeFile(text, 'utf8'); }
    finally { await file.close(); }
    const current = await roots.get(input.rootId);
    if (!current.writable || await checkPath(current.directory, input.folder, true) !== directory) {
      throw new AppError(403, 'root_changed', '目标授权目录已变化。');
    }
    for (let index = 1; index <= 100; index++) {
      const filename = stem + (index === 1 ? '' : ` (${index})`) + '.md';
      const path = input.folder ? input.folder + '/' + filename : filename;
      if (!relativePathSchema.safeParse(path).success) throw new AppError(400, 'invalid_path', '剪藏文件路径无效。');
      try {
        await link(temp, join(directory, filename));
        return { location: { rootId: input.rootId, path }, bytes: Buffer.byteLength(text) };
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
      }
    }
    throw new AppError(409, 'clip_name_busy', '目标目录已有过多同名文件。');
  } finally {
    if (createdTemp) await rm(temp, { force: true });
  }
}

async function cancellable<T>(reply: FastifyReply, run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  reply.raw.once('close', abort);
  try { return await run(controller.signal); }
  finally { reply.raw.off('close', abort); }
}

export function registerRssRoutes(app: FastifyInstance, roots: RootStore, dataDirectory: string,
  loadWorkspace: () => Promise<{ workspace: Workspace }>, network?: Pick<FetchSafePublicOptions, 'fetchFn' | 'lookupFn'>) {
  const state = createRssStateStore(dataDirectory);
  let cache = new RssFeedCache();
  let previousPolicy = '';
  async function policy() {
    const configured = (await loadWorkspace()).workspace.home.rssPolicy;
    const hosts = configured?.allowedHosts ? [...new Set(configured.allowedHosts)].sort() : undefined;
    const key = JSON.stringify([configured?.allowHttp === true, hosts]);
    if (key !== previousPolicy) {
      previousPolicy = key;
      cache = new RssFeedCache();
    }
    return { rules: { ...network, allowHttp: configured?.allowHttp === true, allowedHosts: hosts ? new Set(hosts) : undefined }, cache };
  }
  app.post('/api/rss/fetch', { bodyLimit: 8 * 1024 }, async (request, reply) => {
    const { url, force } = validate(z.strictObject({ url: publicUrl, force: z.boolean().optional() }), request.body);
    const { rules, cache: feedCache } = await policy();
    const { feed, fetchedAt, cached, finalUrl } = await cancellable(reply, (signal) => fetchRssFeed(url, {
      ...rules, signal, forceRefresh: force, cache: feedCache, maxBytes: 2 * 1024 * 1024, timeoutMs: 9000, maxRedirects: 5,
    }));
    return { feedTitle: feed.title, siteUrl: feed.url, feedUrl: finalUrl, fetchedAt, cached,
      entries: feed.entries.map(({ contentHtml, id, ...entry }) => ({
        ...entry, id: createHash('sha256').update(url).update('\0').update(id).digest('hex'),
        markdown: (contentHtml ? htmlToCleanMarkdown(contentHtml, entry.url || finalUrl) : '').slice(0, 32_000),
      })),
    };
  });
  app.get('/api/rss/image', async (request, reply) => {
    const { url } = validate(z.strictObject({ url: publicUrl }), request.query);
    const { rules } = await policy();
    const response = await cancellable(reply, (signal) => fetchSafePublic(url, {
      ...rules, signal, maxBytes: 4 * 1024 * 1024, timeoutMs: 6000, accept: 'image/png,image/jpeg,image/webp,image/gif',
    }));
    if (response.status < 200 || response.status >= 300) throw new AppError(502, 'image_http_error', '远程图片暂不可用。');
    const bytes = Buffer.from(response.bytes);
    const image = inspectRasterImage(bytes);
    return reply.type(image.mime).header('Content-Security-Policy', "default-src 'none'; sandbox").send(bytes);
  });
  app.get('/api/rss/state', async () => state.load());
  app.put('/api/rss/state', { bodyLimit: 64 * 1024 }, async (request) => state.update(validate(rssStatePatchSchema, request.body)));
  app.post('/api/rss/clip', { bodyLimit: 256 * 1024 }, async (request, reply) => {
    const input = validate(clipSchema, request.body);
    const root = await roots.get(input.rootId);
    if (!root.writable) throw new AppError(403, 'read_only_root', '该目录仅授权读取。');
    await checkPath(root.directory, input.folder, true);
    let markdown = input.article.markdown;
    if (input.fetchFullPage) {
      const { rules } = await policy();
      const response = await cancellable(reply, (signal) => fetchSafePublic(input.article.url, {
        ...rules, signal, maxBytes: 2 * 1024 * 1024, timeoutMs: 10_000, accept: 'text/html,application/xhtml+xml',
      }));
      if (response.status < 200 || response.status >= 300) throw new AppError(502, 'article_http_error', '文章正文暂不可用。');
      markdown = htmlToCleanMarkdown(response.text, response.url);
    }
    return saveClipping(roots, input, markdown);
  });
}
