import { ReasoningControl, useReasoning } from './ReasoningControl.tsx';
import { ConversationHistory, useHistoryControls } from './ConversationHistory.tsx';
import { recordAiTiming } from '../ai/streamTiming.ts';
import { readChatStream } from './readChatStream.ts';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  BookOpen,
  Copy,
  ExternalLink,
  ImagePlus,
  MapPin,
  Sparkles,
  Square,
  SquarePen,
  X,
} from 'lucide-react';
import { prepareImage } from './images.ts';
import {
  providers,
  type Account,
  type AiAnchor,
  type AiModel,
  type AiSavedThread,
  type AiThreadAnchors,
  type AiThreadSummary,
  type Chat,
  type Provider,
} from '../../../shared/ai.ts';
import type { FileLocation } from '../../../shared/actions.ts';
import { platform } from '../../platform/adapter.ts';
import { api, message, testAiConnection } from '../../services/api.ts';
import {
  addCustomModels,
  loadCustomModels,
  mergeModels,
  pickDefaultModel,
  removeCustomModel,
} from './modelPreferences.ts';
import './assistant.css';

const StreamPreview = lazy(() => import('../notes/MarkdownPreview.tsx').then(m => ({default:m.StreamingPreview})));
const Preview = lazy(() => import('../notes/MarkdownPreview.tsx'));
const names: Record<Provider, string> = { chatgpt: 'ChatGPT', deepseek: 'DeepSeek', gemini: 'Gemini' };
const sites: Record<Provider, string> = {
  chatgpt: 'https://chatgpt.com/',
  deepseek: 'https://chat.deepseek.com/',
  gemini: 'https://gemini.google.com/',
};

export interface IncomingAiPayload {
  id: number;
  text?: string;
  image?: string;
  anchor?: AiAnchor;
}

export interface AssistantJumpTarget {
  id: number;
  provider?: Provider;
  threadId?: string;
  turnIndex?: number;
}

export type AssistantProps = {
  close: () => void;
  quote?: () => Promise<string | { text: string; anchor?: AiAnchor }>;
  insert?: (text: string) => void;
  pageImage?: () => HTMLCanvasElement | null;
  onStartCrop?: () => void;
  cropping?: boolean;
  incoming?: IncomingAiPayload;
  courseContext?: { id: string; name: string };
  sourceLocation?: FileLocation;
  onJumpAnchor?: (anchor: AiAnchor) => void;
  jumpTarget?: AssistantJumpTarget;
  onAnchorsChanged?: (anchors: AiAnchor[]) => void;
};

type Props = AssistantProps;

const post = <T,>(path: string, body: object, signal?: AbortSignal) => api<T>('/api/ai/' + path, 'POST', body, signal);

function formatAnchorLabel(anchor: AiAnchor): string {
  if (anchor.kind === 'pdf') {
    const pagePart = anchor.page ? `第 ${anchor.page} 页` : 'PDF';
    const boxPart = anchor.rect ? '（框选）' : '';
    return `${anchor.title} · ${pagePart}${boxPart}`;
  }
  return anchor.heading ? `${anchor.title} · ${anchor.heading}` : anchor.title;
}

function sameAnchor(a: AiAnchor, b: AiAnchor): boolean {
  return (
    a.kind === b.kind
    && a.rootId === b.rootId
    && a.path === b.path
    && a.page === b.page
    && a.heading === b.heading
    && a.excerpt === b.excerpt
    && a.rect?.x === b.rect?.x
    && a.rect?.y === b.rect?.y
    && a.rect?.w === b.rect?.w
    && a.rect?.h === b.rect?.h
  );
}

async function generate(chat: Chat, signal: AbortSignal, update: (s: string) => void) {
  const started = performance.now();
  const response = await fetch('/api/ai/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(chat),
    signal,
  });
  recordAiTiming('responseHeaders', performance.now() - started);
  if (!response.ok || !response.body) throw Error((await response.json()).message);
  return readChatStream(response.body, update);
}

export default function Assistant(props: Props) {
  const [provider, select] = useState<Provider>('chatgpt');

  useEffect(() => {
    if (props.jumpTarget?.provider && providers.includes(props.jumpTarget.provider)) {
      select(props.jumpTarget.provider);
    }
  }, [props.jumpTarget]);

  return (
    <aside className="q-assistant" aria-label="AI 助手">
      <header>
        <Sparkles size={18} />
        <strong>AI 助手</strong>
        {props.courseContext && (
          <span className="q-course-pill" title={`当前课程：${props.courseContext.name}`}>
            {props.courseContext.name}
          </span>
        )}
        <button className="quiet-button" onClick={props.close} aria-label="收起 AI 助手">
          <X size={17} />
        </button>
      </header>
      <div className="q-providers">
        {providers.map((p) => (
          <button key={p} aria-pressed={provider === p} onClick={() => select(p)}>
            {names[p]}
          </button>
        ))}
      </div>
      {providers.map((p) => (
        <Conversation key={p} {...props} provider={p} visible={p === provider} />
      ))}
    </aside>
  );
}

function Conversation({
  provider,
  visible,
  quote,
  insert,
  pageImage,
  onStartCrop,
  cropping,
  incoming,
  courseContext,
  sourceLocation,
  onJumpAnchor,
  jumpTarget,
  onAnchorsChanged,
}: Props & { provider: Provider; visible: boolean }) {
  const picker = useRef<HTMLInputElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const controller = useRef<AbortController>(undefined);
  const scroll = useRef<HTMLDivElement>(null);
  const lastIncomingId = useRef<number>(0);
  const lastJumpId = useRef<number>(0);

  const [images, setImages] = useState<string[]>([]);
  const [lastPicture, setLastPicture] = useState<{ index: number; files: string[] }>();
  const [preparing, setPreparing] = useState(false);
  const [drag, setDrag] = useState(false);
  const [zoom, setZoom] = useState('');
  const [account, setAccount] = useState<Account>();
  const [models, setModels] = useState<AiModel[]>([]);
  const [model, setModel] = useState('');
  const [error, setError] = useState('');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [login, setLogin] = useState('');
  const [version, reload] = useState(0);
  const [testing, setTesting] = useState(false);
  const [testMessage, setTestMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [customModels, setCustomModels] = useState<string[]>(() => loadCustomModels(provider));
  const [customModelDraft, setCustomModelDraft] = useState('');
  const allModels = useMemo(() => mergeModels(models, customModels), [models, customModels]);

  const [input, setInput] = useState<Chat['input']>([]);
  const [anchors, setAnchors] = useState<AiThreadAnchors>({});
  const [pendingAnchors, setPendingAnchors] = useState<AiAnchor[]>([]);
  const [threadId, setThreadId] = useState<string>();
  const [threadTitle, setThreadTitle] = useState('');
  const [threadAccountId, setThreadAccountId] = useState<string | undefined>();
  const [threadLegacy, setThreadLegacy] = useState(false);
  const [savedTurnCount, setSavedTurnCount] = useState(0);
  const [highlightedTurn, setHighlightedTurn] = useState<number>();

  const [draft, setDraft] = useState('');
  const [answer, setAnswer] = useState('');
  const [sent, setSent] = useState('');
  const [notice, setNotice] = useState('');

  const [historyOpen, setHistoryOpen] = useState(false);
  const historyControls = useHistoryControls(Boolean(courseContext));
  const { historyScope, historyQuery, renameDraft, setRenamingId } = historyControls;
  const [summaries, setSummaries] = useState<AiThreadSummary[]>([]);
  const [archiving, setArchiving] = useState(false);

  const reasoning = useReasoning(provider, model, allModels);
  const gpt = provider === 'chatgpt';
  const connected = account?.status === 'connected';
  const ready = connected && (!gpt || account.sharing);
  const pending = account?.status === 'connecting';
  const hasUnsaved = input.length > 0 && (savedTurnCount !== input.length || !threadId);
  const accountMismatch = Boolean(
    input.length > 0
    && account?.accountId
    && ((threadAccountId && threadAccountId !== account.accountId) || threadLegacy),
  );

  useEffect(() => () => controller.current?.abort(), []);

  useEffect(() => {
    setCustomModels(loadCustomModels(provider));
    setCustomModelDraft('');
    setTestMessage(null);
  }, [provider]);

  // Notify parent of all local anchors present in this live thread (for bidirectional discovery)
  useEffect(() => {
    if (!visible || !onAnchorsChanged) return;
    const flat: AiAnchor[] = [];
    for (const list of Object.values(anchors)) {
      for (const a of list) flat.push(a);
    }
    onAnchorsChanged(flat);
  }, [anchors, visible, onAnchorsChanged]);

  // Accept incoming selection quote or PDF cropped screenshot into draft (never auto-send!)
  useEffect(() => {
    if (!visible || !incoming || incoming.id === lastIncomingId.current) return;
    lastIncomingId.current = incoming.id;
    setHistoryOpen(false);
    setError('');
    if (incoming.text) {
      setDraft((prev) => {
        const next = prev ? `${prev}\n${incoming.text}\n` : `${incoming.text}\n`;
        return next.slice(0, 32000);
      });
    }
    if (incoming.image) {
      setImages((prev) => {
        if (prev.length >= 4) {
          setError('每次最多发送 4 张图片，请先移除已有图片。');
          return prev;
        }
        return [...prev, incoming.image!];
      });
    }
    if (incoming.anchor) {
      const nextAnchor = incoming.anchor;
      setPendingAnchors((prev) => {
        if (prev.some((existing) => sameAnchor(existing, nextAnchor))) return prev;
        return [...prev.slice(-5), nextAnchor];
      });
    }
    setNotice(incoming.image ? '已载入区域截图草稿，确认后点击发送。' : '已引用选中内容到草稿，确认后点击发送。');
    window.setTimeout(() => composer.current?.focus(), 0);
  }, [incoming, visible]);

  useEffect(() => {
    if (!visible) {
      setKey('');
      return;
    }
    const stop = new AbortController();
    let timer: number | undefined;
    async function check() {
      setLoading(true);
      try {
        const state = await post<Account>('status', { provider }, stop.signal);
        if (stop.signal.aborted) return;
        setAccount(state);
        if (state.status === 'connecting') {
          timer = window.setTimeout(check, 1600);
          return;
        }
        setLogin('');
        if (state.loginError) setError('授权未完成，请重试。(' + state.loginError + ')');
        if (state.status === 'connected' && (!gpt || state.sharing)) {
          const list = await post<AiModel[]>('models', { provider }, stop.signal);
          if (stop.signal.aborted) return;
          const merged = mergeModels(list, loadCustomModels(provider));
          setModels(list);
          setModel((old) =>
            merged.some((m) => m.slug === old)
              ? old
              : pickDefaultModel(merged),
          );
          if (!merged.length) setError('账号没有返回可用模型。');
        } else {
          setModels([]);
          setModel('');
        }
      } catch (e) {
        if (!stop.signal.aborted) setError(message(e));
      } finally {
        if (!stop.signal.aborted) setLoading(false);
      }
    }
    setError('');
    setTestMessage(null);
    void check();
    return () => {
      stop.abort();
      window.clearTimeout(timer);
    };
  }, [provider, visible, version, gpt]);

  useEffect(() => {
    if (scroll.current && highlightedTurn === undefined) {
      scroll.current.scrollTop = scroll.current.scrollHeight;
    }
  }, [answer, input, sent, highlightedTurn]);

  const historyFilterRef = useRef({ scope: historyScope, query: historyQuery });
  historyFilterRef.current = { scope: historyScope, query: historyQuery };
  const summarySeqRef = useRef(0);

  const loadSummaries = useCallback(async (scope?: 'course' | 'all' | 'source', query?: string) => {
    const activeScope = scope ?? historyFilterRef.current.scope;
    const activeQuery = query ?? historyFilterRef.current.query;
    const seq = ++summarySeqRef.current;
    setArchiving(true);
    setError('');
    try {
      const payload: Record<string, unknown> = { action: 'summaries', provider };
      if (activeScope === 'course' && courseContext?.id) payload.courseId = courseContext.id;
      if (activeScope === 'source' && sourceLocation) payload.source = { rootId: sourceLocation.rootId, path: sourceLocation.path };
      if (activeQuery.trim()) payload.query = activeQuery.trim();
      const list = await post<AiThreadSummary[]>('history', payload);
      if (seq === summarySeqRef.current) setSummaries(list);
    } catch (e) {
      if (seq === summarySeqRef.current) setError(message(e));
    } finally {
      if (seq === summarySeqRef.current) setArchiving(false);
    }
  }, [provider, courseContext, sourceLocation]);

  useEffect(() => {
    if (!visible || !historyOpen) return;
    const timer = window.setTimeout(() => {
      void loadSummaries(historyScope, historyQuery);
    }, historyQuery ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [visible, historyOpen, historyScope, historyQuery, loadSummaries]);

  const scrollToTurn = useCallback((turnIndex: number) => {
    setHighlightedTurn(turnIndex);
    window.setTimeout(() => {
      const el = scroll.current?.querySelector<HTMLElement>(`[data-turn="${turnIndex}"]`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 50);
    window.setTimeout(() => setHighlightedTurn((cur) => (cur === turnIndex ? undefined : cur)), 3200);
  }, []);

  const readThread = useCallback(async (id: string, targetTurn?: number, skipConfirm = false) => {
    if (!skipConfirm && (input.length || draft || images.length) && id !== threadId) {
      if (!confirm('载入记录会替换当前对话及草稿，继续吗？')) return;
    }
    setArchiving(true);
    setError('');
    setNotice('');
    try {
      const chat = await post<AiSavedThread>('history', { action: 'read', id, provider });
      setInput(chat.input);
      setAnchors(chat.anchors ?? {});
      setThreadId(id);
      setThreadTitle(chat.title);
      setThreadAccountId(chat.accountId);
      setThreadLegacy(!chat.accountId);
      setSavedTurnCount(chat.input.length);
      setDraft('');
      setImages([]);
      setPendingAnchors([]);
      setLastPicture(undefined);
      setHistoryOpen(false);
      if (allModels.some((m) => m.slug === chat.model)) setModel(chat.model);
      const mismatch = account?.accountId && chat.accountId && chat.accountId !== account.accountId;
      setNotice(
        mismatch
          ? '已载入本机记录（属于其他账号）。继续发送前请先核对内容与当前账号。'
          : '已载入本机记录。发送前请确认当前账号与模型。',
      );
      if (targetTurn !== undefined) scrollToTurn(targetTurn);
    } catch (e) {
      setError(message(e));
    } finally {
      setArchiving(false);
    }
  }, [input.length, draft, images.length, threadId, provider, allModels, account?.accountId, scrollToTurn]);

  // Handle bidirectional jump from reader document to a specific saved thread or live turn
  useEffect(() => {
    if (!visible || !jumpTarget || jumpTarget.id === lastJumpId.current) return;
    if (jumpTarget.provider && jumpTarget.provider !== provider) return;
    lastJumpId.current = jumpTarget.id;
    setHistoryOpen(false);
    if (jumpTarget.threadId && jumpTarget.threadId !== threadId) {
      void readThread(jumpTarget.threadId, jumpTarget.turnIndex ?? 0, false);
    } else if (jumpTarget.turnIndex !== undefined) {
      scrollToTurn(jumpTarget.turnIndex);
    }
  }, [visible, jumpTarget, provider, threadId, readThread, scrollToTurn]);

  const filteredLocalTurns = useMemo(() => {
    if (!sourceLocation) return [];
    const hits: Array<{ index: number; label: string }> = [];
    for (const [k, list] of Object.entries(anchors)) {
      const idx = Number(k);
      const match = list.find((a) => a.rootId === sourceLocation.rootId && a.path === sourceLocation.path);
      if (match && Number.isInteger(idx)) {
        hits.push({ index: idx, label: formatAnchorLabel(match) });
      }
    }
    return hits;
  }, [anchors, sourceLocation]);

  if (!visible) return null;

  async function attach(sources: (File | HTMLCanvasElement)[]) {
    if (busy || preparing || !sources.length) return;
    if (images.length + sources.length > 4) {
      setError('每次最多发送 4 张图片。');
      return;
    }
    setPreparing(true);
    setError('');
    setNotice('');
    try {
      const files: string[] = [];
      for (const source of sources) files.push(await prepareImage(source));
      setImages((old) => [...old, ...files]);
    } catch (e) {
      setError(message(e));
    } finally {
      setPreparing(false);
    }
  }

  async function saveCurrentThread() {
    if (!input.length) return;
    setArchiving(true);
    setError('');
    setNotice('');
    try {
      const title = (threadTitle.trim() || input[0].content.replace(/\s+/g, ' ').trim()).slice(0, 100) || '未命名对话';
      const payload: AiSavedThread = {
        provider,
        model: model || 'unknown',
        title,
        input,
        updatedAt: Date.now(),
        ...(courseContext ? { courseId: courseContext.id, courseName: courseContext.name } : {}),
        ...(account?.accountId ? { accountId: account.accountId } : {}),
        ...(Object.keys(anchors).length > 0 ? { anchors } : {}),
      };
      let result: { id: string };
      try {
        result = await post<{ id: string }>('history', {
          action: 'save',
          ...(threadId ? { id: threadId } : {}),
          chat: payload,
        });
      } catch (firstErr) {
        // Fallback if local server hasn't been restarted yet and only accepts legacy v1 history shape
        if (firstErr instanceof Error && /格式错误|invalid_history/u.test(firstErr.message)) {
          result = await post<{ id: string }>('history', {
            action: 'save',
            chat: { provider, model: model || 'unknown', title, input },
          });
        } else {
          throw firstErr;
        }
      }
      setThreadId(result.id);
      setThreadTitle(title);
      setThreadAccountId(account?.accountId);
      setThreadLegacy(false);
      setSavedTurnCount(input.length);
      setNotice(threadId ? '已加密更新到本机记录。' : '已加密保存到本机，在「记录」中可恢复。');
      if (historyOpen) await loadSummaries();
    } catch (e) {
      setError(message(e));
    } finally {
      setArchiving(false);
    }
  }

  async function deleteThread(id: string) {
    if (!confirm('永久删除这份本机对话记录？')) return;
    setArchiving(true);
    setError('');
    try {
      await post('history', { action: 'delete', id, provider });
      if (threadId === id) {
        setThreadId(undefined);
        setSavedTurnCount(0);
      }
      await loadSummaries();
    } catch (e) {
      setError(message(e));
    } finally {
      setArchiving(false);
    }
  }

  async function commitRename(id: string) {
    const nextTitle = renameDraft.trim();
    if (!nextTitle) {
      setRenamingId(undefined);
      return;
    }
    setArchiving(true);
    setError('');
    try {
      await post('history', { action: 'rename', id, provider, title: nextTitle });
      if (threadId === id) setThreadTitle(nextTitle);
      setRenamingId(undefined);
      await loadSummaries();
    } catch (e) {
      setError(message(e));
    } finally {
      setArchiving(false);
    }
  }

  async function testConnection(useDraftKey = false) {
    if (useDraftKey && !key.trim()) return;
    setTesting(true);
    setError('');
    setTestMessage(null);
    try {
      const result = await testAiConnection(provider, useDraftKey ? key.trim() : undefined);
      if (useDraftKey) {
        setTestMessage({ ok: true, text: `连接成功 · ${result.latencyMs} ms · 发现 ${result.models.length} 个模型` });
      } else {
        const merged = mergeModels(result.models, customModels);
        setModels(result.models);
        setModel((old) => (merged.some((m) => m.slug === old) ? old : pickDefaultModel(merged)));
        setTestMessage({ ok: true, text: `连接正常 · ${result.latencyMs} ms · 发现 ${result.models.length} 个模型` });
      }
    } catch (e) {
      setTestMessage({ ok: false, text: message(e) });
    } finally {
      setTesting(false);
    }
  }

  function handleAddCustomModels() {
    const { customModels: next, added, invalid } = addCustomModels(provider, customModelDraft);
    setCustomModels(next);
    setCustomModelDraft(invalid.length ? invalid.join(', ') : '');
    setTestMessage(invalid.length ? { ok: false, text: '已忽略格式无效的模型 ID。' } : null);
    if (added.length) {
      const merged = mergeModels(models, next);
      setModel((old) => (old && merged.some((m) => m.slug === old) ? old : added[0]));
    }
  }

  function handleRemoveCustomModel(id: string) {
    const next = removeCustomModel(provider, id);
    setCustomModels(next);
    const merged = mergeModels(models, next);
    setModel((old) => (merged.some((m) => m.slug === old) ? old : pickDefaultModel(merged)));
    setTestMessage(null);
  }

  async function connect(path: string) {
    if (path === 'disconnect' && !confirm('断开 ' + names[provider] + ' 并清除此面板中的对话？')) return;
    setError('');
    setTestMessage(null);
    setLoading(true);
    const tab = path === 'login' && !platform.isDesktop ? window.open('about:blank', '_blank') : null;
    if (tab) {
      tab.opener = null;
      tab.document.body.textContent = 'Q 正在打开 ChatGPT 官方授权页…';
    }
    try {
      if (path === 'login') {
        const { url } = await post<{ url: string }>('login', { reconsent: connected });
        setLogin(url);
        if (platform.isDesktop) void platform.openExternal(url);
        else if (tab) tab.location.replace(url);
      } else {
        await post(path, path === 'key' ? { provider, key } : { provider });
        setKey('');
        if (path === 'disconnect') {
          setInput([]);
          setAnchors({});
          setPendingAnchors([]);
          setThreadId(undefined);
          setThreadTitle('');
          setThreadAccountId(undefined);
          setThreadLegacy(false);
          setSavedTurnCount(0);
          setDraft('');
          setImages([]);
          setLastPicture(undefined);
          setAccount(undefined);
          setNotice('');
        }
      }
      reload((v) => v + 1);
    } catch (e) {
      tab?.close();
      setError(message(e));
    } finally {
      setLoading(false);
    }
  }

  async function send() {
    if (!model || (!draft.trim() && !images.length) || busy || preparing || !ready) return;
    if (accountMismatch) {
      const ok = confirm('当前载入的历史对话来自其他账号或旧版快照，继续发送会把最近对话一并提交给当前账号。确认继续？');
      if (!ok) return;
      setThreadAccountId(account?.accountId);
      setThreadLegacy(false);
    }
    const current = new AbortController();
    controller.current = current;
    const prompt = draft.trim() || '请识别图中的内容，解释关键步骤和容易出错的地方。';
    // Only recent 15 turns of text + current turn images are ever sent; local source anchors stay strictly local.
    const next: Chat['input'] = [...input.slice(-30), { role: 'user', content: prompt }];
    const turnIndex = input.length;
    const turnAnchors = [...pendingAnchors];
    setBusy(true);
    setSent(prompt);
    setDraft('');
    setError('');
    setNotice('');
    try {
      const text = await generate(
        { provider, model, reasoningEffort: reasoning.effort, input: next, ...(images.length ? { images } : {}) },
        current.signal,
        setAnswer,
      );
      if (images.length) setLastPicture({ index: turnIndex, files: images });
      const label = images.length ? '[附图 ' + images.length + ' 张，仅本轮发送]\n' : '';
      setInput((old) => [
        ...old,
        { role: 'user', content: (label + prompt).slice(0, 32000) },
        { role: 'assistant', content: text },
      ]);
      if (turnAnchors.length > 0) {
        setAnchors((old) => ({ ...old, [String(turnIndex)]: turnAnchors }));
      }
      setImages([]);
      setPendingAnchors([]);
    } catch (e) {
      setError(current.signal.aborted ? '生成已停止，问题已保留。' : message(e));
      setDraft(prompt);
    } finally {
      setBusy(false);
      setSent('');
      setAnswer('');
    }
  }

  function resetThread() {
    if (!(input.length || draft || images.length || pendingAnchors.length) || confirm('清空本次对话及草稿？')) {
      setInput([]);
      setAnchors({});
      setPendingAnchors([]);
      setThreadId(undefined);
      setThreadTitle('');
      setThreadAccountId(undefined);
      setThreadLegacy(false);
      setSavedTurnCount(0);
      setDraft('');
      setImages([]);
      setLastPicture(undefined);
      setNotice('');
    }
  }

  return (
    <>
      <div className="q-account">
        <a href={sites[provider]} target="_blank" rel="noreferrer">
          打开官网 <ExternalLink size={12} />
        </a>
        {gpt && (
          <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">
            管理用量
          </a>
        )}
        <button
          disabled={busy || archiving}
          onClick={() => {
            if (historyOpen) setHistoryOpen(false);
            else {
              setHistoryOpen(true);
              void loadSummaries();
            }
          }}
        >
          {historyOpen ? '返回' : '记录'}
        </button>
        {!!input.length && (
          <button disabled={busy || archiving} onClick={() => void saveCurrentThread()}>
            {threadId ? (hasUnsaved ? '保存更新' : '已保存') : '保存对话'}
          </button>
        )}
        {connected && (
          <button disabled={busy || loading} onClick={() => void connect('disconnect')}>
            断开
          </button>
        )}
      </div>

      {historyOpen && (
        <ConversationHistory
          controls={historyControls} providerName={names[provider]} accountId={account?.accountId}
          courseContext={Boolean(courseContext)} sourceLocation={Boolean(sourceLocation)}
          summaries={summaries} archiving={archiving}
          commitRename={commitRename} readThread={readThread} deleteThread={deleteThread}
        />
      )}

      <div className="q-thread" hidden={historyOpen} ref={scroll}>
        {accountMismatch && (
          <div className="q-account-warning" role="status">
            当前载入的是{threadLegacy ? '旧版快照' : '其他账号的历史记录'}，继续发送前请核对内容。
          </div>
        )}
        {filteredLocalTurns.length > 0 && (
          <div className="q-local-anchors">
            <span>本资料问答：</span>
            {filteredLocalTurns.map((hit) => (
              <button key={hit.index} type="button" onClick={() => scrollToTurn(hit.index)}>
                #{Math.floor(hit.index / 2) + 1}
              </button>
            ))}
          </div>
        )}
        {!account && loading && <p>检查本机连接…</p>}
        {pending && (
          <div className="q-connect">
            <h3>等待官方授权</h3>
            <p>请在新标签页完成登录，回到这里查看结果。</p>
            {login && (
              <a href={login} target="_blank" rel="noreferrer">
                重新打开授权页
              </a>
            )}
            <button onClick={() => void connect('cancel')}>取消登录</button>
          </div>
        )}
        {account && !ready && !pending && (
          <div className="q-connect">
            <BookOpen size={28} />
            <h3>{connected ? '还需要套餐使用权限' : '连接 ' + names[provider]}</h3>
            {gpt ? (
              <>
                <p>通过官方页面授权使用 ChatGPT 套餐。这里的对话与官网历史独立。</p>
                <button className="q-primary" disabled={loading} onClick={() => void connect('login')}>
                  {connected ? '重新授权' : 'Sign in with ChatGPT'}
                </button>
              </>
            ) : (
              <>
                <p>官网账号可用上方链接。站内问答需要单独的 API 密钥，可能产生费用。密钥仅保存在本机，使用 Windows 用户加密。</p>
                <a
                  href={provider === 'deepseek' ? 'https://platform.deepseek.com/api_keys' : 'https://aistudio.google.com/apikey'}
                  target="_blank"
                  rel="noreferrer"
                >
                  前往官方密钥管理
                </a>
                <input
                  aria-label="API 密钥"
                  autoComplete="off"
                  type="password"
                  placeholder="API Key"
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                />
                <div className="q-options">
                  <button
                    type="button"
                    disabled={loading || testing || !key.trim()}
                    onClick={() => void testConnection(true)}
                  >
                    测试连接
                  </button>
                  <button
                    className="q-primary"
                    disabled={loading || testing || !key.trim()}
                    onClick={() => void connect('key')}
                  >
                    加密保存并连接
                  </button>
                </div>
                {gpt && <ReasoningControl settings={reasoning} disabled={busy || loading} />}
          {testMessage && (
                  <small role="status" style={testMessage.ok ? { color: '#16a34a' } : { color: 'var(--danger)' }}>
                    {testMessage.text}
                  </small>
                )}
              </>
            )}
          </div>
        )}
        {ready && !input.length && !busy && (
          <div className="q-connect">
            <BookOpen size={26} />
            <h3>{images.length ? '希望怎么讲这道题？' : pageImage ? '一起读懂这一页' : quote ? '边读边问' : '发一道题，一起拆解'}</h3>
            <p>
              {pageImage
                ? '划词提问、框选区域截图，或把本页公式和图表发给 AI。'
                : quote
                  ? '划词后点击浮动菜单「问 AI」，也可以粘贴截图。'
                  : '在下方粘贴题目截图，或把图片拖到输入区。'}
            </p>
            {['先给提示，不直接给答案', '检查我的解题过程，指出第一处错误', '一步步推导，最后出一道同类题'].map((t) => (
              <button key={t} onClick={() => setDraft((d) => d + (d ? '\n' : '') + t)}>
                {t}
              </button>
            ))}
          </div>
        )}
        {input.map(({ role, content }, i) => {
          const turnAnchors = role === 'user' ? anchors[String(i)] : anchors[String(i - 1)];
          const isHighlighted = highlightedTurn !== undefined && (i === highlightedTurn || i === highlightedTurn + 1);
          return role === 'user' ? (
            <div className="q-question" data-turn={i} data-highlight={isHighlighted ? 'true' : undefined} key={i}>
              {lastPicture?.index === i && (
                <div className="q-images">
                  {lastPicture.files.map((src, n) => (
                    <button key={n} onClick={() => setZoom(src)}>
                      <img src={src} alt={'已发图片 ' + (n + 1)} />
                    </button>
                  ))}
                  <button
                    disabled={busy || preparing || !!images.length}
                    onClick={() => {
                      setImages(lastPicture.files);
                      composer.current?.focus();
                    }}
                  >
                    再次附图
                  </button>
                </div>
              )}
              {turnAnchors && turnAnchors.length > 0 && (
                <div className="q-anchor-chips">
                  {turnAnchors.map((anchor, idx) => (
                    <button
                      key={idx}
                      type="button"
                      className="q-anchor-chip"
                      disabled={!onJumpAnchor}
                      title={anchor.excerpt || formatAnchorLabel(anchor)}
                      onClick={() => onJumpAnchor?.(anchor)}
                    >
                      <MapPin size={11} aria-hidden="true" />
                      <span>{formatAnchorLabel(anchor)}</span>
                    </button>
                  ))}
                </div>
              )}
              {content}
            </div>
          ) : (
            <div key={i} className="q-answer" data-turn={i} data-highlight={isHighlighted ? 'true' : undefined}>
              <Suspense fallback={content}>
                <Preview text={content} />
              </Suspense>
              <div className="q-answer-actions">
                <button
                  onClick={() =>
                    void navigator.clipboard
                      .writeText(content)
                      .then(() => setNotice('已复制回答'), () => setError('无法复制，请手动选择回答。'))
                  }
                >
                  <Copy size={13} /> 复制
                </button>
                {insert && (
                  <button
                    onClick={() => {
                      insert(content);
                      setNotice('已追加到笔记草稿，请检查后保存。');
                    }}
                  >
                    追加到笔记
                  </button>
                )}
                {turnAnchors && turnAnchors.length > 0 && onJumpAnchor && (
                  <button
                    type="button"
                    className="q-jump-origin"
                    onClick={() => onJumpAnchor(turnAnchors[0])}
                  >
                    <MapPin size={13} /> 定位原文
                  </button>
                )}
              </div>
            </div>
          );
        })}
        {ready && !!input.length && !busy && (
          <div className="q-next">
            {Object.entries({
              换个例子: '换成一个更简单的例子，解释刚才最关键的一步。',
              考考我: '请只问我一个能检验理解的问题，等我作答再点评。',
              练一道: '出一道同类变式题，先不要给出解答。',
            }).map(([label, prompt]) => (
              <button
                key={label}
                onClick={() => {
                  setDraft((d) => d + (d ? '\n' : '') + prompt);
                  composer.current?.focus();
                }}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {busy && (
          <>
            <p className="q-question">{sent}</p>
            <div className="q-answer">
              <Suspense fallback="正在排版…">
                <StreamPreview text={answer || '正在思考…'} />
              </Suspense>
            </div>
          </>
        )}
      </div>

      {notice && <small role="status">{notice}</small>}
      {error && (
        <div className="q-failure" role="alert">
          {error}{' '}
          <button disabled={loading} onClick={() => reload((v) => v + 1)}>
            刷新连接
          </button>
        </div>
      )}

      {ready && !historyOpen && (
        <div
          className="q-compose"
          data-drop={drag}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes('Files')) {
              e.preventDefault();
              setDrag(true);
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDrag(false);
            void attach(Array.from(e.dataTransfer.files));
          }}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData.files);
            if (files.length) {
              e.preventDefault();
              void attach(files);
            }
          }}
        >
          <div className="q-options">
            <select aria-label="AI 模型" disabled={busy || loading} value={model} onChange={(e) => setModel(e.target.value)}>
              {!allModels.length && <option value="">{loading ? '正在获取模型' : '模型列表不可用'}</option>}
              {allModels.map((m) => (
                <option value={m.slug} key={m.slug}>
                  {m.displayName}
                </option>
              ))}
            </select>
            <button type="button" disabled={busy || loading || testing} onClick={() => void testConnection()}>
              测试连接
            </button>
            <button title="新对话" aria-label="新对话" disabled={busy || preparing} onClick={resetThread}>
              <SquarePen size={15} />
              新对话
            </button>
          </div>
          {testMessage && (
            <small role="status" style={testMessage.ok ? { color: '#16a34a' } : { color: 'var(--danger)' }}>
              {testMessage.text}
            </small>
          )}
          {!gpt && (
            <>
              <div className="q-options">
                <input
                  aria-label="自定义模型 ID"
                  placeholder="deepseek-chat, deepseek-reasoner 或自定义模型ID"
                  value={customModelDraft}
                  onChange={(e) => setCustomModelDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      if (customModelDraft.trim()) handleAddCustomModels();
                    }
                  }}
                  style={{ flex: 1, minWidth: 0 }}
                />
                <button type="button" disabled={!customModelDraft.trim()} onClick={handleAddCustomModels}>
                  添加
                </button>
              </div>
              {customModels.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                  {customModels.map((id) => (
                    <span
                      key={id}
                      title={id}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 4px 2px 8px', borderRadius: 99, background: 'var(--accent-soft)', fontSize: 11.5, maxWidth: '100%' }}
                    >
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 180 }}>{id}</span>
                      <button
                        type="button"
                        aria-label={`删除自定义模型 ${id}`}
                        onClick={() => handleRemoveCustomModel(id)}
                        style={{ padding: 0, minHeight: 18, width: 18, height: 18, borderRadius: '50%', border: 0, background: 'transparent', color: 'var(--muted)', boxShadow: 'none' }}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </>
          )}
          {pendingAnchors.length > 0 && (
            <div className="q-pending-anchors" aria-label="本轮来源定位（仅留在本机）">
              {pendingAnchors.map((anchor, idx) => (
                <span key={idx} className="q-anchor-pill">
                  <MapPin size={11} aria-hidden="true" />
                  <span>{formatAnchorLabel(anchor)}</span>
                  <button
                    type="button"
                    aria-label={`移除来源 ${idx + 1}`}
                    onClick={() => setPendingAnchors((prev) => prev.filter((_, n) => n !== idx))}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}
          {!!images.length && (
            <div className="q-images">
              {images.map((src, i) => (
                <div key={i}>
                  <button onClick={() => setZoom(src)}>
                    <img src={src} alt={'预览图片 ' + (i + 1)} />
                  </button>
                  <button
                    aria-label={'移除图片 ' + (i + 1)}
                    disabled={busy}
                    onClick={() => setImages((old) => old.filter((_, n) => n !== i))}
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {zoom && (
            <button
              className="q-zoom"
              aria-label="关闭预览"
              autoFocus
              onClick={() => setZoom('')}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setZoom('');
                }
              }}
            >
              <img src={zoom} alt="大图预览" />
            </button>
          )}
          <input
            hidden
            ref={picker}
            type="file"
            multiple
            accept="image/png,image/jpeg,image/webp"
            onChange={(e) => {
              void attach(Array.from(e.target.files ?? []));
              e.target.value = '';
            }}
          />
          <textarea
            ref={composer}
            rows={3}
            aria-label="提问内容"
            maxLength={32000}
            disabled={busy}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={images.length ? '想问图中的哪一步？可直接发送' : '输入问题，或按 Ctrl + V 粘贴截图'}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div className="q-options">
            <button disabled={busy || preparing || images.length >= 4} onClick={() => picker.current?.click()}>
              <ImagePlus size={16} />
              图片
            </button>
            {onStartCrop && (
              <button
                type="button"
                aria-pressed={cropping}
                disabled={busy || preparing || images.length >= 4}
                onClick={onStartCrop}
              >
                {cropping ? '取消框选' : '区域截图'}
              </button>
            )}
            {pageImage && (
              <button
                disabled={busy || preparing}
                onClick={() => {
                  const canvas = pageImage();
                  if (canvas) void attach([canvas]);
                  else setError('请等待本页渲染完成。');
                }}
              >
                本页截图
              </button>
            )}
            {quote && (
              <button
                disabled={busy}
                onClick={() =>
                  void quote()
                    .then((res) => {
                      const text = typeof res === 'string' ? res : res.text;
                      const anchor = typeof res === 'string' ? undefined : res.anchor;
                      if (!text.trim()) throw Error('未找到文字，请选择可复制的文本。');
                      if (text.length + draft.length > 31998) throw Error('引用过长，请缩短选区。');
                      setDraft((d) => d + (d ? '\n' : '') + text + '\n');
                      if (anchor) {
                        setPendingAnchors((prev) =>
                          prev.some((existing) => sameAnchor(existing, anchor)) ? prev : [...prev.slice(-5), anchor],
                        );
                      }
                      setError('');
                    })
                    .catch((e) => setError(message(e)))
                }
              >
                引用资料
              </button>
            )}
            <button
              className="q-primary"
              aria-label={busy ? '停止生成' : '发送问题'}
              disabled={!busy && ((!draft.trim() && !images.length) || !model || loading || preparing)}
              onClick={() => (busy ? controller.current?.abort() : void send())}
            >
              {busy ? <Square size={15} /> : <ArrowUp size={16} />}
            </button>
          </div>
          <small>
            {gpt ? '使用 ChatGPT 套餐' : 'API 可能计费'}
            {preparing ? ' · 处理图片中…' : images.length ? ' · ' + images.length + ' 张图片仅发送本轮，不存原图' : ''}
          </small>
          <small>
            发送至 {names[provider]} · 当前输入及最近 {Math.min(15, Math.floor(input.length / 2))} 轮对话
            {pendingAnchors.length > 0 ? ' · 来源定位仅留本机' : ''}
          </small>
          {!!input.length && (
            <small>
              {hasUnsaved ? '未保存修改 · 收起后保留，关闭或刷新前请点「保存对话」。' : '本机记录已同步保存。'}
            </small>
          )}
        </div>
      )}
    </>
  );
}
