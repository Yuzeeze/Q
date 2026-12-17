import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  Focus,
  FolderOpen,
  Globe,
  ImagePlus,
  LayoutGrid,
  Maximize2,
  Minimize2,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  providers,
  type Account,
  type AiModel,
  type Chat,
  type Provider,
} from '../../../shared/ai.ts';
import type { FileListing, RootGrant } from '../../../shared/files.ts';
import type { Home } from '../../../shared/home.ts';
import {
  buildFollowUpWithStagedContext,
  buildTemplatePrompt,
  defaultStudioState,
  formatMediaTimestamp,
  sanitizeCourseKey,
  type StudioCard,
  type StudioFrame,
  type StudioSource,
  type StudioState,
  type StudioTemplate,
} from '../../../shared/studio.ts';
import { courseResources, type Course, type Workspace } from '../../../shared/workspace.ts';
import { platform } from '../../platform/adapter.ts';
import { api, isPagesDemo, message } from '../../services/api.ts';
import { useBeforeUnloadWarning } from '../../services/useBeforeUnloadWarning.ts';
import { prepareImage } from '../ai/images.ts';
import { AskTemplateMenu, type AppendCardTarget } from './AskTemplateMenu.tsx';
import {
  classifyReadingScene,
  computeVideoFocusLayout,
  getDefaultSceneLayout,
  loadStudioLayoutPrefs,
  resolveSceneLayout,
  saveStudioLayoutPrefs,
  type SceneLayoutPref,
  type StudioLayoutPrefsMap,
  type StudioReadingScene,
} from './layoutPrefs.ts';
import { NoteCardWindow } from './NoteCardWindow.tsx';
import { QaCardWindow, type StagedFollowUpContext } from './QaCardWindow.tsx';
import { rectsOverlap } from './rectOverlap.ts';
import { StudioNotePane, type NoteSessionSnapshot, type StudioNoteHandle } from './StudioNotePane.tsx';
import { StudioPdfPane, type PdfSessionSnapshot, type StudioPdfHandle } from './StudioPdfPane.tsx';
import {
  StudioWebPane,
  type PendingWebJump,
  type StudioWebHandle,
  type WebSessionSnapshot,
} from './StudioWebPane.tsx';
import './studio.css';

type ReviewAnchor = NonNullable<NonNullable<Home['reviewItems']>[number]['anchor']>;

export type StudioDocumentRef =
  | {
      kind: 'markdown';
      rootId: string;
      path: string;
      title: string;
    }
  | {
      kind: 'pdf';
      rootId: string;
      path: string;
      title: string;
      page?: number;
    }
  | {
      kind: 'web';
      resourceId: string;
      url: string;
      title: string;
    };

export function studioDocKey(doc: StudioDocumentRef): string {
  return doc.kind === 'web' ? `web:${doc.resourceId}` : `${doc.kind}:${doc.rootId}/${doc.path}`;
}

function buildStagedLabel(source: StudioSource): string {
  if (source.surface === 'pdf') {
    return `${source.title}${source.page ? ` 第 ${source.page} 页` : ''}`;
  }
  if (source.surface === 'markdown') {
    return `${source.title}${source.heading ? ` · ${source.heading}` : ''}`;
  }
  if (source.surface === 'web') {
    const time = formatMediaTimestamp(source.timestampSec);
    if (source.isVideo || time) {
      return `${source.title}${source.episode ? ` ${source.episode}` : ''}${time ? ` ${time}` : ''}`;
    }
    return source.title;
  }
  return source.title;
}

function sourceFingerprint(source: StudioSource): string {
  if (source.surface === 'web') {
    return `web:${source.resourceId ?? ''}:${source.url ?? ''}:${source.episode ?? ''}:${typeof source.timestampSec === 'number' ? Math.floor(source.timestampSec) : ''}:${source.quote.slice(0, 40)}`;
  }
  return `${source.surface}:${source.rootId ?? ''}:${source.path ?? ''}:${source.page ?? ''}:${source.heading ?? ''}:${source.quote.slice(0, 40)}`;
}

function appendExtraSource(card: StudioCard, incoming?: StudioSource): StudioSource[] | undefined {
  if (!incoming || incoming.surface === 'free') return card.extraSources;
  const fp = sourceFingerprint(incoming);
  if (sourceFingerprint(card.source) === fp) return card.extraSources;
  const existing = card.extraSources ?? [];
  if (existing.some((s) => sourceFingerprint(s) === fp)) return existing;
  return [...existing.slice(-7), incoming];
}

const providerNames: Record<Provider, string> = {
  chatgpt: 'ChatGPT',
  deepseek: 'DeepSeek',
  gemini: 'Gemini',
};

const postAi = <T,>(path: string, body: object, signal?: AbortSignal) =>
  api<T>('/api/ai/' + path, 'POST', body, signal);

async function streamStudioChat(chat: Chat, signal: AbortSignal, onDelta: (full: string) => void): Promise<string> {
  const response = await fetch('/api/ai/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(chat),
    signal,
  });
  if (!response.ok || !response.body) {
    const errBody = await response.json().catch(() => ({ message: 'AI 请求失败。' }));
    throw new Error(errBody.message || 'AI 请求失败。');
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let text = '';
  let timer: number | undefined;
  const flush = () => {
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
    onDelta(text);
  };
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('回答中断，请重试。');
      buffer += chunk.value;
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        const data = JSON.parse(line);
        if (data.error) throw new Error(data.error + ' (' + data.code + ')');
        if (data.done && data.text) return String(data.text);
        if (data.delta) {
          text += data.delta;
          if (timer === undefined) timer = window.setTimeout(flush, 50);
        }
      }
    }
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
}

export default function StudyStudio({
  course,
  roots,
  pdfPositions,
  initialDoc,
  appOccluded = false,
  onRememberPdf,
  onAddAnchor,
  onOpenQuickJump,
  onDirtyNotesChange,
  onExit,
}: {
  course?: Course;
  roots: RootGrant[];
  pdfPositions: Workspace['pdfPositions'];
  initialDoc?: StudioDocumentRef;
  appOccluded?: boolean;
  onRememberPdf?: (rootId: string, path: string, page: number) => void;
  onAddAnchor?: (kind: 'review' | 'mistake', itemTitle: string, anchor: ReviewAnchor) => Promise<boolean>;
  onOpenQuickJump?: () => void;
  onDirtyNotesChange?: (dirtyTitles: string[]) => void;
  onExit: () => void;
}) {
  const courseKey = sanitizeCourseKey(course?.id ?? 'global');
  const [studio, setStudio] = useState<StudioState>(() => defaultStudioState(courseKey));
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'local-only' | 'blocked'>('idle');
  const [studioLoadBlocked, setStudioLoadBlocked] = useState('');

  // Active document & file browsing (web resources are first-class alongside Markdown & PDF in Desktop mode)
  const courseDocs = useMemo<StudioDocumentRef[]>(() => {
    if (!course) return [];
    const docs: StudioDocumentRef[] = [];
    const seen = new Set<string>();
    for (const res of courseResources(course)) {
      if (res.kind === 'markdown' || res.kind === 'pdf') {
        const key = `${res.kind}:${res.rootId}/${res.path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        docs.push({ kind: res.kind, rootId: res.rootId, path: res.path, title: res.title });
      } else if (platform.isDesktop && res.kind === 'web') {
        const key = `web:${res.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        docs.push({ kind: 'web', resourceId: res.id, url: res.url, title: res.title });
      }
    }
    return docs;
  }, [course, roots]);

  const [activeDoc, setActiveDoc] = useState<StudioDocumentRef | undefined>(() => initialDoc ?? courseDocs[0]);

  // Scene-aware layout preferences (doc / web / video), respecting user manual adjustments
  const layoutPrefsRef = useRef<StudioLayoutPrefsMap | null>(null);
  if (layoutPrefsRef.current === null) {
    layoutPrefsRef.current = loadStudioLayoutPrefs();
  }
  const initialScene = classifyReadingScene(initialDoc ?? courseDocs[0]);
  const initialLayout = useMemo(
    () => resolveSceneLayout(initialScene, layoutPrefsRef.current ?? {}, typeof window !== 'undefined' ? window.innerWidth : 1380),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Layout panels
  const [dirOpen, setDirOpen] = useState(initialLayout.dirOpen);
  const [dirTab, setDirTab] = useState<'files' | 'cards'>('files');
  const [dirWidth, setDirWidth] = useState(initialLayout.dirWidth);
  const [readerOpen, setReaderOpen] = useState(true);
  const [readerMax, setReaderMax] = useState(false);
  const [videoFocus, setVideoFocus] = useState(false);
  const preFocusLayoutRef = useRef<SceneLayoutPref | null>(null);
  const [readerWidth, setReaderWidth] = useState(initialLayout.readerWidth);
  const [readerFontPx, setReaderFontPx] = useState(15);

  const activeScene: StudioReadingScene = classifyReadingScene(activeDoc);
  const prevSceneRef = useRef<StudioReadingScene>(initialScene);
  const layoutStateRef = useRef({ dirOpen, dirWidth, readerWidth });
  layoutStateRef.current = { dirOpen, dirWidth, readerWidth };

  const exitVideoFocus = useCallback((restoreLayout = true) => {
    setVideoFocus((wasFocused) => {
      if (!wasFocused) return false;
      const saved = preFocusLayoutRef.current;
      preFocusLayoutRef.current = null;
      if (restoreLayout && saved) {
        setDirOpen(saved.dirOpen);
        setDirWidth(saved.dirWidth);
        setReaderWidth(saved.readerWidth);
      }
      return false;
    });
  }, []);

  const toggleVideoFocus = useCallback(() => {
    if (videoFocus) {
      exitVideoFocus(true);
      return;
    }
    // Reversible Video Focus: widens the player pane while explicitly preserving the right thinking canvas.
    // Never mutates user's saved manual layout preferences in localStorage.
    preFocusLayoutRef.current = { ...layoutStateRef.current };
    setReaderMax(false);
    setReaderOpen(true);
    const focused = computeVideoFocusLayout(typeof window !== 'undefined' ? window.innerWidth : 1380);
    setDirOpen(focused.dirOpen);
    setReaderWidth(focused.readerWidth);
    setVideoFocus(true);
  }, [videoFocus, exitVideoFocus]);

  const persistUserSceneLayout = useCallback(
    (patch: Partial<{ dirOpen: boolean; dirWidth: number; readerWidth: number }>, scene: StudioReadingScene = activeScene) => {
      // Manual adjustment during temporary Video Focus exits focus cleanly and persists the user's explicit geometry
      if (videoFocus) {
        preFocusLayoutRef.current = null;
        setVideoFocus(false);
      }
      const next = {
        ...layoutStateRef.current,
        ...patch,
        userCustomized: true,
      };
      layoutStateRef.current = {
        dirOpen: next.dirOpen,
        dirWidth: next.dirWidth,
        readerWidth: next.readerWidth,
      };
      const nextMap: StudioLayoutPrefsMap = {
        ...(layoutPrefsRef.current ?? {}),
        [scene]: next,
      };
      layoutPrefsRef.current = nextMap;
      saveStudioLayoutPrefs(nextMap);
    },
    [activeScene, videoFocus],
  );

  const resetSceneLayoutToDefault = useCallback(
    (scene: StudioReadingScene = activeScene) => {
      if (videoFocus) exitVideoFocus(false);
      const nextMap: StudioLayoutPrefsMap = { ...(layoutPrefsRef.current ?? {}) };
      delete nextMap[scene];
      layoutPrefsRef.current = nextMap;
      saveStudioLayoutPrefs(nextMap);
      const def = getDefaultSceneLayout(scene, typeof window !== 'undefined' ? window.innerWidth : 1380);
      setDirOpen(def.dirOpen);
      setDirWidth(def.dirWidth);
      setReaderWidth(def.readerWidth);
    },
    [activeScene, videoFocus, exitVideoFocus],
  );

  // When switching between distinct reading scenes (e.g. doc <-> video <-> web), apply that scene's saved preference or smart default.
  // Never overrides a scene where the user has already saved a manual preference, and never alters layout when staying within the same scene.
  useEffect(() => {
    if (prevSceneRef.current === activeScene) return;
    prevSceneRef.current = activeScene;
    if (videoFocus) {
      preFocusLayoutRef.current = null;
      setVideoFocus(false);
    }
    const resolved = resolveSceneLayout(
      activeScene,
      layoutPrefsRef.current ?? {},
      typeof window !== 'undefined' ? window.innerWidth : 1380,
    );
    setDirOpen(resolved.dirOpen);
    setDirWidth(resolved.dirWidth);
    setReaderWidth(resolved.readerWidth);
  }, [activeScene, videoFocus]);

  const [selectedRootId, setSelectedRootId] = useState(roots[0]?.id ?? '');
  const [fileQuery, setFileQuery] = useState('');
  const [cardQuery, setCardQuery] = useState('');
  const [rootListing, setRootListing] = useState<FileListing>();
  const [rootLoading, setRootLoading] = useState(false);
  const [rootError, setRootError] = useState('');
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});

  // Per-course in-session reading state caches (Markdown draft/scroll, PDF page/zoom/scroll, Web url/time)
  const noteSessionsRef = useRef(new Map<string, NoteSessionSnapshot>());
  const pdfSessionsRef = useRef(new Map<string, PdfSessionSnapshot>());
  const webSessionsRef = useRef(new Map<string, WebSessionSnapshot>());
  const [dirtyNoteTitles, setDirtyNoteTitles] = useState<Record<string, string>>({});

  // Strategy C primary / Strategy A fallback overlap geometry tracking
  const [webViewportRect, setWebViewportRect] = useState<DOMRect | null>(null);
  const tplPopoverRef = useRef<HTMLDivElement>(null);
  const aiPopoverRef = useRef<HTMLDivElement>(null);
  const [popoverOverlapsWeb, setPopoverOverlapsWeb] = useState(false);

  // AI provider connection
  const [provider, setProvider] = useState<Provider>('chatgpt');
  const [account, setAccount] = useState<Account>();
  const [models, setModels] = useState<AiModel[]>([]);
  const [model, setModel] = useState('');
  const [aiMenuOpen, setAiMenuOpen] = useState(false);
  const [tplMenuOpen, setTplMenuOpen] = useState(false);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [aiStatusMsg, setAiStatusMsg] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [accountTick, setAccountTick] = useState(0);

  // Ask menu, hover preview, streaming runs, ephemeral images & minimal append-to-card state
  const [pendingMenu, setPendingMenu] = useState<{
    rect: DOMRect;
    source: StudioSource;
    image?: string;
    fromWebCrop?: boolean;
  } | null>(null);
  const [askMenuRect, setAskMenuRect] = useState<DOMRect | null>(null);
  const [hoverPreview, setHoverPreview] = useState<{ text: string; x: number; y: number } | null>(null);
  const [streamingByCard, setStreamingByCard] = useState<Record<string, string>>({});
  const [errorByCard, setErrorByCard] = useState<Record<string, string>>({});
  const [imageByCard, setImageByCard] = useState<Record<string, string>>({});
  const [stagedQuoteByCard, setStagedQuoteByCard] = useState<Record<string, StagedFollowUpContext>>({});
  const [stagedSourceByCard, setStagedSourceByCard] = useState<Record<string, StudioSource>>({});
  const [activeCardId, setActiveCardId] = useState<string>('');
  const [composerFocusTickByCard, setComposerFocusTickByCard] = useState<Record<string, number>>({});
  const [pendingWebJump, setPendingWebJump] = useState<{ docKey: string; jump: PendingWebJump } | null>(null);
  const [newTplTitle, setNewTplTitle] = useState('');
  const [newTplBody, setNewTplBody] = useState('');
  const [newTplColor, setNewTplColor] = useState('#0F766E');

  const activeRuns = useRef(new Map<string, AbortController>());
  const saveTimer = useRef<number | undefined>(undefined);
  const pendingSaveStateRef = useRef<StudioState | null>(null);
  const activeCourseKeyRef = useRef(courseKey);
  const prevCourseKeyRef = useRef(courseKey);
  const studioLoadBlockedRef = useRef(false);
  const noteHandle = useRef<StudioNoteHandle>(null);
  const pdfHandle = useRef<StudioPdfHandle>(null);
  const webHandle = useRef<StudioWebHandle>(null);
  const imagePicker = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const panDrag = useRef<{ sx: number; sy: number; vx: number; vy: number; id: number } | null>(null);
  const studioRef = useRef(studio);
  studioRef.current = studio;
  studioLoadBlockedRef.current = Boolean(studioLoadBlocked);

  const dirtyList = useMemo(() => Object.values(dirtyNoteTitles), [dirtyNoteTitles]);
  useBeforeUnloadWarning(dirtyList.length > 0);
  useEffect(() => {
    onDirtyNotesChange?.(dirtyList);
  }, [dirtyList, onDirtyNotesChange]);
  useEffect(() => () => { onDirtyNotesChange?.([]); }, [onDirtyNotesChange]);

  const gpt = provider === 'chatgpt';
  const connected = account?.status === 'connected';
  const aiReady = Boolean(connected && (!gpt || account?.sharing) && model);

  // Sync activeDoc when initialDoc explicitly changes (e.g. opened from CoursePage / modal reader)
  const initialDocKey = initialDoc ? studioDocKey(initialDoc) : '';
  useEffect(() => {
    if (initialDoc) {
      setActiveDoc(initialDoc);
      setReaderOpen(true);
      setPendingMenu(null);
    }
  }, [initialDocKey]);

  const flushPendingSave = useCallback(() => {
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = undefined;
    }
    const pending = pendingSaveStateRef.current;
    pendingSaveStateRef.current = null;
    if (pending && !isPagesDemo && !studioLoadBlockedRef.current) {
      void api('/api/studio/save', 'POST', { state: pending }).catch(() => undefined);
    }
  }, []);

  // Load DPAPI-encrypted studio state for this course & rigorously isolate state across courseKey changes
  useEffect(() => {
    let active = true;
    const switchedCourse = prevCourseKeyRef.current !== courseKey;
    prevCourseKeyRef.current = courseKey;

    if (switchedCourse) {
      // Flush any pending save belonging to the PREVIOUS course before switching context
      flushPendingSave();
      noteSessionsRef.current.clear();
      pdfSessionsRef.current.clear();
      webSessionsRef.current.clear();
      setDirtyNoteTitles({});
      setImageByCard({});
      setStagedQuoteByCard({});
      setStagedSourceByCard({});
      setActiveCardId('');
      setPendingWebJump(null);
      setPendingMenu(null);
      setAskMenuRect(null);
      setHoverPreview(null);
      void platform.studyWeb?.releaseAll().catch(() => undefined);
      setStudio(defaultStudioState(courseKey));
      setActiveDoc(initialDoc ?? courseDocs[0]);
    }

    activeCourseKeyRef.current = courseKey;
    activeRuns.current.forEach((ctrl) => ctrl.abort());
    activeRuns.current.clear();
    setStreamingByCard({});
    setErrorByCard({});
    setStudioLoadBlocked('');

    if (isPagesDemo) {
      setStudio(defaultStudioState(courseKey));
      setSaveState('local-only');
      return;
    }
    void api<StudioState>('/api/studio/load', 'POST', { courseId: courseKey }).then(
      (loaded) => {
        if (!active || activeCourseKeyRef.current !== courseKey) return;
        setStudio((prev) => {
          if (prev.courseId !== courseKey || prev.cards.length === 0) return loaded;
          const loadedIds = new Set(loaded.cards.map((c) => c.id));
          const extra = prev.cards.filter((c) => !loadedIds.has(c.id));
          return extra.length > 0 ? { ...loaded, cards: [...loaded.cards, ...extra] } : loaded;
        });
        setSaveState('saved');
      },
      (err) => {
        if (!active || activeCourseKeyRef.current !== courseKey) return;
        // Non-destructive guard: NEVER silently reset to empty and overwrite an incompatible/unreadable file!
        setStudio(defaultStudioState(courseKey));
        setStudioLoadBlocked(message(err));
        setSaveState('blocked');
      },
    );
    return () => { active = false; };
  }, [courseKey, flushPendingSave]);

  // Ensure initial fallback doc is selected on first mount if activeDoc is unset
  useEffect(() => {
    if (!activeDoc && courseDocs.length > 0) {
      setActiveDoc(courseDocs[0]);
    }
  }, [activeDoc, courseDocs]);

  // Clean up live WebContentsViews, pending saves, and active streams on StudyStudio unmount
  useEffect(() => () => {
    flushPendingSave();
    activeRuns.current.forEach((ctrl) => ctrl.abort());
    activeRuns.current.clear();
    void platform.studyWeb?.releaseAll().catch(() => undefined);
  }, [flushPendingSave]);

  const dismissPendingMenu = useCallback((cancelled: boolean) => {
    setPendingMenu((prev) => {
      if (prev?.fromWebCrop) {
        void webHandle.current?.finishCrop(cancelled);
      }
      return null;
    });
    setAskMenuRect(null);
  }, []);

  // Listen for shortcuts forwarded from embedded WebContentsView (Ctrl+K, non-fullscreen Escape)
  useEffect(() => {
    const studyWeb = platform.studyWeb;
    if (!studyWeb) return;
    return studyWeb.onEvent((evt) => {
      if (evt.type !== 'shortcut') return;
      if (evt.key === 'Ctrl+K') {
        onOpenQuickJump?.();
      } else if (evt.key === 'Escape') {
        dismissPendingMenu(true);
        setTplMenuOpen(false);
        setAiMenuOpen(false);
      }
    });
  }, [onOpenQuickJump, dismissPendingMenu]);

  // Strategy C primary / Strategy A fallback: measure ONLY actual DOM popover intersection with web viewport
  useLayoutEffect(() => {
    if (!webViewportRect || (!tplMenuOpen && !aiMenuOpen)) {
      setPopoverOverlapsWeb(false);
      return;
    }
    const check = () => {
      const tplHit = tplMenuOpen && rectsOverlap(tplPopoverRef.current?.getBoundingClientRect(), webViewportRect);
      const aiHit = aiMenuOpen && rectsOverlap(aiPopoverRef.current?.getBoundingClientRect(), webViewportRect);
      setPopoverOverlapsWeb(Boolean(tplHit || aiHit));
    };
    const raf = window.requestAnimationFrame(check);
    return () => window.cancelAnimationFrame(raf);
  }, [tplMenuOpen, aiMenuOpen, webViewportRect, readerWidth, readerMax, dirWidth]);

  const saveSeqRef = useRef(0);
  const persistStudio = useCallback((next: StudioState, immediate = false) => {
    if (isPagesDemo || studioLoadBlockedRef.current) return;
    if (next.courseId !== activeCourseKeyRef.current) return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    pendingSaveStateRef.current = next;
    const seq = ++saveSeqRef.current;
    const targetCourseKey = next.courseId;
    const run = () => {
      pendingSaveStateRef.current = null;
      if (studioLoadBlockedRef.current) return;
      setSaveState('saving');
      void api('/api/studio/save', 'POST', { state: next }).then(
        () => {
          if (seq === saveSeqRef.current && activeCourseKeyRef.current === targetCourseKey) {
            setSaveState('saved');
          }
        },
        (err) => {
          if (seq === saveSeqRef.current && activeCourseKeyRef.current === targetCourseKey) {
            if (message(err).includes('不兼容') || message(err).includes('更高版本')) {
              setStudioLoadBlocked(message(err));
              setSaveState('blocked');
            } else {
              setSaveState('local-only');
            }
          }
        },
      );
    };
    if (immediate) run();
    else saveTimer.current = window.setTimeout(run, 450);
  }, []);

  const updateStudio = useCallback(
    (updater: (prev: StudioState) => StudioState, immediate = false) => {
      setStudio((prev) => {
        const next = updater(prev);
        studioRef.current = next;
        persistStudio(next, immediate);
        return next;
      });
    },
    [persistStudio],
  );

  // Check AI provider status & models
  useEffect(() => {
    if (isPagesDemo) return;
    const stop = new AbortController();
    let timer: number | undefined;
    async function check() {
      setAiLoading(true);
      try {
        const state = await postAi<Account>('status', { provider }, stop.signal);
        if (stop.signal.aborted) return;
        setAccount(state);
        if (state.status === 'connecting') {
          timer = window.setTimeout(check, 1600);
          return;
        }
        if (state.status === 'connected' && (!gpt || state.sharing)) {
          const list = await postAi<AiModel[]>('models', { provider }, stop.signal);
          if (stop.signal.aborted) return;
          setModels(list);
          setModel((old) =>
            list.some((m) => m.slug === old)
              ? old
              : (list.find((m) => m.slug === 'deepseek-flash' || m.slug === 'gpt-6-luna' || m.slug.includes('flash')) ?? list[0])?.slug ?? '',
          );
          setAiStatusMsg('');
        } else {
          setModels([]);
          setModel('');
        }
      } catch (err) {
        if (!stop.signal.aborted) setAiStatusMsg(message(err));
      } finally {
        if (!stop.signal.aborted) setAiLoading(false);
      }
    }
    void check();
    return () => {
      stop.abort();
      window.clearTimeout(timer);
    };
  }, [provider, gpt, accountTick]);

  // Browse files in selected authorized root
  useEffect(() => {
    if (!roots.some((r) => r.id === selectedRootId)) setSelectedRootId(roots[0]?.id ?? '');
  }, [roots, selectedRootId]);

  useEffect(() => {
    if (!selectedRootId || isPagesDemo) return;
    let active = true;
    setRootLoading(true);
    setRootError('');
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({
        rootId: selectedRootId,
        folder: '',
        kind: 'all',
        search: fileQuery.trim(),
      });
      void api<FileListing>('/api/files?' + params).then(
        (data) => {
          if (!active) return;
          setRootListing(data);
          setRootLoading(false);
        },
        (err) => {
          if (!active) return;
          setRootListing(undefined);
          setRootError(message(err));
          setRootLoading(false);
        },
      );
    }, fileQuery ? 160 : 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [selectedRootId, fileQuery]);

  type TreeFolder = { name: string; path: string; folders: TreeFolder[]; files: Array<{ path: string; name: string; kind: 'markdown' | 'pdf' }> };
  const vaultTree = useMemo<TreeFolder>(() => {
    const root: TreeFolder = { name: '', path: '', folders: [], files: [] };
    const folderMap = new Map<string, TreeFolder>([['', root]]);
    const ensureFolder = (dirPath: string): TreeFolder => {
      const hit = folderMap.get(dirPath);
      if (hit) return hit;
      const parts = dirPath.split('/');
      const name = parts.at(-1) ?? dirPath;
      const parent = ensureFolder(parts.slice(0, -1).join('/'));
      const node: TreeFolder = { name, path: dirPath, folders: [], files: [] };
      parent.folders.push(node);
      folderMap.set(dirPath, node);
      return node;
    };
    const items = (rootListing?.files ?? []).slice(0, 300);
    for (const f of items) {
      const idx = f.path.lastIndexOf('/');
      const dir = idx === -1 ? '' : f.path.slice(0, idx);
      const name = idx === -1 ? f.path : f.path.slice(idx + 1);
      ensureFolder(dir).files.push({ path: f.path, name, kind: f.kind });
    }
    return root;
  }, [rootListing]);

  function renderTreeNode(node: TreeFolder, depth = 0) {
    const searching = Boolean(fileQuery.trim());
    return (
      <>
        {node.folders.map((folder) => {
          const isCollapsed = !searching && (collapsedDirs[folder.path] ?? depth >= 1);
          return (
            <div key={folder.path} className="studio-folder-group">
              <button
                type="button"
                className="studio-folder-toggle"
                aria-expanded={!isCollapsed}
                onClick={() =>
                  setCollapsedDirs((prev) => ({ ...prev, [folder.path]: !isCollapsed }))
                }
              >
                {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                <span>{folder.name}</span>
              </button>
              {!isCollapsed && (
                <div className="studio-folder-children">{renderTreeNode(folder, depth + 1)}</div>
              )}
            </div>
          );
        })}
        {node.files.map((f) => {
          const active = activeDoc?.kind !== 'web' && activeDoc?.rootId === selectedRootId && activeDoc?.path === f.path;
          const itemKey = `${f.kind}:${selectedRootId}/${f.path}`;
          const isDirty = Boolean(dirtyNoteTitles[itemKey]);
          return (
            <button
              key={f.path}
              type="button"
              className={`studio-dir-item ${active ? 'is-active' : ''}`}
              title={f.path}
              onClick={() => {
                setPendingMenu(null);
                setActiveDoc({ kind: f.kind, rootId: selectedRootId, path: f.path, title: f.name });
                setReaderOpen(true);
              }}
            >
              {f.kind === 'pdf' ? <BookOpen size={14} /> : <FileText size={14} />}
              <span>{f.name}{isDirty ? ' · 未保存' : ''}</span>
            </button>
          );
        })}
      </>
    );
  }

  // Spawn coordinates on the spatial canvas
  const nextCardFrame = useCallback((existing: StudioCard[], isNote = false): StudioFrame => {
    const openCards = existing.filter((c) => c.frame.open);
    const maxZ = Math.max(1, ...existing.map((c) => c.frame.z));
    const idx = openCards.length % 7;
    const vx = studioRef.current.viewport.x;
    const vy = studioRef.current.viewport.y;
    return {
      x: Math.round(-vx + 28 + idx * 28),
      y: Math.round(-vy + 24 + idx * 26),
      w: isNote ? 310 : 420,
      h: isNote ? 240 : 380,
      z: maxZ + 1,
      collapsed: false,
      open: true,
    };
  }, []);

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
            cards: prev.cards.map((c) =>
              c.id === cardId
                ? {
                    ...c,
                    provider,
                    model,
                    messages: [...c.messages, { role: 'assistant', content: reply }],
                    updatedAt: Date.now(),
                  }
                : c,
            ),
          }),
          true,
        );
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
    [aiReady, provider, model, updateStudio],
  );

  // Create a card from AskTemplateMenu (on Markdown, PDF, Web, Video crop, or recursively inside another QA card!)
  const handlePickTemplate = useCallback(
    (template: StudioTemplate) => {
      if (!pendingMenu) return;
      const { source, image, fromWebCrop } = pendingMenu;
      setPendingMenu(null);
      setAskMenuRect(null);
      if (fromWebCrop) {
        void webHandle.current?.finishCrop(false);
      } else if (source.surface === 'web') {
        webHandle.current?.clearSelection();
      }
      window.getSelection()?.removeAllRanges();

      const id = crypto.randomUUID();
      const now = Date.now();
      const isNote = template.kind === 'note';
      const isCustom = template.kind === 'custom';
      const frame = nextCardFrame(studioRef.current.cards, isNote);

      const promptText = !isNote && !isCustom ? buildTemplatePrompt(template, source) : '';
      const initialMessages: StudioCard['messages'] = promptText
        ? [{ role: 'user', content: promptText }]
        : [];

      const newCard: StudioCard = {
        id,
        kind: isNote ? 'note' : 'qa',
        provider,
        model: model || '',
        templateId: template.id,
        title: `${template.title} · ${source.quote.replace(/\s+/g, ' ').trim().slice(0, 18) || source.title}`,
        color: template.color,
        source,
        messages: initialMessages,
        ...(isNote ? { noteText: '' } : {}),
        frame,
        createdAt: now,
        updatedAt: now,
      };

      if (image) {
        setImageByCard((prev) => ({ ...prev, [id]: image }));
      }
      if (!isNote) {
        setActiveCardId(id);
      }
      updateStudio((prev) => ({ ...prev, cards: [...prev.cards, newCard] }), true);

      if (promptText) {
        void runCardStream(id, initialMessages, image);
      }
    },
    [pendingMenu, nextCardFrame, provider, model, updateStudio, runCardStream],
  );

  // Minimal append-to-existing-card flow: reuses ephemeral pendingImage & follow-up composer without auto-sending
  const handleAppendToCard = useCallback(
    (targetCardId: string) => {
      if (!pendingMenu) return;
      const { source, image, fromWebCrop } = pendingMenu;
      setPendingMenu(null);
      setAskMenuRect(null);
      if (fromWebCrop) {
        void webHandle.current?.finishCrop(false);
      } else if (source.surface === 'web') {
        webHandle.current?.clearSelection();
      }
      window.getSelection()?.removeAllRanges();

      if (image) {
        setImageByCard((prev) => ({ ...prev, [targetCardId]: image }));
      }
      if (source.surface !== 'free') {
        setStagedSourceByCard((prev) => ({ ...prev, [targetCardId]: source }));
      }
      const cleanQuote = source.quote.trim();
      const isGenericCropLabel = Boolean(image && /(?:框选区域)$/.test(cleanQuote));
      if (cleanQuote && !isGenericCropLabel) {
        setStagedQuoteByCard((prev) => ({
          ...prev,
          [targetCardId]: {
            quote: cleanQuote.slice(0, 3500),
            label: buildStagedLabel(source),
            source,
          },
        }));
      }

      setActiveCardId(targetCardId);
      setComposerFocusTickByCard((prev) => ({ ...prev, [targetCardId]: (prev[targetCardId] ?? 0) + 1 }));
      updateStudio((prev) => {
        const maxZ = Math.max(1, ...prev.cards.map((c) => c.frame.z));
        return {
          ...prev,
          cards: prev.cards.map((c) =>
            c.id === targetCardId
              ? { ...c, frame: { ...c.frame, open: true, collapsed: false, z: maxZ + 1 } }
              : c,
          ),
        };
      }, true);
    },
    [pendingMenu, updateStudio],
  );

  const spawnFreeCard = useCallback(
    (image?: string) => {
      const id = crypto.randomUUID();
      const now = Date.now();
      const frame = nextCardFrame(studioRef.current.cards, false);
      const card: StudioCard = {
        id,
        kind: 'qa',
        provider,
        model: model || '',
        templateId: 'tpl-custom',
        title: image ? '题图解题卡片' : '自由问答卡片',
        color: image ? '#C2592B' : '#0F766E',
        source: {
          surface: 'free',
          title: course?.name ?? '精读画布',
          quote: image ? '已附题目截图（仅本轮发送）' : '',
          contextSnippet: '',
        },
        messages: [],
        frame,
        createdAt: now,
        updatedAt: now,
      };
      if (image) setImageByCard((prev) => ({ ...prev, [id]: image }));
      setActiveCardId(id);
      updateStudio((prev) => ({ ...prev, cards: [...prev.cards, card] }), true);
    },
    [nextCardFrame, provider, model, course?.name, updateStudio],
  );

  // Paste image anywhere in Study Studio to spawn a problem-solving QA card!
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      const files = Array.from(event.clipboardData?.files ?? []).filter((f) => /^image\/(png|jpeg|webp)$/i.test(f.type));
      if (!files.length) return;
      event.preventDefault();
      void prepareImage(files[0]).then((dataUrl) => spawnFreeCard(dataUrl)).catch((err) => setAiStatusMsg(message(err)));
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [spawnFreeCard]);

  const focusAndOpenCard = useCallback(
    (cardId: string) => {
      const target = studioRef.current.cards.find((c) => c.id === cardId);
      if (target?.kind === 'qa') setActiveCardId(cardId);
      updateStudio((prev) => {
        const maxZ = Math.max(1, ...prev.cards.map((c) => c.frame.z));
        return {
          ...prev,
          cards: prev.cards.map((c) =>
            c.id === cardId
              ? { ...c, frame: { ...c.frame, open: true, collapsed: false, z: maxZ + 1 } }
              : c,
          ),
        };
      }, true);
    },
    [updateStudio],
  );

  const locateSource = useCallback(
    (source: StudioSource) => {
      if (source.surface === 'card' && source.parentCardId) {
        focusAndOpenCard(source.parentCardId);
        return;
      }
      if (source.surface === 'web') {
        if (!platform.isDesktop) {
          if (source.url) void platform.openExternal(source.url);
          return;
        }
        const matched = courseDocs.find(
          (d): d is Extract<StudioDocumentRef, { kind: 'web' }> =>
            d.kind === 'web'
            && ((source.resourceId && d.resourceId === source.resourceId)
              || (Boolean(source.url) && d.url === source.url)),
        );
        const targetDoc: Extract<StudioDocumentRef, { kind: 'web' }> | null = matched
          ?? (source.url
            ? {
                kind: 'web',
                resourceId: source.resourceId || `web-src-${encodeURIComponent(source.url).slice(0, 32)}`,
                url: source.url,
                title: source.title,
              }
            : null);
        if (!targetDoc) return;
        setReaderOpen(true);
        const sameWebDoc = activeDoc?.kind === 'web' && activeDoc.resourceId === targetDoc.resourceId;
        if (sameWebDoc) {
          void webHandle.current?.locateSource(source);
        } else {
          dismissPendingMenu(true);
          setPendingWebJump({
            docKey: studioDocKey(targetDoc),
            jump: {
              url: source.url,
              timestampSec: source.timestampSec,
              episode: source.episode,
              quote: source.quote,
              textPrefix: source.textPrefix,
              textSuffix: source.textSuffix,
              scrollY: source.scrollY,
              nonce: Date.now(),
            },
          });
          setActiveDoc(targetDoc);
        }
        return;
      }
      if ((source.surface === 'markdown' || source.surface === 'pdf') && source.rootId && source.path) {
        setReaderOpen(true);
        const sameDoc = activeDoc && activeDoc.kind === source.surface && activeDoc.rootId === source.rootId && activeDoc.path === source.path;
        if (!sameDoc) {
          dismissPendingMenu(true);
          setActiveDoc({
            kind: source.surface,
            rootId: source.rootId,
            path: source.path,
            title: source.title,
            ...(source.page ? { page: source.page } : {}),
          });
        } else if (source.surface === 'pdf' && source.page) {
          pdfHandle.current?.jumpToPage(source.page);
        } else if (source.surface === 'markdown') {
          noteHandle.current?.locateSource(source);
        }
      }
    },
    [activeDoc, courseDocs, focusAndOpenCard, dismissPendingMenu],
  );

  const arrangeCards = useCallback(() => {
    updateStudio((prev) => {
      const canvasW = canvasRef.current?.clientWidth ?? 900;
      const cols = Math.max(1, Math.floor((canvasW - 36) / 440));
      let idx = 0;
      return {
        ...prev,
        viewport: { x: 0, y: 0 },
        cards: prev.cards.map((c) => {
          if (!c.frame.open) return c;
          const col = idx % cols;
          const row = Math.floor(idx / cols);
          idx++;
          return {
            ...c,
            frame: { ...c.frame, x: 24 + col * 436, y: 20 + row * 396, collapsed: false },
          };
        }),
      };
    }, true);
  }, [updateStudio]);

  async function handleConnectAction(action: 'login' | 'key' | 'disconnect') {
    if (action === 'disconnect' && !window.confirm(`断开 ${providerNames[provider]} 连接？`)) return;
    setAiLoading(true);
    setAiStatusMsg('');
    const tab = action === 'login' && !platform.isDesktop ? window.open('about:blank', '_blank') : null;
    if (tab) {
      tab.opener = null;
      tab.document.body.textContent = 'Q 正在打开 ChatGPT 官方授权页…';
    }
    try {
      if (action === 'login') {
        const { url } = await postAi<{ url: string }>('login', { reconsent: connected });
        if (platform.isDesktop) void platform.openExternal(url);
        else if (tab) tab.location.replace(url);
      } else if (action === 'key') {
        await postAi('key', { provider, key: apiKeyDraft });
        setApiKeyDraft('');
      } else {
        await postAi('disconnect', { provider });
        setAccount(undefined);
      }
      setAccountTick((v) => v + 1);
    } catch (err) {
      tab?.close();
      setAiStatusMsg(message(err));
    } finally {
      setAiLoading(false);
    }
  }

  const openCards = useMemo(() => studio.cards.filter((c) => c.frame.open), [studio.cards]);
  const appendTargets = useMemo<AppendCardTarget[]>(() => {
    const qaCards = openCards.filter(
      (c) => c.kind === 'qa' && !(pendingMenu?.source.surface === 'card' && pendingMenu.source.parentCardId === c.id),
    );
    return qaCards
      .slice()
      .sort((a, b) => {
        if (a.id === activeCardId) return -1;
        if (b.id === activeCardId) return 1;
        return b.frame.z - a.frame.z;
      })
      .map((c) => ({ id: c.id, title: c.title, color: c.color }));
  }, [openCards, activeCardId, pendingMenu]);

  const filteredCards = useMemo(() => {
    const q = cardQuery.trim().toLowerCase();
    return studio.cards
      .filter((c) => !q || c.title.toLowerCase().includes(q) || c.source.quote.toLowerCase().includes(q))
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [studio.cards, cardQuery]);

  const activePdfSavedPage = activeDoc?.kind === 'pdf'
    ? (activeDoc.page ?? pdfPositions.find((p) => p.rootId === activeDoc.rootId && p.path === activeDoc.path)?.page ?? 1)
    : 1;

  const activeDocKeyStr = activeDoc ? studioDocKey(activeDoc) : '';
  const askMenuOverlapsWeb = Boolean(
    pendingMenu
      && (pendingMenu.source.surface === 'web'
        || rectsOverlap(pendingMenu.rect, webViewportRect)
        || rectsOverlap(askMenuRect, webViewportRect)),
  );
  const webOccluded = Boolean(appOccluded || popoverOverlapsWeb || askMenuOverlapsWeb);

  useEffect(() => {
    if (pendingWebJump && pendingWebJump.docKey !== activeDocKeyStr) {
      setPendingWebJump(null);
    }
  }, [activeDocKeyStr, pendingWebJump]);

  function handleRequestExit() {
    if (dirtyList.length > 0) {
      const ok = window.confirm(`以下笔记有未保存的草稿：${dirtyList.join('、')}。\n确认放弃未保存修改并返回课程？`);
      if (!ok) return;
    }
    onExit();
  }

  return (
    <div className="studio-shell" aria-label="AI 精读思考画布">
      {/* Top Studio Bar */}
      <header className="studio-topbar">
        <div className="studio-topbar-group">
          <button type="button" className="quiet-button" onClick={handleRequestExit}>
            <ArrowLeft size={15} /> 返回课程
          </button>
          <strong className="studio-heading">
            <Sparkles size={15} aria-hidden="true" />
            {course ? `${course.name} · 精读画布` : '精读画布'}
          </strong>
          <button
            type="button"
            className="quiet-button"
            aria-pressed={dirOpen}
            title="切换资料与卡片目录（按阅读场景记住你的偏好）"
            onClick={() => {
              const next = !dirOpen;
              setDirOpen(next);
              persistUserSceneLayout({ dirOpen: next });
            }}
          >
            {dirOpen ? <PanelLeftClose size={15} /> : <PanelLeftOpen size={15} />}
          </button>
          <button
            type="button"
            className="quiet-button"
            aria-pressed={readerOpen}
            onClick={() => setReaderOpen((v) => !v)}
          >
            <BookOpen size={14} /> {readerOpen ? '隐藏原文' : '显示原文'}
          </button>
        </div>

        <div className="studio-topbar-group">
          <input
            hidden
            ref={imagePicker}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              void prepareImage(file).then((url) => spawnFreeCard(url)).catch((err) => setAiStatusMsg(message(err)));
            }}
          />
          <button type="button" className="quiet-button" onClick={() => imagePicker.current?.click()} title="上传或直接 Ctrl+V 粘贴题目截图">
            <ImagePlus size={14} /> 贴图解题
          </button>
          <button type="button" className="quiet-button" onClick={() => spawnFreeCard()}>
            <Plus size={14} /> 自由问答
          </button>
          <button type="button" className="quiet-button" onClick={arrangeCards} title="自动整齐排列画布卡片">
            <LayoutGrid size={14} /> 整理画布
          </button>
          <div className="studio-pop-anchor">
            <button type="button" className="quiet-button" aria-expanded={tplMenuOpen} onClick={() => { setTplMenuOpen((v) => !v); setAiMenuOpen(false); }}>
              <SlidersHorizontal size={14} /> 模板
            </button>
            {tplMenuOpen && (
              <div ref={tplPopoverRef} className="studio-popover studio-tpl-popover" role="region" aria-label="划词提问模板设置">
                <div className="studio-pop-head">
                  <strong>划词提问模板</strong>
                  <button type="button" className="quiet-button" onClick={() => setTplMenuOpen(false)}>关闭</button>
                </div>
                <div className="studio-tpl-list">
                  {studio.templates.map((tpl) => (
                    <div key={tpl.id} className="studio-tpl-row">
                      <label>
                        <input
                          type="checkbox"
                          checked={tpl.enabled}
                          onChange={(e) =>
                            updateStudio((prev) => ({
                              ...prev,
                              templates: prev.templates.map((t) => (t.id === tpl.id ? { ...t, enabled: e.target.checked } : t)),
                            }), true)
                          }
                        />
                        <span className="studio-ask-dot" style={{ background: tpl.color }} />
                        <span>{tpl.title}</span>
                      </label>
                      {!tpl.builtIn && (
                        <button
                          type="button"
                          aria-label={`删除模板 ${tpl.title}`}
                          onClick={() =>
                            updateStudio((prev) => ({
                              ...prev,
                              templates: prev.templates.filter((t) => t.id !== tpl.id),
                            }), true)
                          }
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
                <form
                  className="studio-tpl-add"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!newTplTitle.trim() || !newTplBody.trim()) return;
                    const created: StudioTemplate = {
                      id: 'tpl-' + crypto.randomUUID().slice(0, 8),
                      title: newTplTitle.trim().slice(0, 40),
                      body: newTplBody.trim().slice(0, 1000),
                      color: newTplColor,
                      kind: 'ask',
                      enabled: true,
                    };
                    updateStudio((prev) => ({ ...prev, templates: [...prev.templates, created] }), true);
                    setNewTplTitle('');
                    setNewTplBody('');
                  }}
                >
                  <div className="studio-tpl-add-row">
                    <input type="color" aria-label="模板颜色" value={newTplColor} onChange={(e) => setNewTplColor(e.target.value)} />
                    <input placeholder="新模板名称（如：举反例）" maxLength={40} value={newTplTitle} onChange={(e) => setNewTplTitle(e.target.value)} />
                  </div>
                  <textarea rows={2} placeholder="提问指令，例如：针对这段结论构造一个边界反例…" value={newTplBody} onChange={(e) => setNewTplBody(e.target.value)} />
                  <button type="submit" className="primary" disabled={!newTplTitle.trim() || !newTplBody.trim()}>添加模板</button>
                </form>
              </div>
            )}
          </div>

          <div className="studio-pop-anchor">
            <button
              type="button"
              className={aiReady ? 'studio-model-pill is-ready' : 'studio-model-pill'}
              aria-expanded={aiMenuOpen}
              onClick={() => { setAiMenuOpen((v) => !v); setTplMenuOpen(false); }}
            >
              <span className="studio-status-dot" />
              <span>{aiReady ? `${providerNames[provider]} · ${model}` : `连接 ${providerNames[provider]}`}</span>
            </button>
            {aiMenuOpen && (
              <div ref={aiPopoverRef} className="studio-popover studio-ai-popover" role="region" aria-label="AI 模型与账号连接">
                <div className="studio-pop-head">
                  <strong>模型与授权</strong>
                  <button type="button" className="quiet-button" onClick={() => setAiMenuOpen(false)}>关闭</button>
                </div>
                <div className="q-providers">
                  {providers.map((p) => (
                    <button key={p} type="button" aria-pressed={provider === p} onClick={() => setProvider(p)}>
                      {providerNames[p]}
                    </button>
                  ))}
                </div>
                {aiReady ? (
                  <>
                    <label className="studio-pop-field">
                      <span>当前模型</span>
                      <select aria-label="精读画布模型" value={model} onChange={(e) => setModel(e.target.value)}>
                        {models.map((m) => <option key={m.slug} value={m.slug}>{m.displayName}</option>)}
                      </select>
                    </label>
                    <button type="button" className="quiet-button" disabled={aiLoading} onClick={() => void handleConnectAction('disconnect')}>
                      断开 {providerNames[provider]}
                    </button>
                  </>
                ) : gpt ? (
                  <div className="studio-pop-connect">
                    <p>通过官方页面授权 ChatGPT 套餐后，划词与框选即可流式推导。</p>
                    <button type="button" className="primary" disabled={aiLoading} onClick={() => void handleConnectAction('login')}>
                      {connected ? '重新授权套餐权限' : 'Sign in with ChatGPT'}
                    </button>
                  </div>
                ) : (
                  <div className="studio-pop-connect">
                    <p>输入 {providerNames[provider]} API 密钥（Windows DPAPI 加密保存于本机）。</p>
                    <input
                      type="password"
                      placeholder="API Key"
                      value={apiKeyDraft}
                      onChange={(e) => setApiKeyDraft(e.target.value)}
                    />
                    <button type="button" className="primary" disabled={aiLoading || !apiKeyDraft.trim()} onClick={() => void handleConnectAction('key')}>
                      加密保存并连接
                    </button>
                  </div>
                )}
                {aiStatusMsg && <small className="error">{aiStatusMsg}</small>}
              </div>
            )}
          </div>

          <span className="studio-save-pill" role="status">
            {saveState === 'saving'
              ? '保存中…'
              : saveState === 'saved'
                ? '画布已加密保存'
                : saveState === 'blocked'
                  ? '只读保护（兼容拦截）'
                  : saveState === 'local-only'
                    ? '本机临时会话'
                    : ''}
          </span>
        </div>
      </header>
      {studioLoadBlocked && (
        <div className="studio-doc-banner is-error" role="alert">
          {studioLoadBlocked}
        </div>
      )}

      {/* Main 3-Zone Workspace: Directory | Reader | Spatial Thinking Canvas */}
      <div className="studio-body">
        {dirOpen && (
          <aside className="studio-sidebar" style={{ width: `${dirWidth}px` }}>
            <div className="studio-sidebar-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={dirTab === 'files'} onClick={() => setDirTab('files')}>
                资料
              </button>
              <button type="button" role="tab" aria-selected={dirTab === 'cards'} onClick={() => setDirTab('cards')}>
                卡片 ({studio.cards.length})
              </button>
            </div>

            {dirTab === 'files' ? (
              <div className="studio-sidebar-scroll">
                {courseDocs.length > 0 && (
                  <section className="studio-dir-section">
                    <div className="studio-dir-label">本课绑定资料</div>
                    {courseDocs.map((doc) => {
                      const key = studioDocKey(doc);
                      const active = activeDocKeyStr === key;
                      const isDirty = Boolean(dirtyNoteTitles[key]);
                      return (
                        <button
                          key={key}
                          type="button"
                          className={`studio-dir-item ${active ? 'is-active' : ''}`}
                          onClick={() => {
                            setPendingMenu(null);
                            setActiveDoc(doc);
                            setReaderOpen(true);
                          }}
                        >
                          {doc.kind === 'web'
                            ? <Globe size={14} />
                            : doc.kind === 'pdf'
                              ? <BookOpen size={14} />
                              : <FileText size={14} />}
                          <span>{doc.title}{isDirty ? ' · 未保存' : ''}</span>
                        </button>
                      );
                    })}
                  </section>
                )}

                {roots.length > 0 && (
                  <section className="studio-dir-section">
                    <div className="studio-dir-label">已授权资料库</div>
                    <div className="studio-root-pills">
                      {roots.map((r) => (
                        <button
                          key={r.id}
                          type="button"
                          aria-pressed={r.id === selectedRootId}
                          onClick={() => setSelectedRootId(r.id)}
                        >
                          <FolderOpen size={12} /> {r.label}
                        </button>
                      ))}
                    </div>
                    <label className="studio-dir-search">
                      <Search size={12} />
                      <input
                        type="search"
                        placeholder="筛选笔记或 PDF…"
                        value={fileQuery}
                        onChange={(e) => setFileQuery(e.target.value)}
                      />
                    </label>
                    {rootLoading && <p className="studio-dir-empty">正在读取目录…</p>}
                    {rootError && <p className="studio-dir-empty error">{rootError}</p>}
                    {!rootLoading && !rootError && (rootListing?.files.length ?? 0) === 0 && (
                      <p className="studio-dir-empty">{fileQuery.trim() ? '没有匹配的文件。' : '该目录下暂无 Markdown 或 PDF 文件。'}</p>
                    )}
                    {!rootLoading && !rootError && renderTreeNode(vaultTree)}
                  </section>
                )}
              </div>
            ) : (
              <div className="studio-sidebar-scroll">
                <label className="studio-dir-search">
                  <Search size={12} />
                  <input
                    type="search"
                    placeholder="搜索问答与便签…"
                    value={cardQuery}
                    onChange={(e) => setCardQuery(e.target.value)}
                  />
                </label>
                {filteredCards.length === 0 && (
                  <p className="studio-dir-empty">在右侧原文划词或框选公式，即可生成独立问答卡片并持久化在这里。</p>
                )}
                {filteredCards.map((card) => (
                  <div key={card.id} className="studio-card-list-row">
                    <button
                      type="button"
                      className="studio-dir-item"
                      onClick={() => {
                        focusAndOpenCard(card.id);
                        locateSource(card.source);
                      }}
                    >
                      <span className="studio-ask-dot" style={{ background: card.color }} />
                      <span className="studio-card-list-text">
                        <strong>{card.title}</strong>
                        <small>{card.source.title}{card.frame.open ? '' : ' · 已隐藏'}</small>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="studio-card-list-del"
                      aria-label={`删除卡片 ${card.title}`}
                      onClick={() => {
                        activeRuns.current.get(card.id)?.abort();
                        updateStudio((prev) => ({ ...prev, cards: prev.cards.filter((c) => c.id !== card.id) }), true);
                      }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div
              className="studio-pane-resizer"
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label="调整资料目录宽度"
              aria-valuenow={dirWidth}
              aria-valuemin={180}
              aria-valuemax={420}
              onKeyDown={(e) => {
                const step = e.shiftKey ? 40 : 16;
                if (e.key === 'ArrowLeft') {
                  e.preventDefault();
                  const next = Math.max(180, dirWidth - step);
                  setDirWidth(next);
                  persistUserSceneLayout({ dirWidth: next });
                } else if (e.key === 'ArrowRight') {
                  e.preventDefault();
                  const next = Math.min(420, dirWidth + step);
                  setDirWidth(next);
                  persistUserSceneLayout({ dirWidth: next });
                }
              }}
              onPointerDown={(e) => {
                e.preventDefault();
                e.currentTarget.setPointerCapture(e.pointerId);
                const startX = e.clientX;
                const startW = dirWidth;
                let latestW = startW;
                const onMove = (me: PointerEvent) => {
                  latestW = Math.round(Math.max(180, Math.min(420, startW + (me.clientX - startX))));
                  setDirWidth(latestW);
                };
                const onUp = () => {
                  window.removeEventListener('pointermove', onMove);
                  window.removeEventListener('pointerup', onUp);
                  window.removeEventListener('pointercancel', onUp);
                  if (latestW !== startW) persistUserSceneLayout({ dirWidth: latestW });
                };
                window.addEventListener('pointermove', onMove);
                window.addEventListener('pointerup', onUp);
                window.addEventListener('pointercancel', onUp);
              }}
            />
          </aside>
        )}

        {readerOpen && (
          <section
            className={`studio-reader-pane ${readerMax ? 'is-maximized' : ''}`}
            style={readerMax ? undefined : { width: `${readerWidth}px` }}
            aria-label="原文精读区"
          >
            <div className="studio-reader-head">
              <strong className="studio-reader-title">{activeDoc ? activeDoc.title : '选择资料开始精读'}</strong>
              <div className="studio-doc-actions">
                {activeDoc?.kind === 'markdown' && (
                  <>
                    <button type="button" className="quiet-button" title="缩小字号" onClick={() => setReaderFontPx((v) => Math.max(12, v - 1))}>A-</button>
                    <button type="button" className="quiet-button" title="放大字号" onClick={() => setReaderFontPx((v) => Math.min(24, v + 1))}>A+</button>
                  </>
                )}
                {activeDoc?.kind === 'web' && !readerMax && (
                  <button
                    type="button"
                    className={videoFocus ? 'quiet-button is-active-toggle' : 'quiet-button'}
                    aria-pressed={videoFocus}
                    title={videoFocus ? '退出视频聚焦，恢复原分栏布局' : '视频聚焦：扩大播放器区域同时保留右侧思考画布（随时可恢复）'}
                    onClick={toggleVideoFocus}
                  >
                    <Focus size={14} /> {videoFocus ? '退出聚焦' : '视频聚焦'}
                  </button>
                )}
                <button
                  type="button"
                  className="quiet-button"
                  aria-label={readerMax ? '还原阅读区' : '最大化阅读区'}
                  onClick={() => {
                    if (videoFocus) exitVideoFocus(false);
                    setReaderMax((v) => !v);
                  }}
                >
                  {readerMax ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                </button>
              </div>
            </div>

            {activeDoc ? (
              activeDoc.kind === 'markdown' ? (
                <StudioNotePane
                  key={activeDocKeyStr}
                  location={{ rootId: activeDoc.rootId, path: activeDoc.path }}
                  title={activeDoc.title}
                  cards={studio.cards}
                  fontPx={readerFontPx}
                  handleRef={noteHandle}
                  sessionState={noteSessionsRef.current.get(activeDocKeyStr)}
                  onSessionChange={(snap) => {
                    noteSessionsRef.current.set(activeDocKeyStr, snap);
                    setDirtyNoteTitles((prev) => {
                      const had = activeDocKeyStr in prev;
                      if (snap.dirty && prev[activeDocKeyStr] === snap.title) return prev;
                      if (!snap.dirty && !had) return prev;
                      const next = { ...prev };
                      if (snap.dirty) next[activeDocKeyStr] = snap.title;
                      else delete next[activeDocKeyStr];
                      return next;
                    });
                  }}
                  onSelectAsk={(payload) => setPendingMenu(payload)}
                  onOpenCard={focusAndOpenCard}
                  onHoverPreview={setHoverPreview}
                />
              ) : activeDoc.kind === 'pdf' ? (
                <StudioPdfPane
                  key={activeDocKeyStr}
                  location={{ rootId: activeDoc.rootId, path: activeDoc.path }}
                  title={activeDoc.title}
                  initialPage={activePdfSavedPage}
                  cards={studio.cards}
                  handleRef={pdfHandle}
                  sessionState={pdfSessionsRef.current.get(activeDocKeyStr)}
                  onSessionChange={(snap) => {
                    pdfSessionsRef.current.set(activeDocKeyStr, snap);
                  }}
                  onRememberPage={(p) => onRememberPdf?.(activeDoc.rootId, activeDoc.path, p)}
                  onSelectAsk={(payload) => setPendingMenu(payload)}
                  onOpenCard={focusAndOpenCard}
                  onHoverPreview={setHoverPreview}
                />
              ) : (
                <StudioWebPane
                  key={activeDocKeyStr}
                  viewKey={`${courseKey}:${activeDoc.resourceId}`}
                  resourceId={activeDoc.resourceId}
                  url={activeDoc.url}
                  title={activeDoc.title}
                  layoutKey={`${dirOpen}:${dirWidth}:${readerWidth}:${readerMax}`}
                  sessionState={webSessionsRef.current.get(activeDocKeyStr)}
                  initialJump={pendingWebJump && pendingWebJump.docKey === activeDocKeyStr ? pendingWebJump.jump : null}
                  occluded={webOccluded}
                  handleRef={webHandle}
                  onSessionChange={(snap) => {
                    webSessionsRef.current.set(activeDocKeyStr, snap);
                  }}
                  onViewportRectChange={setWebViewportRect}
                  onSelectAsk={(payload) => setPendingMenu(payload)}
                  onDismissMenu={() => dismissPendingMenu(true)}
                />
              )
            ) : (
              <div className="studio-empty-reader">
                <BookOpen size={30} />
                <h3>从这里进入深度阅读与画布推导</h3>
                <p>在左侧选择任意 Markdown 笔记或 PDF 教材；如果题目在网页或外部文档里，直接按 <kbd>Ctrl+V</kbd> 粘贴截图或点上方「贴图解题」立即在右侧画布展开解题卡片。</p>
                <div className="studio-empty-actions">
                  <button type="button" className="primary" onClick={() => imagePicker.current?.click()}>
                    <ImagePlus size={15} /> 上传题目截图开卡
                  </button>
                  <button type="button" className="quiet-button" onClick={() => spawnFreeCard()}>
                    <Plus size={15} /> 新建自由问答卡片
                  </button>
                </div>
              </div>
            )}

            {!readerMax && (
              <div
                className="studio-pane-resizer"
                role="separator"
                tabIndex={0}
                aria-orientation="vertical"
                aria-label="调整原文阅读区宽度（双击恢复当前场景默认宽度）"
                title="拖动调整宽度，双击恢复当前场景默认布局"
                aria-valuenow={readerWidth}
                aria-valuemin={300}
                aria-valuemax={Math.max(400, (typeof window !== 'undefined' ? window.innerWidth : 1380) - 280)}
                onDoubleClick={() => resetSceneLayoutToDefault()}
                onKeyDown={(e) => {
                  const maxW = Math.max(360, window.innerWidth - (dirOpen ? dirWidth : 0) - 280);
                  const step = e.shiftKey ? 48 : 20;
                  if (e.key === 'ArrowLeft') {
                    e.preventDefault();
                    const next = Math.max(300, readerWidth - step);
                    setReaderWidth(next);
                    persistUserSceneLayout({ readerWidth: next });
                  } else if (e.key === 'ArrowRight') {
                    e.preventDefault();
                    const next = Math.min(maxW, readerWidth + step);
                    setReaderWidth(next);
                    persistUserSceneLayout({ readerWidth: next });
                  }
                }}
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  const startX = e.clientX;
                  const startW = readerWidth;
                  const maxW = Math.max(360, window.innerWidth - (dirOpen ? dirWidth : 0) - 280);
                  let latestW = startW;
                  const onMove = (me: PointerEvent) => {
                    latestW = Math.round(Math.max(300, Math.min(maxW, startW + (me.clientX - startX))));
                    setReaderWidth(latestW);
                  };
                  const onUp = () => {
                    window.removeEventListener('pointermove', onMove);
                    window.removeEventListener('pointerup', onUp);
                    window.removeEventListener('pointercancel', onUp);
                    if (latestW !== startW) persistUserSceneLayout({ readerWidth: latestW });
                  };
                  window.addEventListener('pointermove', onMove);
                  window.addEventListener('pointerup', onUp);
                  window.addEventListener('pointercancel', onUp);
                }}
              />
            )}
          </section>
        )}

        {/* Right Infinite Panable Spatial Thinking Canvas */}
        {!readerMax && (
          <div
            ref={canvasRef}
            className="studio-canvas"
            aria-label="AI 思考画布"
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              if ((event.target as HTMLElement).closest('.studio-window, button, input, textarea, a')) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              panDrag.current = {
                sx: event.clientX,
                sy: event.clientY,
                vx: studio.viewport.x,
                vy: studio.viewport.y,
                id: event.pointerId,
              };
            }}
            onPointerMove={(event) => {
              const drag = panDrag.current;
              if (!drag || drag.id !== event.pointerId) return;
              setStudio((prev) => ({
                ...prev,
                viewport: {
                  x: Math.round(drag.vx + (event.clientX - drag.sx)),
                  y: Math.round(drag.vy + (event.clientY - drag.sy)),
                },
              }));
            }}
            onPointerUp={(event) => {
              const drag = panDrag.current;
              if (!drag || drag.id !== event.pointerId) return;
              panDrag.current = null;
              persistStudio(studioRef.current, false);
            }}
            onPointerCancel={() => { panDrag.current = null; }}
          >
            <div
              className="studio-canvas-grid"
              style={{ backgroundPosition: `${studio.viewport.x}px ${studio.viewport.y}px` }}
            />

            {openCards.length === 0 && (
              <div className="studio-canvas-guide">
                <Sparkles size={24} />
                <h3>思考画布 · 边读边问，卡片化沉淀</h3>
                <ol>
                  <li>在左侧笔记或 PDF 中<strong>划选文字/公式</strong>，或用<strong>框选提问</strong>截取图表</li>
                  <li>在弹出模板中选择<strong>解题推导 / 概念含义 / 为什么成立 / 苏格拉底引导 / 划词便签</strong></li>
                  <li>原文自动保留<strong>彩色高亮锚点</strong>（悬停预览回答，点击唤出卡片），且可在 AI 回答内<strong>继续划词追问</strong>派生子卡片</li>
                </ol>
              </div>
            )}

            <div
              className="studio-canvas-scene"
              style={{ transform: `translate(${studio.viewport.x}px, ${studio.viewport.y}px)` }}
            >
              {openCards.map((card) => {
                const children = studio.cards.filter((c) => c.source.surface === 'card' && c.source.parentCardId === card.id);
                const onFrameChange = (patch: Partial<StudioFrame>) => {
                  setStudio((prev) => ({
                    ...prev,
                    cards: prev.cards.map((c) => (c.id === card.id ? { ...c, frame: { ...c.frame, ...patch } } : c)),
                  }));
                };
                const onFocus = () => {
                  if (card.kind === 'qa') setActiveCardId(card.id);
                  setStudio((prev) => {
                    const maxZ = Math.max(1, ...prev.cards.map((c) => c.frame.z));
                    if (card.frame.z >= maxZ) return prev;
                    return {
                      ...prev,
                      cards: prev.cards.map((c) => (c.id === card.id ? { ...c, frame: { ...c.frame, z: maxZ + 1 } } : c)),
                    };
                  });
                };
                const onToggleCollapse = () =>
                  updateStudio((prev) => ({
                    ...prev,
                    cards: prev.cards.map((c) => (c.id === card.id ? { ...c, frame: { ...c.frame, collapsed: !c.frame.collapsed } } : c)),
                  }), true);
                const onClose = () =>
                  updateStudio((prev) => ({
                    ...prev,
                    cards: prev.cards.map((c) => (c.id === card.id ? { ...c, frame: { ...c.frame, open: false } } : c)),
                  }), true);
                const onDelete = () => {
                  activeRuns.current.get(card.id)?.abort();
                  setImageByCard((prev) => {
                    if (!(card.id in prev)) return prev;
                    const next = { ...prev };
                    delete next[card.id];
                    return next;
                  });
                  setStagedQuoteByCard((prev) => {
                    if (!(card.id in prev)) return prev;
                    const next = { ...prev };
                    delete next[card.id];
                    return next;
                  });
                  setStagedSourceByCard((prev) => {
                    if (!(card.id in prev)) return prev;
                    const next = { ...prev };
                    delete next[card.id];
                    return next;
                  });
                  updateStudio((prev) => ({ ...prev, cards: prev.cards.filter((c) => c.id !== card.id) }), true);
                };
                const handleReviewCard = onAddAnchor
                  ? (kind: 'review' | 'mistake', targetCard: StudioCard) => {
                      const src = targetCard.source;
                      if ((src.surface === 'markdown' || src.surface === 'pdf') && src.rootId && src.path) {
                        void onAddAnchor(kind, targetCard.title.slice(0, 240), {
                          kind: src.surface,
                          location: { rootId: src.rootId, path: src.path },
                          title: src.title.slice(0, 160),
                          ...(src.page ? { page: src.page } : {}),
                          ...(src.heading ? { heading: src.heading } : {}),
                          ...(src.quote ? { excerpt: src.quote.slice(0, 220) } : {}),
                        });
                      }
                    }
                  : undefined;

                if (card.kind === 'note') {
                  return (
                    <NoteCardWindow
                      key={card.id}
                      card={card}
                      onFocus={onFocus}
                      onFrameChange={onFrameChange}
                      onCommit={() => persistStudio(studioRef.current, false)}
                      onToggleCollapse={onToggleCollapse}
                      onClose={onClose}
                      onDelete={onDelete}
                      onLocateSource={locateSource}
                      onAddReview={handleReviewCard}
                      onChangeText={(text, persist) => {
                        setStudio((prev) => {
                          const next = {
                            ...prev,
                            cards: prev.cards.map((c) => (c.id === card.id ? { ...c, noteText: text, updatedAt: Date.now() } : c)),
                          };
                          studioRef.current = next;
                          if (persist) persistStudio(next, true);
                          return next;
                        });
                      }}
                    />
                  );
                }

                return (
                  <QaCardWindow
                    key={card.id}
                    card={card}
                    childCards={children}
                    streaming={card.id in streamingByCard}
                    streamingText={streamingByCard[card.id]}
                    errorText={errorByCard[card.id]}
                    pendingImage={imageByCard[card.id]}
                    stagedContext={stagedQuoteByCard[card.id]}
                    composerFocusTick={composerFocusTickByCard[card.id]}
                    canAppendNote={activeDoc?.kind === 'markdown' && Boolean(noteHandle.current?.canWrite())}
                    canSend={aiReady}
                    onFocus={onFocus}
                    onFrameChange={onFrameChange}
                    onCommit={() => persistStudio(studioRef.current, false)}
                    onToggleCollapse={onToggleCollapse}
                    onClose={onClose}
                    onDelete={onDelete}
                    onClearPendingImage={() => {
                      setImageByCard((prev) => {
                        const next = { ...prev };
                        delete next[card.id];
                        return next;
                      });
                      if (!stagedQuoteByCard[card.id]) {
                        setStagedSourceByCard((prev) => {
                          if (!(card.id in prev)) return prev;
                          const next = { ...prev };
                          delete next[card.id];
                          return next;
                        });
                      }
                    }}
                    onClearStagedContext={() => {
                      setStagedQuoteByCard((prev) => {
                        const next = { ...prev };
                        delete next[card.id];
                        return next;
                      });
                      if (!imageByCard[card.id]) {
                        setStagedSourceByCard((prev) => {
                          if (!(card.id in prev)) return prev;
                          const next = { ...prev };
                          delete next[card.id];
                          return next;
                        });
                      }
                    }}
                    onSelectAsk={(payload) => setPendingMenu(payload)}
                    onOpenCard={focusAndOpenCard}
                    onLocateSource={locateSource}
                    onHoverPreview={setHoverPreview}
                    onAppendNote={(md) => noteHandle.current?.appendMarkdown(md)}
                    onAddReview={handleReviewCard}
                    onStop={() => activeRuns.current.get(card.id)?.abort()}
                    onSendFollowUp={(question) => {
                      const img = imageByCard[card.id];
                      const staged = stagedQuoteByCard[card.id];
                      const stagedSrc = staged?.source ?? stagedSourceByCard[card.id];
                      if (staged) {
                        setStagedQuoteByCard((prev) => {
                          const next = { ...prev };
                          delete next[card.id];
                          return next;
                        });
                      }
                      if (stagedSrc) {
                        setStagedSourceByCard((prev) => {
                          if (!(card.id in prev)) return prev;
                          const next = { ...prev };
                          delete next[card.id];
                          return next;
                        });
                      }
                      const userTurn = staged
                        ? buildFollowUpWithStagedContext(question, staged)
                        : card.messages.length === 0 && card.source.quote && card.source.surface !== 'free'
                          ? buildTemplatePrompt(
                              { id: 'custom', title: '自定义提问', body: question, color: card.color, kind: 'custom', enabled: true },
                              card.source,
                              question,
                            )
                          : question;
                      const nextMessages: StudioCard['messages'] = [...card.messages, { role: 'user', content: userTurn }];
                      setActiveCardId(card.id);
                      updateStudio((prev) => ({
                        ...prev,
                        cards: prev.cards.map((c) =>
                          c.id === card.id
                            ? {
                                ...c,
                                messages: nextMessages,
                                ...(stagedSrc ? { extraSources: appendExtraSource(c, stagedSrc) } : {}),
                                updatedAt: Date.now(),
                              }
                            : c,
                        ),
                      }), true);
                      void runCardStream(card.id, nextMessages, img);
                    }}
                  />
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Color-coded Ask Template Menu */}
      {pendingMenu && (
        <AskTemplateMenu
          rect={pendingMenu.rect}
          templates={studio.templates}
          label={
            pendingMenu.image
              ? (pendingMenu.source.surface === 'web'
                  ? `${pendingMenu.source.quote} · 选择提问模板`
                  : '已框选区域 · 选择提问模板')
              : `已选 ${pendingMenu.source.quote.length} 字 · 选择模板`
          }
          appendTargets={appendTargets}
          defaultAppendCardId={activeCardId}
          onPick={handlePickTemplate}
          onAppendToCard={appendTargets.length > 0 ? handleAppendToCard : undefined}
          onMenuRectChange={setAskMenuRect}
          onReview={
            onAddAnchor && (pendingMenu.source.surface === 'markdown' || pendingMenu.source.surface === 'pdf') && pendingMenu.source.rootId && pendingMenu.source.path
              ? () => {
                  const s = pendingMenu.source;
                  void onAddAnchor('review', (s.quote || s.title).slice(0, 240), {
                    kind: s.surface as 'markdown' | 'pdf',
                    location: { rootId: s.rootId!, path: s.path! },
                    title: s.title.slice(0, 160),
                    ...(s.page ? { page: s.page } : {}),
                    ...(s.heading ? { heading: s.heading } : {}),
                    ...(s.quote ? { excerpt: s.quote.slice(0, 220) } : {}),
                  });
                  dismissPendingMenu(false);
                }
              : undefined
          }
          onMistake={
            onAddAnchor && (pendingMenu.source.surface === 'markdown' || pendingMenu.source.surface === 'pdf') && pendingMenu.source.rootId && pendingMenu.source.path
              ? () => {
                  const s = pendingMenu.source;
                  void onAddAnchor('mistake', (s.quote || s.title).slice(0, 240), {
                    kind: s.surface as 'markdown' | 'pdf',
                    location: { rootId: s.rootId!, path: s.path! },
                    title: s.title.slice(0, 160),
                    ...(s.page ? { page: s.page } : {}),
                    ...(s.heading ? { heading: s.heading } : {}),
                    ...(s.quote ? { excerpt: s.quote.slice(0, 220) } : {}),
                  });
                  dismissPendingMenu(false);
                }
              : undefined
          }
          onCopy={
            pendingMenu.source.quote
              ? () => {
                  void navigator.clipboard.writeText(pendingMenu.source.quote).catch(() => {});
                  dismissPendingMenu(false);
                }
              : undefined
          }
          onClose={() => dismissPendingMenu(true)}
        />
      )}

      {/* Hover Answer Preview Tooltip over Document/Card Highlights */}
      {hoverPreview && (
        <div
          className="studio-hover-preview"
          style={{
            left: `${Math.min(window.innerWidth - 320, Math.max(12, hoverPreview.x + 14))}px`,
            top: `${Math.min(window.innerHeight - 160, Math.max(12, hoverPreview.y + 14))}px`,
          }}
        >
          {hoverPreview.text}
        </div>
      )}
    </div>
  );
}
