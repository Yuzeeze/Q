import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  aiBaseUrlSchema, aiChatRequestSchema, aiMessageSchema, aiProviderInputSchema,
  assembleStudyPrompt, courseChatSchema,
} from '../shared/ai.ts';
import type { AiChatRequest, AiMessage, AiProviderInput, AiProviderPublic, CourseChat } from '../shared/ai.ts';
import { idSchema, titleSchema } from '../shared/actions.ts';
import { AppError, atomicWrite, hasCode, withWriteLock } from './filesystem.ts';
import { stringifyJson } from './store.ts';

const storedProviderSchema = z.strictObject({
  id: idSchema,
  name: titleSchema,
  baseUrl: aiBaseUrlSchema,
  model: z.string().trim().min(1).max(160),
  apiKey: z.string().max(400).default(''),
});
type StoredProvider = z.infer<typeof storedProviderSchema>;

const providerStoreSchema = z.strictObject({
  schemaVersion: z.literal(1),
  providers: z.array(storedProviderSchema).max(20),
}).refine(({ providers }) => new Set(providers.map((item) => item.id)).size === providers.length);

function maskKey(key: string): string {
  if (!key) return '';
  if (key.length <= 8) return '••••';
  return key.slice(0, 3) + '…' + key.slice(-4);
}

function toPublic(provider: StoredProvider): AiProviderPublic {
  const effectiveKey = provider.apiKey || process.env.MLW_AI_API_KEY || '';
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    model: provider.model,
    hasKey: Boolean(effectiveKey),
    keyHint: provider.apiKey ? maskKey(provider.apiKey) : (process.env.MLW_AI_API_KEY ? '环境变量' : ''),
  };
}

function isLoopbackUrl(urlText: string): boolean {
  try {
    const parsed = new URL(urlText);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

export function createAiStore(dataDirectory: string) {
  const providerFile = join(dataDirectory, 'ai-providers.json');
  const providerLock = join(dataDirectory, 'ai-providers.lock');
  const chatsDir = join(dataDirectory, 'ai-chats');

  async function readProviders(): Promise<StoredProvider[]> {
    const raw = await readFile(providerFile, 'utf8').catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) return null;
      throw error;
    });
    if (raw === null) return [];
    try {
      return providerStoreSchema.parse(JSON.parse(raw)).providers;
    } catch {
      throw new AppError(500, 'corrupt_ai_providers', 'ai-providers.json 无法解析。');
    }
  }

  async function writeProviders(providers: StoredProvider[]) {
    await mkdir(dataDirectory, { recursive: true });
    await atomicWrite(providerFile, stringifyJson(providerStoreSchema.parse({ schemaVersion: 1, providers })), 0o600);
  }

  async function listProviders(): Promise<AiProviderPublic[]> {
    return (await readProviders()).map(toPublic);
  }

  async function upsertProvider(rawInput: AiProviderInput): Promise<AiProviderPublic[]> {
    const input = aiProviderInputSchema.parse(rawInput);
    return withWriteLock(providerLock, async () => {
      const existing = await readProviders();
      const previous = existing.find((item) => item.id === input.id);
      if (!previous && existing.length >= 20) throw new AppError(400, 'too_many_providers', 'AI 服务商数量已达上限。');
      const nextProvider: StoredProvider = {
        id: input.id,
        name: input.name,
        baseUrl: input.baseUrl.replace(/\/+$/u, ''),
        model: input.model,
        apiKey: input.apiKey !== undefined && input.apiKey !== '' ? input.apiKey : (previous?.apiKey ?? ''),
      };
      const next = previous
        ? existing.map((item) => item.id === input.id ? nextProvider : item)
        : [...existing, nextProvider];
      await writeProviders(next);
      return next.map(toPublic);
    });
  }

  async function removeProvider(id: string): Promise<AiProviderPublic[]> {
    const validId = idSchema.parse(id);
    return withWriteLock(providerLock, async () => {
      const existing = await readProviders();
      const next = existing.filter((item) => item.id !== validId);
      if (next.length !== existing.length) await writeProviders(next);
      return next.map(toPublic);
    });
  }

  function chatPath(courseId: string) {
    return join(chatsDir, idSchema.parse(courseId) + '.json');
  }

  function chatLock(courseId: string) {
    return join(chatsDir, idSchema.parse(courseId) + '.lock');
  }

  async function getChat(courseId: string): Promise<CourseChat> {
    const validId = idSchema.parse(courseId);
    const raw = await readFile(chatPath(validId), 'utf8').catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) return null;
      throw error;
    });
    if (raw === null) return { courseId: validId, messages: [] };
    try {
      return courseChatSchema.parse(JSON.parse(raw));
    } catch {
      return { courseId: validId, messages: [] };
    }
  }

  async function appendMessages(courseId: string, additions: AiMessage[]): Promise<CourseChat> {
    const validId = idSchema.parse(courseId);
    return withWriteLock(chatLock(validId), async () => {
      const current = await getChat(validId);
      const valid = additions.map((item) => aiMessageSchema.parse(item));
      const merged: CourseChat = { courseId: validId, messages: [...current.messages, ...valid].slice(-200) };
      await mkdir(chatsDir, { recursive: true });
      await atomicWrite(chatPath(validId), stringifyJson(merged), 0o600);
      return merged;
    });
  }

  async function clearChat(courseId: string): Promise<CourseChat> {
    const validId = idSchema.parse(courseId);
    return withWriteLock(chatLock(validId), async () => {
      await rm(chatPath(validId), { force: true });
      return { courseId: validId, messages: [] };
    });
  }

  async function testProvider(id: string): Promise<{ ok: boolean; detail: string }> {
    const validId = idSchema.parse(id);
    const provider = (await readProviders()).find((item) => item.id === validId);
    if (!provider) throw new AppError(404, 'provider_not_found', '未找到对应的 AI 服务商配置。');
    const apiKey = provider.apiKey || process.env.MLW_AI_API_KEY || '';
    if (!apiKey && !isLoopbackUrl(provider.baseUrl)) {
      throw new AppError(400, 'missing_api_key', '请先填写 API Key（或设置环境变量 MLW_AI_API_KEY）。');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
      const endpoint = provider.baseUrl.replace(/\/+$/u, '') + '/chat/completions';
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: provider.model,
          messages: [{ role: 'user', content: 'Reply with OK.' }],
          max_tokens: 16,
          stream: false,
        }),
      });
      if (!response.ok) {
        const snippet = (await response.text().catch(() => '')).slice(0, 200);
        return { ok: false, detail: 'HTTP ' + response.status + (snippet ? ' · ' + snippet : '') };
      }
      return { ok: true, detail: '连接正常 · 模型 ' + provider.model };
    } catch (error: unknown) {
      return { ok: false, detail: error instanceof Error ? error.message : '连接失败' };
    } finally {
      clearTimeout(timer);
    }
  }

  async function streamChat(rawRequest: AiChatRequest, reply: FastifyReply, signal: AbortSignal) {
    const request = aiChatRequestSchema.parse(rawRequest);
    const provider = (await readProviders()).find((item) => item.id === request.providerId);
    if (!provider) throw new AppError(404, 'provider_not_found', '未找到所选的 AI 服务商。');
    const apiKey = provider.apiKey || process.env.MLW_AI_API_KEY || '';
    if (!apiKey && !isLoopbackUrl(provider.baseUrl)) {
      throw new AppError(400, 'missing_api_key', '请先在「设置 → AI 助教」中配置 API Key。');
    }

    const history = (await getChat(request.courseId)).messages.slice(-10);
    const systemParts = [
      '你是一位严谨、清晰、面向大学课程与计算机自学的个人学习助教。当前课程：' + request.courseName + '。',
      request.courseRole.trim()
        ? '课程专属教学风格：' + request.courseRole.trim()
        : '回答请结构清晰、直击关键逻辑，数学公式请使用标准 LaTeX（行内 $...$，块级 $$...$$），代码使用标注语言的代码块。',
      '只依据用户显式提供的上下文作答，不要编造未给出的教材页码或公式；若上下文不足请明确指出。',
    ];
    const promptBody = assembleStudyPrompt({
      courseName: request.courseName,
      skill: request.skillInstruction ? { label: request.skillLabel || '学习要求', instruction: request.skillInstruction } : undefined,
      scope: request.scope,
      anchor: request.anchor,
      contextText: request.contextText,
      userQuestion: request.userMessage,
    });

    const upstreamMessages = [
      { role: 'system', content: systemParts.join('\n') },
      ...history.map((item) => ({ role: item.role, content: item.content })),
      { role: 'user', content: promptBody },
    ];

    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
    if (apiKey) headers.Authorization = 'Bearer ' + apiKey;

    const endpoint = provider.baseUrl.replace(/\/+$/u, '') + '/chat/completions';
    const upstream = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({ model: provider.model, messages: upstreamMessages, stream: true }),
    }).catch((error: unknown) => {
      throw new AppError(502, 'ai_upstream_failed', '无法连接 AI 服务：' + (error instanceof Error ? error.message : '网络错误'));
    });

    if (!upstream.ok || !upstream.body) {
      const detail = (await upstream.text().catch(() => '')).slice(0, 300);
      throw new AppError(502, 'ai_upstream_error', 'AI 服务返回错误（HTTP ' + upstream.status + '）' + (detail ? '：' + detail : ''));
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
    });

    const sendEvent = (event: string, data: unknown) => {
      if (!reply.raw.writableEnded) {
        reply.raw.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
      }
    };

    const userEntry: AiMessage = {
      id: randomUUID(),
      role: 'user',
      content: request.userMessage,
      createdAt: new Date().toISOString(),
      anchor: request.anchor,
      scope: request.scope,
      skillLabel: request.skillLabel,
      model: provider.model,
    };

    let assistantText = '';
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      const contentType = upstream.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        const text = await upstream.text();
        const parsed = JSON.parse(text) as { choices?: { message?: { content?: string } }[] };
        assistantText = parsed.choices?.[0]?.message?.content ?? '';
        if (assistantText) sendEvent('delta', { text: assistantText });
      } else {
        reader = upstream.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/u);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
              const json = JSON.parse(payload) as {
                choices?: { delta?: { content?: string; reasoning_content?: string }; message?: { content?: string } }[];
              };
              const delta = json.choices?.[0]?.delta?.content ?? json.choices?.[0]?.message?.content ?? '';
              if (delta) {
                assistantText += delta;
                sendEvent('delta', { text: delta });
              }
            } catch {
              // Ignore malformed intermediate SSE frames
            }
          }
        }
      }

      const assistantEntry: AiMessage = {
        id: randomUUID(),
        role: 'assistant',
        content: assistantText || '（模型未返回内容）',
        createdAt: new Date().toISOString(),
        anchor: request.anchor,
        scope: request.scope,
        skillLabel: request.skillLabel,
        model: provider.model,
      };
      await appendMessages(request.courseId, [userEntry, assistantEntry]);
      sendEvent('done', { userMessage: userEntry, assistantMessage: assistantEntry });
    } catch (error: unknown) {
      if (assistantText.trim()) {
        const partial: AiMessage = {
          id: randomUUID(),
          role: 'assistant',
          content: assistantText + '\n\n（生成已中断）',
          createdAt: new Date().toISOString(),
          anchor: request.anchor,
          scope: request.scope,
          skillLabel: request.skillLabel,
          model: provider.model,
        };
        await appendMessages(request.courseId, [userEntry, partial]).catch(() => {});
      }
      sendEvent('error', { message: error instanceof Error ? error.message : '流式生成中断。' });
    } finally {
      reader?.releaseLock();
      if (!reply.raw.writableEnded) reply.raw.end();
    }
  }

  return { listProviders, upsertProvider, removeProvider, getChat, clearChat, testProvider, streamChat };
}
