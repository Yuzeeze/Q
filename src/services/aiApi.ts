import type {
  AiChatRequest, AiMessage, AiProviderInput, AiProviderPublic, CourseChat,
} from '../../shared/ai.ts';
import { ApiError, api } from './api.ts';

export const listAiProviders = () => api<AiProviderPublic[]>('/api/ai/providers');
export const saveAiProvider = (input: AiProviderInput) => api<AiProviderPublic[]>('/api/ai/providers', 'POST', input);
export const deleteAiProvider = (id: string) => api<AiProviderPublic[]>('/api/ai/providers', 'DELETE', id);
export const testAiProvider = (id: string) => api<{ ok: boolean; detail: string }>('/api/ai/providers/test', 'POST', id);

export const loadCourseChat = (courseId: string) =>
  api<CourseChat>('/api/ai/chats?' + new URLSearchParams({ courseId }));

export const clearCourseChat = (courseId: string) =>
  api<CourseChat>('/api/ai/chats', 'DELETE', courseId);

export async function streamCourseChat(
  request: AiChatRequest,
  handlers: {
    onDelta: (text: string) => void;
    onDone: (payload: { userMessage: AiMessage; assistantMessage: AiMessage }) => void;
  },
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch('/api/ai/chat', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal,
  });
  if (!response.ok || !response.body) {
    const data = await response.json().catch(() => null);
    throw new ApiError(data?.message ?? 'AI 请求失败。', response.status, data?.code ?? 'ai_failed');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let currentEvent = 'message';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/u);
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        let dataLine = '';
        currentEvent = 'message';
        for (const line of block.split(/\r?\n/u)) {
          if (line.startsWith('event:')) currentEvent = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
        }
        if (!dataLine) continue;
        const parsed = JSON.parse(dataLine);
        if (currentEvent === 'delta' && typeof parsed.text === 'string') {
          handlers.onDelta(parsed.text);
        } else if (currentEvent === 'done') {
          handlers.onDone(parsed);
        } else if (currentEvent === 'error') {
          throw new ApiError(parsed.message ?? '流式响应中断。', 502, 'ai_stream_error');
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
