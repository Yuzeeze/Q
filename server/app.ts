import { timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import Fastify from 'fastify';
import { registerAi } from './ai.ts';
import { registerStudio } from './studio.ts';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { MAX_CONFIG_BYTES, SCHEMA_VERSION } from '../shared/workspace.ts';
import type { Workspace } from '../shared/workspace.ts';
import { AppError } from './filesystem.ts';
import { createStore } from './store.ts';
import { fileLocationSchema, idSchema, relativePathSchema } from '../shared/actions.ts';
import { librarySchema, localPickerSchema, noteWriteSchema, rootSchema } from '../shared/files.ts';
import { createRootStore } from './roots.ts';
import { createResources } from './resources.ts';
import { runnerCsp, runnerHtml } from './pluginRunner.ts';
import { createLocalPicker } from './localPicker.ts';
import { readHomePagesSource } from './homePagesSource.ts';
import { createMarkdownTaskService } from './markdownTasks.ts';
import { weatherCandidateSchema, weatherProviderSchema } from '../shared/home.ts';
import { createWeatherProxy } from './weatherProxy.ts';
import { createWeatherSecretsStore } from './weatherSecrets.ts';
import { createVaultStatsService } from './vaultStats.ts';
import { createWatchStreams } from './watchStreams.ts';
import { readDashboardFolder } from './dashboardFolder.ts';
import { registerRssRoutes } from './rssRoutes.ts';
import { createSearchIndexService } from './searchIndex.ts';
import { createLocalPluginScanner } from './localPlugins.ts';
import type { FetchSafePublicOptions } from './ssrfGuard.ts';
import { directoryWatchSchema, insightSources } from '../shared/homeWidgets.ts';
import type { ChooseLocalPath } from './localPicker.ts';

const saveEnvelope = z.strictObject({ revision: z.uuid(), workspace: z.unknown() });
const markdownTaskStatus = z.enum(['todo', 'doing', 'done']);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const markdownTaskTitle = z.string().trim().min(1).max(240)
  .refine((title) => !/[\u0000-\u001f\u007f]/u.test(title), '任务标题不能包含换行或控制字符');
const markdownTaskPath = relativePathSchema.refine((path) => /\.md$/iu.test(path), '请选择 Markdown 笔记');
const markdownTaskLocation = { rootId: idSchema, path: markdownTaskPath };
const markdownTaskScan = z.strictObject({
  rootId: idSchema,
  folder: z.union([z.literal(''), relativePathSchema]).optional(),
  exclude: z.union([relativePathSchema, z.array(relativePathSchema).max(20)]).optional(),
});
const markdownTaskGuard = {
  ...markdownTaskLocation,
  line: z.number().int().min(1).max(1_048_576),
  fileVersion: sha256,
  expectedRawLine: z.string().max(12 * 1024).optional(),
  lineHash: sha256.optional(),
};
const hasMarkdownTaskGuard = ({ expectedRawLine, lineHash }: { expectedRawLine?: string; lineHash?: string }) =>
  expectedRawLine !== undefined || lineHash !== undefined;
const markdownTaskToggle = z.strictObject({ ...markdownTaskGuard, status: markdownTaskStatus }).refine(hasMarkdownTaskGuard);
const markdownTaskRename = z.strictObject({ ...markdownTaskGuard, title: markdownTaskTitle }).refine(hasMarkdownTaskGuard);
const markdownTaskCreate = z.strictObject({
  ...markdownTaskLocation, title: markdownTaskTitle, status: markdownTaskStatus.optional(), dueAt: z.iso.date().optional(),
});

function validate<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new AppError(400, 'invalid_input', (issue.path.join('.') || '输入') + ' · ' + issue.message);
  }
  return result.data;
}

export type SecurityAuditEvent = {
  kind: 'auth_rejected' | 'host_rejected' | 'origin_rejected';
  method: string;
  url: string;
  origin: string | null;
};

type AppOptions = {
  dataDirectory: string;
  staticDirectory?: string;
  pdfAssetDirectory?: string;
  devOrigin?: string;
  hostForTests?: string;
  desktopToken?: string;
  runtimeMode?: 'web' | 'dev' | 'desktop';
  appVersion?: string;
  deferBackgroundInit?: boolean;
  onBackgroundServicesReady?: (info: { watchersMs: number }) => void;
  onSecurityEvent?: (event: SecurityAuditEvent) => void;
  chooseLocalPath?: ChooseLocalPath;
  rssNetwork?: Pick<FetchSafePublicOptions, 'fetchFn' | 'lookupFn'>;
};

export type AppInstance = FastifyInstance & {
  startBackgroundServices: () => Promise<void>;
};

function matchesToken(expected: string, provided: unknown): boolean {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

export function createApp(options: AppOptions): AppInstance {
  const app = Fastify({ bodyLimit: MAX_CONFIG_BYTES });
  const store = createStore(options.dataDirectory);
  const roots = createRootStore(options.dataDirectory);
  const resources = createResources(roots, options.dataDirectory);
  const markdownTasks = createMarkdownTaskService(roots, options.dataDirectory);
  const weatherSecrets = createWeatherSecretsStore(options.dataDirectory);
  const weather = createWeatherProxy(weatherSecrets);
  const vaultStats = createVaultStatsService(roots);
  const searchIndex = createSearchIndexService(roots);
  const localPlugins = createLocalPluginScanner(roots);
  const watchStreams = createWatchStreams((rootId) => {
    vaultStats.invalidateRoot(rootId);
    searchIndex.invalidateRoot(rootId);
  });
  const picker = createLocalPicker(roots, resources, options.chooseLocalPath);
  let watchSync: Promise<void> = Promise.resolve();
  let backgroundStarted = false;
  let backgroundWatchersReady = false;
  let backgroundPromise: Promise<void> | null = null;
  let closing = false;
  function syncAuthorizedRoots(force = false) {
    watchSync = watchSync.then(async () => {
      if (closing) return;
      watchStreams.syncRoots(await roots.watchable(), force);
    }).catch(() => {
      watchStreams.syncRoots([]);
      app.log.warn('Could not synchronize authorized directory watchers');
    });
    return watchSync;
  }
  function startBackgroundServices(): Promise<void> {
    if (backgroundPromise) return backgroundPromise;
    backgroundStarted = true;
    const t0 = performance.now();
    // Directory watchers initialize asynchronously in background; file authorization
    // (roots.get / validateGrant) and token/origin/host checks remain active upfront.
    // Windows file picker spawns lazily on first /api/local-picker call so startup never
    // blocks on PowerShell/Add-Type cold start.
    backgroundPromise = syncAuthorizedRoots().finally(() => {
      if (!closing) {
        backgroundWatchersReady = true;
        options.onBackgroundServicesReady?.({ watchersMs: Math.round(performance.now() - t0) });
      }
    });
    return backgroundPromise;
  }
  app.addHook('onListen', async () => {
    if (!options.deferBackgroundInit) {
      setImmediate(() => {
        if (!closing) void startBackgroundServices();
      });
    }
  });
  app.addHook('preClose', async () => { closing = true; picker.close(); watchStreams.close(); });
  app.addHook('onClose', async () => { searchIndex.clearCache(); });

  app.addHook('onRequest', async (request, reply) => {
    const address = app.server.address();
    const host = options.hostForTests ?? (address && typeof address === 'object' ? '127.0.0.1:' + address.port : '');
    const origin = request.headers.origin;
    if (!host || request.headers.host !== host) {
      options.onSecurityEvent?.({ kind: 'host_rejected', method: request.method, url: request.url, origin: origin ?? null });
      throw new AppError(403, 'untrusted_host', '只接受本机回环地址。');
    }
    const trustedOrigin = options.devOrigin ?? 'http://' + host;
    if ((origin && origin !== trustedOrigin) || request.headers['sec-fetch-site'] === 'cross-site') {
      options.onSecurityEvent?.({ kind: 'origin_rejected', method: request.method, url: request.url, origin: origin ?? null });
      throw new AppError(403, 'untrusted_origin', '请求来源不受信任。');
    }

    const apiRequest = request.url.startsWith('/api/');
    if (apiRequest) reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');

    if (apiRequest && options.desktopToken) {
      if (!matchesToken(options.desktopToken, request.headers['x-mlw-token'])) {
        options.onSecurityEvent?.({ kind: 'auth_rejected', method: request.method, url: request.url, origin: origin ?? null });
        throw new AppError(401, 'unauthorized', '缺少有效的桌面会话认证令牌。');
      }
    }

    if (apiRequest && !['GET', 'HEAD'].includes(request.method)) {
      if (origin !== trustedOrigin) {
        options.onSecurityEvent?.({ kind: 'origin_rejected', method: request.method, url: request.url, origin: origin ?? null });
        throw new AppError(403, 'untrusted_origin', '写入需要本应用的同源请求。');
      }
      if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        throw new AppError(415, 'json_required', '写入需要 JSON 请求。');
      }
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) return reply.code(error.status).send({ code: error.code, message: error.message });
    const status = error instanceof Error && 'statusCode' in error ? error.statusCode : undefined;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply.code(status).send({ code: 'bad_request', message: '请求内容有误或超过大小限制。' });
    }
    request.log.error('Local storage operation failed');
    return reply.code(500).send({ code: 'storage_error', message: '本地读写失败，请检查目录权限、文件占用或剩余磁盘空间。' });
  });

  app.get('/plugin-runtime', async (_request, reply) => reply
    .header('Content-Security-Policy', runnerCsp)
    .header('Cache-Control', 'no-store')
    .type('text/html; charset=utf-8').send(runnerHtml));
  registerAi(app, options.dataDirectory);
  registerStudio(app, join(options.dataDirectory, 'ai'));
  app.get('/api/runtime/health', async () => ({
    ok: true,
    mode: options.runtimeMode ?? 'web',
    appVersion: options.appVersion ?? '0.1.0',
    schemaVersion: SCHEMA_VERSION,
    pid: process.pid,
    securityReady: true,
    backgroundWatchersReady,
  }));
  app.get('/api/workspace', async () => store.load());
  app.put('/api/workspace', async (request) => {
    const result = saveEnvelope.safeParse(request.body);
    if (!result.success) throw new AppError(400, 'invalid_request', '保存请求缺少有效版本或配置。');
    return store.save(result.data.workspace as Workspace, result.data.revision);
  });

  app.get('/api/roots', async () => {
    const result = await roots.list();
    if (backgroundStarted || !options.deferBackgroundInit) {
      void syncAuthorizedRoots();
    }
    return result;
  });
  app.post('/api/roots', async (request) => {
    const result = await roots.grant(validate(rootSchema, request.body));
    await syncAuthorizedRoots(true);
    return result;
  });
  app.put('/api/roots', async (request) => {
    const result = await roots.reconnect(validate(rootSchema, request.body));
    await syncAuthorizedRoots(true);
    return result;
  });
  app.delete('/api/roots', async (request) => {
    const result = await roots.revoke(validate(idSchema, request.body));
    await syncAuthorizedRoots(true);
    return result;
  });
  app.get('/api/watch/events', { exposeHeadRoute: false }, (request, reply) => {
    void startBackgroundServices();
    return watchStreams.attach(request, reply);
  });
  app.post('/api/local-picker', async (request, reply) => {
    const selection = validate(localPickerSchema, request.body);
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once('close', abort);
    try {
      const result = await picker.pick(selection, controller.signal);
      if (result?.kind === 'document') await syncAuthorizedRoots();
      return { selection: result };
    } finally {
      reply.raw.off('close', abort);
    }
  });
  app.post('/api/home-pages/public-source', async (request) =>
    readHomePagesSource(validate(z.strictObject({ url: z.string().max(2000) }), request.body).url));
  app.post('/api/weather/search', { bodyLimit: 64 * 1024 }, async (request, reply) => {
    const input = validate(z.strictObject({
      provider: weatherProviderSchema, query: z.string().trim().min(1).max(80),
    }), request.body);
    const signal = new AbortController();
    const abort = () => signal.abort();
    reply.raw.once('close', abort);
    try { return { candidates: await weather.search(input, { signal: signal.signal, timeoutMs: 8000 }) }; }
    finally { reply.raw.off('close', abort); }
  });
  app.post('/api/weather/forecast', { bodyLimit: 64 * 1024 }, async (request, reply) => {
    const input = validate(z.strictObject({
      provider: weatherProviderSchema, city: z.string().trim().max(80), resolved: weatherCandidateSchema.optional(),
      unit: z.enum(['c', 'f']), includeAqi: z.boolean().optional(), force: z.boolean().optional(),
    }), request.body);
    const signal = new AbortController();
    const abort = () => signal.abort();
    reply.raw.once('close', abort);
    try { return await weather.forecast(input, { signal: signal.signal, timeoutMs: 9000 }); }
    finally { reply.raw.off('close', abort); }
  });
  app.get('/api/weather/secret', async () => weatherSecrets.getStatus());
  app.put('/api/weather/secret', { bodyLimit: 4096 }, async (request) => weatherSecrets.save(validate(z.strictObject({
    host: z.string().max(120), apiKey: z.string().max(256),
  }), request.body)));
  app.delete('/api/weather/secret', { bodyLimit: 4096 }, async (request) => {
    validate(z.strictObject({}), request.body);
    return weatherSecrets.clear();
  });
  app.get('/api/files', async (request, reply) => {
    const abort = new AbortController();
    const stop = () => abort.abort();
    reply.raw.once('close', stop);
    try { return await resources.list(validate(librarySchema, request.query), abort.signal); }
    finally { reply.raw.off('close', stop); }
  });
  app.get('/api/note', async (request) => resources.note(validate(fileLocationSchema, request.query)));
  app.put('/api/note', { bodyLimit: 8 * 1024 * 1024 }, async (request) => {
    const { rootId, path, version, text } = validate(noteWriteSchema, request.body);
    return resources.saveNote({ rootId, path }, version, text);
  });
  app.get('/api/markdown-tasks', async (request) => {
    const { rootId, folder, exclude } = validate(markdownTaskScan, request.query);
    return markdownTasks.scan({ rootId, folder, excludeFolders: typeof exclude === 'string' ? [exclude] : exclude });
  });
  app.get('/api/vault/stats', async (request) => {
    const { rootId, folder, exclude, force } = validate(markdownTaskScan.extend({
      force: z.enum(['true', 'false']).optional(),
    }), request.query);
    return vaultStats.getStats({ rootId, folder, excludeFolders: typeof exclude === 'string' ? [exclude] : exclude, force: force === 'true' });
  });
  app.get('/api/vault/onthisday', async (request) => {
    const { rootId, folder, exclude, today, frontmatter } = validate(markdownTaskScan.extend({
      today: z.iso.date(), frontmatter: z.enum(['true', 'false']).optional(),
    }), request.query);
    return vaultStats.onThisDay({ rootId, folder, excludeFolders: typeof exclude === 'string' ? [exclude] : exclude, today,
      useFrontmatterDate: frontmatter !== 'false' });
  });
  const markdownTaskBody = { bodyLimit: 16 * 1024 };
  app.post('/api/markdown-tasks/toggle', markdownTaskBody, async (request) =>
    markdownTasks.toggle(validate(markdownTaskToggle, request.body)));
  app.post('/api/markdown-tasks/rename', markdownTaskBody, async (request) =>
    markdownTasks.rename(validate(markdownTaskRename, request.body)));
  app.post('/api/markdown-tasks/create', markdownTaskBody, async (request) =>
    markdownTasks.create(validate(markdownTaskCreate, request.body)));
  app.get('/api/pdf', async (request, reply) => {
    const bytes = await resources.pdf(validate(fileLocationSchema, request.query));
    return reply.type('application/pdf').header('Content-Disposition', 'attachment').send(bytes);
  });
  app.get('/api/image', async (request, reply) => {
    const { bytes, mime } = await resources.image(validate(fileLocationSchema, request.query));
    return reply.type(mime).header('Content-Security-Policy', "default-src 'none'; sandbox").send(bytes);
  });
  app.get('/api/home-pages/folder-entries', async (request) => readDashboardFolder(roots,
    validate(directoryWatchSchema.extend({ kind: z.enum(insightSources) }), request.query)));
  registerRssRoutes(app, roots, options.dataDirectory, store.load, options.rssNetwork);
  app.get('/api/search', async (request, reply) => {
    const { q, limit, rootId } = validate(z.strictObject({
      q: z.string().trim().max(120), limit: z.coerce.number().int().min(1).max(50).optional(), rootId: idSchema.optional(),
    }), request.query);
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once('close', abort);
    try { return await searchIndex.search({ query: q, rootId, limit, signal: controller.signal }); }
    finally { reply.raw.off('close', abort); }
  });
  app.get('/api/local-plugins', async (request) => {
    const query = validate(z.strictObject({
      rootId: idSchema,
      folder: z.union([z.literal(''), relativePathSchema]).optional(),
    }), request.query);
    return localPlugins.scan(query);
  });

  if (options.pdfAssetDirectory) {
    for (const collection of ['cmaps', 'standard_fonts', 'wasm']) {
      app.register(fastifyStatic, {
        root: join(options.pdfAssetDirectory, collection), prefix: '/pdf-assets/' + collection + '/', decorateReply: false,
      });
    }
  }

  if (options.staticDirectory) {
    app.addHook('onSend', async (_request, reply, payload) => {
      if (!reply.hasHeader('Content-Security-Policy')) reply.header('Content-Security-Policy',
        "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; "
        + "style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; img-src 'self' data: blob:; font-src 'self' data:; "
        + "script-src 'self' 'wasm-unsafe-eval'; frame-src 'self'");
      return payload;
    });
    app.register(fastifyStatic, { root: options.staticDirectory });
  }

  return Object.assign(app, { startBackgroundServices });
}
