import Fastify from 'fastify';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { aiChatRequestSchema, aiProviderInputSchema } from '../shared/ai.ts';
import { MAX_CONFIG_BYTES, pdfPositionSchema } from '../shared/workspace.ts';
import type { Workspace } from '../shared/workspace.ts';
import { AppError } from './filesystem.ts';
import { createStore } from './store.ts';
import { fileLocationSchema, idSchema } from '../shared/actions.ts';
import {
  librarySchema, localPickerSchema, noteAssetReadSchema, noteAssetUploadSchema,
  noteCreateSchema, noteWriteSchema, rootSchema, rootUpdateSchema,
} from '../shared/files.ts';
import { createRootStore } from './roots.ts';
import { createResources } from './resources.ts';
import { createAiStore } from './ai.ts';
import { runnerCsp, runnerHtml } from './pluginRunner.ts';
import { createLocalPicker } from './localPicker.ts';
import type { ChooseLocalPath } from './localPicker.ts';

const saveEnvelope = z.strictObject({ revision: z.uuid(), workspace: z.unknown() });

function validate<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new AppError(400, 'invalid_input', (issue.path.join('.') || '输入') + ' · ' + issue.message);
  }
  return result.data;
}

type AppOptions = {
  dataDirectory: string;
  staticDirectory?: string;
  pdfAssetDirectory?: string;
  devOrigin?: string;
  hostForTests?: string;
  chooseLocalPath?: ChooseLocalPath;
};

export function createApp(options: AppOptions): FastifyInstance {
  const app = Fastify({ bodyLimit: MAX_CONFIG_BYTES });
  const store = createStore(options.dataDirectory);
  const roots = createRootStore(options.dataDirectory);
  const resources = createResources(roots, options.dataDirectory);
  const ai = createAiStore(options.dataDirectory);
  const pickLocal = createLocalPicker(roots, resources, options.chooseLocalPath);

  app.addHook('onRequest', async (request, reply) => {
    const address = app.server.address();
    const host = options.hostForTests ?? (address && typeof address === 'object' ? '127.0.0.1:' + address.port : '');
    if (!host || request.headers.host !== host) throw new AppError(403, 'untrusted_host', '只接受本机回环地址。');
    const origin = request.headers.origin;
    const trustedOrigin = options.devOrigin ?? 'http://' + host;
    if ((origin && origin !== trustedOrigin) || request.headers['sec-fetch-site'] === 'cross-site') {
      throw new AppError(403, 'untrusted_origin', '请求来源不受信任。');
    }

    const apiRequest = request.url.startsWith('/api/');
    if (apiRequest) reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');

    if (apiRequest && !['GET', 'HEAD'].includes(request.method)) {
      if (origin !== trustedOrigin) throw new AppError(403, 'untrusted_origin', '写入需要本应用的同源请求。');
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

  app.get('/api/workspace', async () => store.load());
  app.put('/api/workspace', async (request) => {
    const result = saveEnvelope.safeParse(request.body);
    if (!result.success) throw new AppError(400, 'invalid_request', '保存请求缺少有效版本或配置。');
    return store.save(result.data.workspace as Workspace, result.data.revision);
  });
  app.patch('/api/workspace/pdf-position', async (request) => store.patchPdfPosition(validate(pdfPositionSchema, request.body)));

  app.get('/api/roots', async () => roots.list());
  app.post('/api/roots', async (request) => roots.grant(validate(rootSchema, request.body)));
  app.patch('/api/roots', async (request) => roots.update(validate(rootUpdateSchema, request.body)));
  app.delete('/api/roots', async (request) => roots.revoke(validate(idSchema, request.body)));

  app.post('/api/local-picker', async (request, reply) => {
    const selection = validate(localPickerSchema, request.body);
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once('close', abort);
    try {
      return { selection: await pickLocal(selection, controller.signal) };
    } finally {
      reply.raw.off('close', abort);
    }
  });

  app.get('/api/files', async (request) => resources.list(validate(librarySchema, request.query)));
  app.get('/api/note', async (request) => resources.note(validate(fileLocationSchema, request.query)));
  app.post('/api/note', { bodyLimit: 8 * 1024 * 1024 }, async (request) => {
    const { rootId, path, text } = validate(noteCreateSchema, request.body);
    return resources.createNote({ rootId, path }, text);
  });
  app.put('/api/note', { bodyLimit: 8 * 1024 * 1024 }, async (request) => {
    const { rootId, path, version, text } = validate(noteWriteSchema, request.body);
    return resources.saveNote({ rootId, path }, version, text);
  });
  app.get('/api/note-asset', async (request, reply) => {
    const { rootId, notePath, ref } = validate(noteAssetReadSchema, request.query);
    const { bytes, mimeType } = await resources.readNoteAsset(rootId, notePath, ref);
    return reply
      .header('Content-Security-Policy', "default-src 'none'")
      .type(mimeType)
      .send(bytes);
  });
  app.post('/api/note-asset', { bodyLimit: 18 * 1024 * 1024 }, async (request) => {
    const { rootId, notePath, mimeType, dataBase64 } = validate(noteAssetUploadSchema, request.body);
    return resources.saveNoteAsset(rootId, notePath, mimeType, dataBase64);
  });

  app.get('/api/pdf', async (request, reply) => {
    const range = typeof request.headers.range === 'string' ? request.headers.range : undefined;
    const media = await resources.openMedia(validate(fileLocationSchema, request.query), 'pdf', range);
    reply.code(media.status);
    for (const [key, value] of Object.entries(media.headers)) reply.header(key, value);
    return reply.send(media.stream);
  });
  app.get('/api/video', async (request, reply) => {
    const range = typeof request.headers.range === 'string' ? request.headers.range : undefined;
    const media = await resources.openMedia(validate(fileLocationSchema, request.query), 'video', range);
    reply.code(media.status);
    for (const [key, value] of Object.entries(media.headers)) reply.header(key, value);
    return reply.send(media.stream);
  });

  app.get('/api/ai/providers', async () => ai.listProviders());
  app.post('/api/ai/providers', async (request) => ai.upsertProvider(validate(aiProviderInputSchema, request.body)));
  app.delete('/api/ai/providers', async (request) => ai.removeProvider(validate(idSchema, request.body)));
  app.post('/api/ai/providers/test', async (request) => ai.testProvider(validate(idSchema, request.body)));
  app.get('/api/ai/chats', async (request) => {
    const { courseId } = validate(z.strictObject({ courseId: idSchema }), request.query);
    return ai.getChat(courseId);
  });
  app.delete('/api/ai/chats', async (request) => ai.clearChat(validate(idSchema, request.body)));
  app.post('/api/ai/chat', { bodyLimit: 4 * 1024 * 1024 }, async (request, reply) => {
    const payload = validate(aiChatRequestSchema, request.body);
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once('close', abort);
    try {
      await ai.streamChat(payload, reply, controller.signal);
    } finally {
      reply.raw.off('close', abort);
    }
  });

  if (options.pdfAssetDirectory) {
    for (const collection of ['cmaps', 'standard_fonts']) {
      app.register(fastifyStatic, {
        root: join(options.pdfAssetDirectory, collection), prefix: '/pdf-assets/' + collection + '/', decorateReply: false,
      });
    }
  }

  if (options.staticDirectory) {
    app.addHook('onSend', async (_request, reply, payload) => {
      if (!reply.hasHeader('Content-Security-Policy')) reply.header('Content-Security-Policy',
        "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; "
        + "style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; img-src 'self' data: blob:; "
        + "media-src 'self' blob:; script-src 'self' 'wasm-unsafe-eval'; frame-src 'self' https:");
      return payload;
    });
    app.register(fastifyStatic, { root: options.staticDirectory });
  }

  return app;
}
