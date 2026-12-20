import { studioWrites } from './studioWrites.ts';
import { StudioSidebar } from './StudioSidebar.tsx';
import { StudioPaneResizer } from './StudioPaneResizer.tsx';
import { useStudioPersistence } from './useStudioPersistence.ts';
import { createStudioSession, type StudioSession } from './studioSession.ts';
import { StudioTemplateMenu } from './StudioTemplateMenu.tsx';
import { StudioConnectionMenu, useStudioConnection } from './StudioConnectionMenu.tsx';
import { useCardStreams } from './useCardStreams.ts';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft,
  BookOpen,
  Focus,
  ImagePlus,
  LayoutGrid,
  Maximize2,
  Minimize2,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Sparkles,
} from 'lucide-react';
import { reviewAnchorFor, type ReviewAnchor, appendExtraSource, buildStagedLabel, studioDocKey, type StudioDocumentRef } from './studioDocuments.ts';
import type { RootGrant } from '../../../shared/files.ts';
import { StudioCanvas } from './StudioCanvas.tsx';
import {
  buildCanvasEdges,
  computeInitialClusterLayout,
  computeSideSnap,
  type SnapGuideState,
} from './canvasLayout.ts';
import {
  buildFollowUpWithStagedContext,
  buildTemplatePrompt,
  defaultStudioState,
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
import { useStudioLayout } from './useStudioLayout.ts';
import { isolateCard } from './CardBoundary.tsx';
import { NoteCardWindow as NoteCard } from './NoteCardWindow.tsx';
import { QaCardWindow as QaCard, type StagedFollowUpContext } from './QaCardWindow.tsx';
import { useWebOcclusion } from './useWebOcclusion.ts';
import type { NoteSessionSnapshot, StudioNoteHandle } from './StudioNotePane.tsx';
import type { PdfSessionSnapshot, StudioPdfHandle } from './StudioPdfPane.tsx';
import {
  StudioWebPane,
  type PendingWebJump,
  type StudioWebHandle,
  type WebSessionSnapshot,
} from './StudioWebPane.tsx';
import './studio.css';


const StudioPdfPane = lazy(() => import('./StudioPdfPane.tsx').then(m => ({default:m.StudioPdfPane})));
const StudioNotePane = lazy(() => import('./StudioNotePane.tsx').then(m => ({default:m.StudioNotePane})));
const QaCardWindow = isolateCard(QaCard);
const NoteCardWindow = isolateCard(NoteCard);
const noChildren: StudioCard[] = [];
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
  onAddAnchor?: (kind: 'review' | 'mistake', itemTitle: string, anchor?: ReviewAnchor) => Promise<boolean>;
  onOpenQuickJump?: () => void;
  onDirtyNotesChange?: (dirtyTitles: string[]) => void;
  onExit: () => void;
}) {
  const [loadedKey, setLoadedKey] = useState('');
  const [courseSwitchAttempt, setCourseSwitchAttempt] = useState(0);
  const loadedKeyRef = useRef(loadedKey);
  loadedKeyRef.current = loadedKey;
  const courseKey = sanitizeCourseKey(course?.id ?? 'global');
  const sessionRef = useRef<StudioSession | null>(null);
  if (!sessionRef.current) sessionRef.current = createStudioSession(courseKey);
  const session = sessionRef.current;
  const {
    studio, setStudio, studioRef, saveError, setSaveError, saveState, setSaveState, studioLoadBlocked, setStudioLoadBlocked,
    persistStudio, updateStudio, flushPendingSave,
  } = useStudioPersistence(courseKey, session);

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
  }, [course]);

  const [activeDoc, setActiveDoc] = useState<StudioDocumentRef | undefined>(() => initialDoc ?? courseDocs[0]);

  const layout = useStudioLayout(initialDoc ?? courseDocs[0], activeDoc);
  const {
    dirOpen, setDirOpen,
    dirWidth, readerOpen, setReaderOpen,
    readerMax, setReaderMax, videoFocus, canvasHiddenInFocus,
    setCanvasHiddenInFocus, readerWidth, setReaderWidth, readerFontPx,
    setReaderFontPx, exitVideoFocus, toggleVideoFocus, persistUserSceneLayout,
    resetSceneLayoutToDefault,
  } = layout;

  // Per-course in-session reading state caches (Markdown draft/scroll, PDF page/zoom/scroll, Web url/time)
  const qaDrafts = useRef(new Map<string, string>());
  const [lastHiddenId, setLastHiddenId] = useState('');
  const noteSessionsRef = useRef(new Map<string, NoteSessionSnapshot>());
  const pdfSessionsRef = useRef(new Map<string, PdfSessionSnapshot>());
  const webSessionsRef = useRef(new Map<string, WebSessionSnapshot>());
  const [dirtyNoteTitles, setDirtyNoteTitles] = useState<Record<string, string>>({});

  const [webViewportRect, setWebViewportRect] = useState<DOMRect | null>(null);
  const tplPopoverRef = useRef<HTMLDivElement>(null);
  const aiPopoverRef = useRef<HTMLDivElement>(null);
  const {
    occluded: webOccluded,
    setModal: setWebModal,
    setRect: setWebRect,
    registerPopover: registerWebPopover,
    clearByPrefix: clearWebOverlaysByPrefix,
  } = useWebOcclusion(webViewportRect, [readerWidth, readerMax, dirWidth]);

  const connection = useStudioConnection();
  const { provider, model, aiReady, setAiStatusMsg } = connection;
  const [aiMenuOpen, setAiMenuOpen] = useState(false);
  const [tplMenuOpen, setTplMenuOpen] = useState(false);
  // Ask menu, hover preview, streaming runs, ephemeral images & minimal append-to-card state
  const [pendingMenu, setPendingMenu] = useState<{
    rect: DOMRect;
    source: StudioSource;
    image?: string;
    fromWebCrop?: boolean;
  } | null>(null);
  const [hoverPreview, setHoverPreview] = useState<{ text: string; x: number; y: number } | null>(null);
  const [anchorOrderMap, setAnchorOrderMap] = useState<Record<string, number>>({});
  const [closeExpandedTick, setCloseExpandedTick] = useState(0);
  const [snapGuide, setSnapGuide] = useState<SnapGuideState | null>(null);
  const lastSnapGuideKeyRef = useRef('');
  const {
    streamingByCard, errorByCard, imageByCard, setImageByCard, runCardStream, stopCardStream, abortAllStreams, resetStreams,
  } = useCardStreams({ provider, model, reasoningEffort: connection.reasoning.effort, aiReady, session, updateStudio, setAiMenuOpen });
  const [stagedQuoteByCard, setStagedQuoteByCard] = useState<Record<string, StagedFollowUpContext>>({});
  const [stagedSourceByCard, setStagedSourceByCard] = useState<Record<string, StudioSource>>({});
  const [activeCardId, setActiveCardId] = useState<string>('');
  const [composerFocusTickByCard, setComposerFocusTickByCard] = useState<Record<string, number>>({});
  const [pendingWebJump, setPendingWebJump] = useState<{ docKey: string; jump: PendingWebJump } | null>(null);
  const noteHandle = useRef<StudioNoteHandle>(null);
  const pdfHandle = useRef<StudioPdfHandle>(null);
  const webHandle = useRef<StudioWebHandle>(null);
  const imagePicker = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);

  const dirtyList = useMemo(() => Object.values(dirtyNoteTitles), [dirtyNoteTitles]);
  useBeforeUnloadWarning(dirtyList.length > 0 || Boolean(saveError));
  useEffect(() => {
    onDirtyNotesChange?.(dirtyList);
  }, [dirtyList, onDirtyNotesChange]);
  useEffect(() => () => { onDirtyNotesChange?.([]); }, [onDirtyNotesChange]);

  // Sync activeDoc when initialDoc explicitly changes (e.g. opened from CoursePage / modal reader)
  const initialDocKey = initialDoc ? studioDocKey(initialDoc) : '';
  useEffect(() => {
    if (initialDoc) {
      setActiveDoc(initialDoc);
      setReaderOpen(true);
      setPendingMenu(null);
      setWebRect('ask-menu', null);
    }
  }, [initialDocKey, setWebRect]);

  // The session belongs to this mounted component. Revive only replays StrictMode effect setup.
  useEffect(() => {
    session.revive();
    return () => {
      void flushPendingSave().catch(() => undefined);
      session.dispose();
      abortAllStreams();
      void platform.studyWeb?.releaseAll().catch(() => undefined);
    };
  }, [session, flushPendingSave, abortAllStreams]);

  // Load DPAPI-encrypted studio state through the single course-session boundary.
  useEffect(() => {
    let active = true;
    void session.switchTo(courseKey, { flush: flushPendingSave, abort: resetStreams }).then((result) => {
      if (!active || result === 'superseded') return;
      if (result === 'resumed' && (isPagesDemo || loadedKeyRef.current === courseKey)) return;

      const loadToken = session.capture();
      if (loadToken.courseKey !== courseKey || !session.accepts(loadToken)) return;
      if (result === 'switched') {
        qaDrafts.current.clear();
        setLastHiddenId('');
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
        setWebRect('ask-menu', null);
        clearWebOverlaysByPrefix('expanded:');
        setHoverPreview(null);
        void platform.studyWeb?.releaseAll().catch(() => undefined);
        setStudio(defaultStudioState(courseKey));
        setActiveDoc(initialDoc ?? courseDocs[0]);
      }

      if (result !== 'resumed') {
        setSaveError('');
        setStudioLoadBlocked('');
      }
      if (isPagesDemo) {
        setStudio(defaultStudioState(courseKey));
        setSaveState('local-only');
        return;
      }
      setLoadedKey('');
      void Promise.resolve(studioWrites.pending(courseKey)).then(() =>
        api<StudioState>('/api/studio/load', 'POST', { courseId: courseKey })).then(
        (loaded) => {
          if (!active || !session.accepts(loadToken)) return;
          setStudio((prev) => {
            if (prev.courseId !== courseKey || prev.cards.length === 0) return loaded;
            const loadedIds = new Set(loaded.cards.map((c) => c.id));
            const extra = prev.cards.filter((c) => !loadedIds.has(c.id));
            return extra.length > 0 ? { ...loaded, cards: [...loaded.cards, ...extra] } : loaded;
          });
          setLoadedKey(courseKey);
          setSaveState('saved');
        },
        (err) => {
          if (!active || !session.accepts(loadToken)) return;
          // Non-destructive guard: NEVER silently reset to empty and overwrite an incompatible/unreadable file!
          setStudio(defaultStudioState(courseKey));
          setStudioLoadBlocked(message(err));
          setSaveState('blocked');
        },
      );
    }, (err) => {
      if (!active) return;
      // The session remains on the old course and retains its drafts/images/cards for retry.
      setSaveError(message(err));
    });
    return () => { active = false; };
  }, [courseKey, courseSwitchAttempt, session, flushPendingSave, resetStreams, setWebRect, clearWebOverlaysByPrefix]);

  // Ensure initial fallback doc is selected on first mount if activeDoc is unset
  useEffect(() => {
    if (!activeDoc && courseDocs.length > 0) {
      setActiveDoc(courseDocs[0]);
    }
  }, [activeDoc, courseDocs]);

  const dismissPendingMenu = useCallback((cancelled: boolean) => {
    setPendingMenu((prev) => {
      if (prev?.fromWebCrop) {
        void webHandle.current?.finishCrop(cancelled);
      }
      return null;
    });
    setWebRect('ask-menu', null);
  }, [setWebRect]);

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

  useLayoutEffect(() => {
    setWebModal('app', appOccluded);
  }, [appOccluded, setWebModal]);

  useLayoutEffect(() => {
    registerWebPopover('tpl-popover', tplMenuOpen, tplPopoverRef);
    registerWebPopover('ai-popover', aiMenuOpen, aiPopoverRef);
  }, [tplMenuOpen, aiMenuOpen, registerWebPopover]);

  // Spawn coordinates on the spatial canvas
  const revealInList = useCallback((id: string) => {
    requestAnimationFrame(() => {
      const scene = canvasRef.current?.querySelector<HTMLElement>('.studio-canvas-scene');
      const card = scene?.querySelector<HTMLElement>(`[data-studio-card="${CSS.escape(id)}"]`);
      if (scene?.closest('.is-stacked') && card) scene.scrollTop = card.offsetTop - 10;
    });
  }, []);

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

  // Create a card from AskTemplateMenu (on Markdown, PDF, Web, Video crop, or recursively inside another QA card!)
  const handlePickTemplate = useCallback(
    (template: StudioTemplate) => {
      if (!pendingMenu) return;
      const { source, image, fromWebCrop } = pendingMenu;
      setPendingMenu(null);
      setWebRect('ask-menu', null);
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
        revealInList(id);
      }
      if (source.surface === 'card') {
        setCloseExpandedTick((n) => n + 1);
      }
      updateStudio((prev) => ({ ...prev, cards: [...prev.cards, newCard] }), true);

      if (promptText) {
        void runCardStream(id, initialMessages, image);
      }
    },
    [pendingMenu, nextCardFrame, provider, model, updateStudio, runCardStream, revealInList, setWebRect],
  );

  // Minimal append-to-existing-card flow: reuses ephemeral pendingImage & follow-up composer without auto-sending
  const handleAppendToCard = useCallback(
    (targetCardId: string) => {
      if (!pendingMenu) return;
      const { source, image, fromWebCrop } = pendingMenu;
      setPendingMenu(null);
      setWebRect('ask-menu', null);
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
      revealInList(targetCardId);
      if (source.surface === 'card') {
        setCloseExpandedTick((n) => n + 1);
      }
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
    [pendingMenu, updateStudio, revealInList, setWebRect],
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
      revealInList(id);
      updateStudio((prev) => ({ ...prev, cards: [...prev.cards, card] }), true);
    },
    [nextCardFrame, provider, model, course?.name, updateStudio, revealInList],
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
      setLastHiddenId((id) => id === cardId ? '' : id);
      revealInList(cardId);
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
    [updateStudio, revealInList],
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
              rect: source.rect,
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
    setSnapGuide(null);
    lastSnapGuideKeyRef.current = '';
    updateStudio((prev) => {
      const canvasW = canvasRef.current?.clientWidth ?? 900;
      const edges = buildCanvasEdges(prev.cards, prev.edges);
      return {
        ...prev,
        viewport: { x: 0, y: 0 },
        cards: computeInitialClusterLayout(prev.cards, canvasW, edges),
      };
    }, true);
  }, [updateStudio]);

  const resolveDragPosition = useCallback((cardId: string, raw: { x: number; y: number }, frame: StudioFrame) => {
    const canvasEl = canvasRef.current;
    const canvasW = canvasEl?.clientWidth ?? 0;
    const canvasH = canvasEl?.clientHeight ?? 0;
    const currentStudio = studioRef.current;
    const snapped = computeSideSnap({
      rawX: raw.x,
      rawY: raw.y,
      cardId,
      cardW: frame.w,
      cardH: frame.h,
      collapsed: frame.collapsed,
      canvasW,
      canvasH,
      viewport: currentStudio.viewport,
      siblings: currentStudio.cards,
    });
    const key = snapped.guide
      ? `${snapped.guide.dockSide ?? ''}|${snapped.guide.verticalX ?? ''}|${snapped.guide.horizontalY ?? ''}`
      : '';
    if (key !== lastSnapGuideKeyRef.current) {
      lastSnapGuideKeyRef.current = key;
      setSnapGuide(snapped.guide);
    }
    return snapped;
  }, []);

  const clearSnapGuide = useCallback(() => {
    if (!lastSnapGuideKeyRef.current) return;
    lastSnapGuideKeyRef.current = '';
    setSnapGuide(null);
  }, []);

  const prevChildrenRef = useRef(new Map<string, StudioCard[]>());
  const { byId, byParent } = useMemo(() => {
    const byId = new Map<string, StudioCard>();
    const byParent = new Map<string, StudioCard[]>();
    for (const card of studio.cards) {
      byId.set(card.id, card);
      const parent = card.source.surface === 'card' && card.source.parentCardId;
      if (!parent) continue;
      const children = byParent.get(parent) ?? [];
      children.push(card);
      byParent.set(parent, children);
    }
    // Dragging rebuilds studio.cards every frame; reuse unchanged child arrays so
    // memoized parent cards skip re-rendering and highlight DOM rebuilds.
    const prev = prevChildrenRef.current;
    for (const [parent, children] of byParent) {
      const old = prev.get(parent);
      if (old && old.length === children.length && old.every((c, i) => c === children[i])) {
        byParent.set(parent, old);
      }
    }
    prevChildrenRef.current = byParent;
    return { byId, byParent };
  }, [studio.cards]);
  const hiddenCandidate = byId.get(lastHiddenId);
  const lastHidden = hiddenCandidate?.frame.open ? undefined : hiddenCandidate;
  useEffect(() => {
    if (!lastHiddenId) return;
    const timer = window.setTimeout(() => setLastHiddenId(''), 8000);
    return () => window.clearTimeout(timer);
  }, [lastHiddenId]);

  const deleteCard = (id: string) => {
    const card = byId.get(id);
    if (!card || !window.confirm(`删除「${card.title}」？内容和对应高亮将一并删除，无法撤销。`)) return;
    stopCardStream(id);
    qaDrafts.current.delete(id);
    setImageByCard(({ [id]: removed, ...rest }) => rest);
    setStagedQuoteByCard(({ [id]: removed, ...rest }) => rest);
    setStagedSourceByCard(({ [id]: removed, ...rest }) => rest);
    updateStudio((prev) => ({ ...prev, cards: prev.cards.filter((c) => c.id !== id) }), true);
  };

  const openCards = useMemo(() => studio.cards.filter((c) => c.frame.open), [studio.cards]);
  const canvasEdges = useMemo(() => buildCanvasEdges(openCards, studio.edges), [openCards, studio.edges]);
  const frontZ = useMemo(() => openCards.reduce((z, card) => Math.max(z, card.frame.z), 0), [openCards]);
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

  const activePdfSavedPage = activeDoc?.kind === 'pdf'
    ? (activeDoc.page ?? pdfPositions.find((p) => p.rootId === activeDoc.rootId && p.path === activeDoc.path)?.page ?? 1)
    : 1;

  const activeDocKeyStr = activeDoc ? studioDocKey(activeDoc) : '';

  useEffect(() => {
    if (pendingWebJump && pendingWebJump.docKey !== activeDocKeyStr) {
      setPendingWebJump(null);
    }
  }, [activeDocKeyStr, pendingWebJump]);

  useEffect(() => {
    if (!/^(markdown|web):/.test(activeDocKeyStr)) setAnchorOrderMap({});
  }, [activeDocKeyStr]);

  function menuReviewAction(kind: 'review' | 'mistake') {
    if (!pendingMenu || !onAddAnchor) return;
    const { source } = pendingMenu;
    const anchor = reviewAnchorFor(source);
    return () => {
      void onAddAnchor(kind, (source.quote || source.title).slice(0, 240), anchor);
      dismissPendingMenu(false);
    };
  }

  function handleRequestExit() {
    if (saveError && !window.confirm('画布尚未成功保存，退出会丢失更改。仍要退出吗？')) return;
    if (dirtyList.length > 0) {
      const ok = window.confirm(`以下笔记有未保存的草稿：${dirtyList.join('、')}。\n确认放弃未保存修改并返回课程？`);
      if (!ok) return;
    }
    onExit();
  }

  const courseSwitchIncomplete = session.courseKey !== courseKey;
  if (!isPagesDemo && (courseSwitchIncomplete || (!studioLoadBlocked && loadedKey !== courseKey))) {
    return <div className="studio-shell">
      {courseSwitchIncomplete && saveError
        ? <p role="alert">画布保存失败，尚未切换课程。{saveError}</p>
        : <p role="status">正在读取画布…</p>}
      {courseSwitchIncomplete && saveError && <button type="button" onClick={() => {
        setSaveError('');
        setCourseSwitchAttempt((attempt) => attempt + 1);
      }}>重试保存并继续</button>}
      <button type="button" onClick={handleRequestExit}>返回课程</button></div>;
  }

  const readerFillsPane = readerMax || (videoFocus && canvasHiddenInFocus);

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
          <StudioTemplateMenu templates={studio.templates} updateStudio={updateStudio} tplPopoverRef={tplPopoverRef}
            tplMenuOpen={tplMenuOpen} setTplMenuOpen={setTplMenuOpen} setAiMenuOpen={setAiMenuOpen} />

          <StudioConnectionMenu connection={connection} aiPopoverRef={aiPopoverRef}
            aiMenuOpen={aiMenuOpen} setAiMenuOpen={setAiMenuOpen} setTplMenuOpen={setTplMenuOpen} />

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
      {saveError && (
        <div className="studio-doc-banner is-error" role="alert">
          画布保存失败，{saveError}
          <button type="button" onClick={() => persistStudio(studioRef.current, true)}>重试保存</button>
        </div>
      )}
      {studioLoadBlocked && (
        <div className="studio-doc-banner is-error" role="alert">
          {studioLoadBlocked}
        </div>
      )}

      {lastHidden && (
        <div className="studio-doc-banner" role="status">
          已隐藏，可从左侧「卡片」重新打开。
          <button type="button" className="quiet-button" onClick={() => focusAndOpenCard(lastHidden.id)}>撤销隐藏</button>
        </div>
      )}

      {/* Main 3-Zone Workspace: Directory | Reader | Spatial Thinking Canvas */}
      <div className="studio-body">
        <StudioSidebar
          layout={layout} roots={roots} cards={studio.cards} courseDocs={courseDocs}
          activeDoc={activeDoc} dirtyNoteTitles={dirtyNoteTitles}
          onOpen={(doc) => {
            setPendingMenu(null);
            setWebRect('ask-menu', null);
            setActiveDoc(doc);
            setReaderOpen(true);
          }}
          onReveal={(card) => {
            focusAndOpenCard(card.id);
            locateSource(card.source);
          }}
          onDelete={deleteCard}
        />

        {readerOpen && (
          <section
            className={`studio-reader-pane ${readerFillsPane ? 'is-maximized' : ''}`}
            style={readerFillsPane ? undefined : { width: `${readerWidth}px` }}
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
                {activeDoc?.kind === 'web' && (videoFocus || !readerMax) && (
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
                {videoFocus && (
                  <button
                    type="button"
                    className={canvasHiddenInFocus ? 'quiet-button is-active-toggle' : 'quiet-button'}
                    aria-pressed={canvasHiddenInFocus}
                    title={canvasHiddenInFocus ? '展开右侧画布，回到「宽屏 + 思考画布」布局' : '临时收起右侧画布，几乎全屏专注看课（退出聚焦自动恢复）'}
                    onClick={() => setCanvasHiddenInFocus((v) => !v)}
                  >
                    {canvasHiddenInFocus ? <PanelRightOpen size={14} /> : <PanelRightClose size={14} />}
                    {canvasHiddenInFocus ? '展开画布' : '收起画布'}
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
                <Suspense fallback={<p>正在读取资料…</p>}><StudioNotePane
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
                  onAnchorOrderChange={setAnchorOrderMap}
                /></Suspense>
              ) : activeDoc.kind === 'pdf' ? (
                <Suspense fallback={<p>正在读取资料…</p>}><StudioPdfPane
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
                /></Suspense>
              ) : (
                <StudioWebPane
                  key={activeDocKeyStr}
                  viewKey={`${courseKey}:${activeDoc.resourceId}`}
                  resourceId={activeDoc.resourceId}
                  url={activeDoc.url}
                  title={activeDoc.title}
                  layoutKey={`${dirOpen}:${dirWidth}:${readerWidth}:${readerFillsPane}`}
                  sessionState={webSessionsRef.current.get(activeDocKeyStr)}
                  initialJump={pendingWebJump && pendingWebJump.docKey === activeDocKeyStr ? pendingWebJump.jump : null}
                  occluded={webOccluded}
                  cards={studio.cards}
                  handleRef={webHandle}
                  onSessionChange={(snap) => {
                    webSessionsRef.current.set(activeDocKeyStr, snap);
                  }}
                  onViewportRectChange={setWebViewportRect}
                  onSelectAsk={(payload) => setPendingMenu(payload)}
                  onDismissMenu={() => dismissPendingMenu(true)}
                  onAnchorOrderChange={setAnchorOrderMap}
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

            {!readerFillsPane && (
              <StudioPaneResizer
                pane="reader" width={readerWidth} sidebarWidth={dirOpen ? dirWidth : 0}
                onResize={setReaderWidth} onCommit={(readerWidth) => persistUserSceneLayout({ readerWidth })}
                onReset={() => resetSceneLayoutToDefault()}
              />
            )}
          </section>
        )}

        {/* Right Infinite Panable Spatial Thinking Canvas */}
        {!readerFillsPane && (
          <StudioCanvas
            canvasRef={canvasRef} viewport={studio.viewport} empty={!openCards.length}
            widestCard={Math.max(0, ...openCards.map(card => card.frame.w))}
            edges={canvasEdges}
            snapGuide={snapGuide}
            onPan={(viewport) => updateStudio((prev) => ({ ...prev, viewport }))}
            onCommit={() => persistStudio(studioRef.current, false)}
          >
            {openCards.map((card) => {
              const defer = openCards.length > 20 && !card.frame.collapsed && card.frame.z < frontZ &&
                !streamingByCard[card.id] && !composerFocusTickByCard[card.id];
              const children = byParent.get(card.id) ?? noChildren;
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
              const onHide = () => {
                setLastHiddenId(card.id);
                updateStudio((prev) => ({
                  ...prev,
                  cards: prev.cards.map((c) => (c.id === card.id ? { ...c, frame: { ...c.frame, open: false } } : c)),
                }), true);
              };
              const onDelete = () => deleteCard(card.id);
              const handleReviewCard = onAddAnchor
                ? (kind: 'review' | 'mistake', targetCard: StudioCard) =>
                    // Web/free cards have no document anchor; they are still recorded
                    // by title + course so Ctrl+K can find them. Never fake a jump.
                    onAddAnchor(kind, targetCard.title.slice(0, 240), reviewAnchorFor(targetCard.source))
                : undefined;

              if (card.kind === 'note') {
                return (
                  <NoteCardWindow defer={defer}
                    key={card.id}
                    card={card}
                    onFocus={onFocus}
                    onFrameChange={onFrameChange}
                    resolveDragPosition={resolveDragPosition}
                    onDragEnd={clearSnapGuide}
                    onCommit={() => persistStudio(studioRef.current, false)}
                    onToggleCollapse={onToggleCollapse}
                    onHide={onHide}
                    onDelete={onDelete}
                    onLocateSource={locateSource}
                    onAddReview={handleReviewCard}
                    onChangeText={(text, persist) => {
                      updateStudio((prev) => ({
                        ...prev,
                        cards: prev.cards.map((c) => (c.id === card.id ? { ...c, noteText: text, updatedAt: Date.now() } : c)),
                      }), persist);
                    }}
                  />
                );
              }

              return (
                <QaCardWindow defer={defer}
                  key={card.id}
                  card={card}
                  initialDraft={qaDrafts.current.get(card.id)}
                  onDraftChange={(text) => {
                    if (text) qaDrafts.current.set(card.id, text);
                    else qaDrafts.current.delete(card.id);
                  }}
                  childCards={children}
                  streaming={card.id in streamingByCard}
                  streamingText={streamingByCard[card.id]}
                  errorText={errorByCard[card.id]}
                  pendingImage={imageByCard[card.id]}
                  stagedContext={stagedQuoteByCard[card.id]}
                  composerFocusTick={composerFocusTickByCard[card.id]}
                  anchorNumber={anchorOrderMap[card.id]}
                  canAppendNote={activeDoc?.kind === 'markdown' && Boolean(noteHandle.current?.canWrite())}
                  canSend={aiReady}
                  onFocus={onFocus}
                  onFrameChange={onFrameChange}
                  resolveDragPosition={resolveDragPosition}
                  onDragEnd={clearSnapGuide}
                  onCommit={() => persistStudio(studioRef.current, false)}
                  onToggleCollapse={onToggleCollapse}
                  onHide={onHide}
                  onDelete={onDelete}
                  onAttachImage={(file) => {
                    void prepareImage(file)
                      .then((url) => setImageByCard((prev) => ({ ...prev, [card.id]: url })))
                      .catch((err) => setAiStatusMsg(message(err)));
                  }}
                  onRenameCard={(next) => {
                    updateStudio((prev) => ({
                      ...prev,
                      cards: prev.cards.map((c) =>
                        c.id === card.id ? { ...c, title: next, userTitled: true, updatedAt: Date.now() } : c,
                      ),
                    }), true);
                  }}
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
                  onExpandedChange={(open) => {
                    setWebModal(`expanded:${card.id}`, open);
                  }}
                  closeExpandedTick={closeExpandedTick}
                  onAppendNote={(md) => noteHandle.current?.appendMarkdown(md)}
                  onAddReview={handleReviewCard}
                  onStop={() => stopCardStream(card.id)}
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
          </StudioCanvas>
        )}
      </div>

      {/* Color-coded Ask Template Menu (portaled to body to sit above expanded QA sheets at z-index 97) */}
      {pendingMenu && createPortal(
        <AskTemplateMenu
          rect={pendingMenu.rect}
          avoidRect={pendingMenu.source.surface === 'web' && !pendingMenu.fromWebCrop ? webViewportRect : null}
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
          onMenuRectChange={(rect) => setWebRect('ask-menu', rect)}
          onReview={menuReviewAction('review')}
          onMistake={menuReviewAction('mistake')}
          onCopy={
            pendingMenu.source.quote
              ? () => {
                  void platform.copyText(pendingMenu.source.quote);
                  dismissPendingMenu(false);
                }
              : undefined
          }
          onClose={() => dismissPendingMenu(true)}
        />,
        document.body,
      )}

      {/* Hover Answer Preview Tooltip over Document/Card Highlights (portaled above expanded QA sheets) */}
      {hoverPreview && createPortal(
        <div
          className="studio-hover-preview"
          style={{
            left: `${Math.min(window.innerWidth - 320, Math.max(12, hoverPreview.x + 14))}px`,
            top: `${Math.min(window.innerHeight - 160, Math.max(12, hoverPreview.y + 14))}px`,
          }}
        >
          {hoverPreview.text}
        </div>,
        document.body,
      )}
    </div>
  );
}
