import { useCallback, useRef, useState, type RefObject } from 'react';
import type { Chat, Provider, ReasoningEffort } from '../../../shared/ai.ts';
import { buildTitlePrompt, deriveCardTitle, type StudioState } from '../../../shared/studio.ts';
import { message } from '../../services/api.ts';
import { recordAiTiming } from '../ai/streamTiming.ts';
import { readChatStream } from '../ai/readChatStream.ts';

async function streamStudioChat(chat: Chat, signal: AbortSignal, onTextSoFar: (full: string) => void): Promise<string> {
  const started = performance.now();
  const response = await fetch('/api/ai/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(chat),
    signal,
  });
  recordAiTiming('responseHeaders', performance.now() - started);
  if (!response.ok || !response.body) {
    const errBody = await response.json().catch(() => ({ message: 'AI 请求失败。' }));
    throw new Error(errBody.message || 'AI 请求失败。');
  }
  return readChatStream(response.body, onTextSoFar);
}

export function useCardStreams({ provider, model, reasoningEffort, aiReady, activeCourseKeyRef, updateStudio, setAiMenuOpen }: {
  provider: Provider;
  model: string;
  reasoningEffort?: ReasoningEffort;
  aiReady: boolean;
  activeCourseKeyRef: RefObject<string>;
  updateStudio: (update: (state: StudioState) => StudioState, immediate?: boolean) => void;
  setAiMenuOpen: (open: boolean) => void;
}) {
  const [streamingByCard, setStreamingByCard] = useState<Record<string, string>>({});
  const [errorByCard, setErrorByCard] = useState<Record<string, string>>({});
  const [imageByCard, setImageByCard] = useState<Record<string, string>>({});
  const activeRuns = useRef(new Map<string, AbortController>());
  const titleRuns = useRef(new Set<AbortController>());

  const abortAllStreams = useCallback(() => {
    activeRuns.current.forEach((ctrl) => ctrl.abort());
    activeRuns.current.clear();
    titleRuns.current.forEach((ctrl) => ctrl.abort());
    titleRuns.current.clear();
  }, []);

  const resetStreams = useCallback(() => {
    abortAllStreams();
    setStreamingByCard({});
    setErrorByCard({});
  }, [abortAllStreams]);

  // Model-written title for the first answer; a failed request keeps the locally derived title.
  const requestModelTitle = useCallback(
    async (cardId: string, question: string, answer: string, runCourseKey: string) => {
      const ctrl = new AbortController();
      titleRuns.current.add(ctrl);
      try {
        const raw = await streamStudioChat(
          { provider, model, input: [{ role: 'user', content: buildTitlePrompt(question, answer) }] },
          ctrl.signal,
          () => {},
        );
        if (ctrl.signal.aborted || activeCourseKeyRef.current !== runCourseKey) return;
        const title = deriveCardTitle(raw);
        if (!title) return;
        updateStudio(
          (prev) => (prev.courseId !== runCourseKey ? prev : {
            ...prev,
            cards: prev.cards.map((c) => (c.id === cardId && !c.userTitled ? { ...c, title, updatedAt: Date.now() } : c)),
          }),
          true,
        );
      } catch {
        // Keep the locally derived title already applied together with the answer.
      } finally {
        titleRuns.current.delete(ctrl);
      }
    },
    [provider, model, updateStudio, activeCourseKeyRef],
  );

  const runCardStream = useCallback(
    async (cardId: string, messagesToSend: Chat['input'], image?: string) => {
      if (!aiReady) {
        setErrorByCard((prev) => ({ ...prev, [cardId]: '请先在顶栏点击模型按钮连接 ChatGPT 套餐或 API 密钥。' }));
        setAiMenuOpen(true);
        return;
      }
      const runCourseKey = activeCourseKeyRef.current;
      activeRuns.current.get(cardId)?.abort();
      const ctrl = new AbortController();
      activeRuns.current.set(cardId, ctrl);
      setStreamingByCard((prev) => ({ ...prev, [cardId]: '' }));
      setErrorByCard((prev) => {
        const next = { ...prev };
        delete next[cardId];
        return next;
      });
      try {
        const reply = await streamStudioChat(
          {
            provider,
            model,
            ...(reasoningEffort ? { reasoningEffort } : {}),
            input: messagesToSend.slice(-31),
            ...(image ? { images: [image] } : {}),
          },
          ctrl.signal,
          (partial) => {
            if (activeCourseKeyRef.current !== runCourseKey) return;
            setStreamingByCard((prev) => ({ ...prev, [cardId]: partial }));
          },
        );
        if (activeCourseKeyRef.current !== runCourseKey || ctrl.signal.aborted) return;
        updateStudio(
          (prev) => (prev.courseId !== runCourseKey ? prev : {
            ...prev,
            cards: prev.cards.map((c) => {
              if (c.id !== cardId) return c;
              const firstReply = !c.messages.some((m) => m.role === 'assistant');
              const autoTitle = firstReply && !c.userTitled ? deriveCardTitle(reply) : '';
              return {
                ...c,
                provider,
                model,
                ...(autoTitle ? { title: autoTitle } : {}),
                messages: [...c.messages, { role: 'assistant', content: reply }],
                updatedAt: Date.now(),
              };
            }),
          }),
          true,
        );
        if (!messagesToSend.some((m) => m.role === 'assistant')) {
          const question = [...messagesToSend].reverse().find((m) => m.role === 'user')?.content ?? '';
          void requestModelTitle(cardId, question, reply, runCourseKey);
        }
        if (image) {
          setImageByCard((prev) => {
            const next = { ...prev };
            delete next[cardId];
            return next;
          });
        }
      } catch (err) {
        if (!ctrl.signal.aborted && activeCourseKeyRef.current === runCourseKey) {
          setErrorByCard((prev) => ({ ...prev, [cardId]: message(err) }));
        }
      } finally {
        if (activeRuns.current.get(cardId) === ctrl) activeRuns.current.delete(cardId);
        if (activeCourseKeyRef.current === runCourseKey) {
          setStreamingByCard((prev) => {
            const next = { ...prev };
            delete next[cardId];
            return next;
          });
        }
      }
    },
    [aiReady, provider, model, reasoningEffort, updateStudio, setAiMenuOpen, activeCourseKeyRef, requestModelTitle],
  );

  return {
    streamingByCard, errorByCard, imageByCard, setImageByCard, runCardStream, abortAllStreams, resetStreams,
    stopCardStream: (id: string) => activeRuns.current.get(id)?.abort(),
  };
}
