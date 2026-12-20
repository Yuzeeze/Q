import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { ArrowLeft, ArrowRight, Crop, ExternalLink, EyeOff, Globe, MessageSquareQuote, RefreshCw } from 'lucide-react';
import {
  extractEpisodeFromUrl,
  formatMediaTimestamp,
  sanitizeWebUrlForStorage,
  type StudioCard,
  type StudioSource,
} from '../../../shared/studio.ts';
import {
  platform,
  type StudyWebAnchorInput,
  type StudyWebBounds,
  type StudyWebMediaCapability,
  type StudyWebMediaSource,
  type StudyWebNormRect,
  type StudyWebSelectionPayload,
} from '../../platform/adapter.ts';
import { message } from '../../services/api.ts';
import { prepareImage } from '../ai/images.ts';
import { cropCanvasRegion, mapBoxToCanvasPixels, normalizeDragBox, type LocalBox } from '../pdf/crop.ts';

export interface WebSessionSnapshot {
  url: string;
  title?: string;
  timestampSec: number | null;
  episode?: string | null;
  episodeTitle?: string | null;
  hasVideo?: boolean;
}

export interface PendingWebJump {
  url?: string;
  timestampSec?: number;
  episode?: string;
  quote?: string;
  textPrefix?: string;
  textSuffix?: string;
  scrollY?: number;
  rect?: StudyWebNormRect;
  nonce: number;
}

export interface StudioWebHandle {
  locateSource: (source: StudioSource) => Promise<void>;
  finishCrop: (cancelled: boolean) => Promise<void>;
  clearSelection: () => void;
}

interface CropCaptureState {
  dataUrl: string;
  url: string;
  title: string;
  hasVideo: boolean;
  wasPlaying: boolean;
  pausedNow: boolean;
  pauseFailed: boolean;
  mediaCapability: StudyWebMediaCapability;
  mediaSource: StudyWebMediaSource;
  timestampSec: number | null;
  episode: string | null;
  episodeTitle: string | null;
  scrollY: number | null;
}

function readStageBounds(el: HTMLElement | null): StudyWebBounds | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return {
    x: Math.round(r.left),
    y: Math.round(r.top),
    width: Math.max(0, Math.round(r.width)),
    height: Math.max(0, Math.round(r.height)),
  };
}

function releaseCanvas(canvas: HTMLCanvasElement | null) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

function decodeDataUrlToCanvas(dataUrl: string): Promise<HTMLCanvasElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || img.width;
      canvas.height = img.naturalHeight || img.height;
      const ctx = canvas.getContext('2d');
      if (!ctx || canvas.width <= 0 || canvas.height <= 0) {
        reject(new Error('无法解码当前画面用于框选。'));
        return;
      }
      ctx.drawImage(img, 0, 0);
      resolve(canvas);
    };
    img.onerror = () => reject(new Error('画面解码失败，请重试框选。'));
    img.src = dataUrl;
  });
}

export function StudioWebPane({
  viewKey,
  resourceId,
  url,
  title,
  layoutKey,
  sessionState,
  initialJump,
  occluded,
  cards,
  handleRef,
  onSessionChange,
  onViewportRectChange,
  onSelectAsk,
  onDismissMenu,
  onAnchorOrderChange,
}: {
  viewKey: string;
  resourceId: string;
  url: string;
  title: string;
  /** Changes whenever surrounding StudyStudio layout (sidebar/reader width/maximize) changes so bounds sync immediately */
  layoutKey?: string;
  sessionState?: WebSessionSnapshot;
  /** Optional explicit jump target when mounting this pane from a QA card's locate button */
  initialJump?: PendingWebJump | null;
  /** True only when a DOM modal or popover physically overlaps this web viewport. */
  occluded: boolean;
  cards?: StudioCard[];
  handleRef?: Ref<StudioWebHandle>;
  onSessionChange?: (snapshot: WebSessionSnapshot) => void;
  onViewportRectChange?: (rect: DOMRect | null) => void;
  onSelectAsk?: (payload: { rect: DOMRect; source: StudioSource; image?: string; fromWebCrop?: boolean }) => void;
  onDismissMenu?: () => void;
  onAnchorOrderChange?: (orderMap: Record<string, number>) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const onSessionRef = useRef(onSessionChange);
  onSessionRef.current = onSessionChange;
  const onRectRef = useRef(onViewportRectChange);
  onRectRef.current = onViewportRectChange;
  const onSelectAskRef = useRef(onSelectAsk);
  onSelectAskRef.current = onSelectAsk;
  const onDismissMenuRef = useRef(onDismissMenu);
  onDismissMenuRef.current = onDismissMenu;
  const onAnchorOrderRef = useRef(onAnchorOrderChange);
  onAnchorOrderRef.current = onAnchorOrderChange;
  const latestSessionRef = useRef(sessionState);
  latestSessionRef.current = sessionState;
  const latestJumpRef = useRef(initialJump);
  latestJumpRef.current = initialJump;

  const [currentUrl, setCurrentUrl] = useState(sessionState?.url || url);
  const [pageTitle, setPageTitle] = useState(sessionState?.title || title);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [loading, setLoading] = useState(true);
  const [timestampSec, setTimestampSec] = useState<number | null>(sessionState?.timestampSec ?? null);
  const [episode, setEpisode] = useState<string | null>(sessionState?.episode ?? extractEpisodeFromUrl(sessionState?.url || url) ?? null);
  const [mediaCapability, setMediaCapability] = useState<StudyWebMediaCapability>('unavailable');
  const [mediaSource, setMediaSource] = useState<StudyWebMediaSource>('none');
  const [siteLabel, setSiteLabel] = useState<string>('');
  const [cleanModeSupported, setCleanModeSupported] = useState(false);
  const [cleanMode, setCleanMode] = useState(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const selectionModeRef = useRef(false);
  selectionModeRef.current = selectionMode;
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [cropHint, setCropHint] = useState('');
  const [frozenImage, setFrozenImage] = useState<{ src: string; id?: number | null } | null>(null);

  // Region crop reuses the PDF crop algorithm and image preparation pipeline.
  const [cropping, setCropping] = useState(false);
  const croppingRef = useRef(false);
  croppingRef.current = cropping;
  const [cropBusy, setCropBusy] = useState(false);
  const [cropCapture, setCropCapture] = useState<CropCaptureState | null>(null);
  const [cropBox, setCropBox] = useState<LocalBox | null>(null);
  const cropDragRef = useRef<{ startX: number; startY: number; pointerId: number } | null>(null);
  const cropCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const cropPendingMenuRef = useRef(false);

  const studyWeb = platform.studyWeb;

  const webAnchors = useMemo<StudyWebAnchorInput[]>(() => {
    const list = cards ?? [];
    const out: StudyWebAnchorInput[] = [];
    for (const card of list) {
      const src = card.source;
      if (src.surface !== 'web') continue;
      const quote = src.quote.trim().slice(0, 500);
      if (quote.length < 2) continue;
      const matchesResource = Boolean(src.resourceId && src.resourceId === resourceId);
      const matchesUrl = Boolean(src.url && (src.url === url || src.url === currentUrl));
      if (!matchesResource && !matchesUrl) continue;
      out.push({
        id: card.id,
        quote,
        ...(src.textPrefix ? { textPrefix: src.textPrefix.slice(0, 64) } : {}),
        ...(src.textSuffix ? { textSuffix: src.textSuffix.slice(0, 64) } : {}),
        color: card.color,
      });
    }
    return out;
  }, [cards, resourceId, url, currentUrl]);

  const anchorSignature = JSON.stringify(webAnchors);
  // Sync numbered reading-order anchors into the visible web page after it loads / cards change
  useEffect(() => {
    if (!studyWeb || !viewKey || loading || occluded) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void studyWeb
        .syncAnchors(viewKey, webAnchors)
        .then((res) => {
          if (!active) return;
          onAnchorOrderRef.current?.(res?.orderMap ?? {});
        })
        .catch(() => undefined);
    }, 80);
    // A successful desktop close destroys the native view before React unmounts.
    // Leave the timer alone if saving fails and the user returns to the app.
    const cancelSync = () => {
      active = false;
      window.clearTimeout(timer);
    };
    window.addEventListener('q-will-exit', cancelSync, { once: true });
    return () => {
      window.removeEventListener('q-will-exit', cancelSync);
      cancelSync();
    };
  }, [studyWeb, viewKey, loading, occluded, anchorSignature]);

  const cleanupCropCanvas = useCallback(() => {
    releaseCanvas(cropCanvasRef.current);
    cropCanvasRef.current = null;
  }, []);

  const emitSelectionAsAsk = useCallback(
    (sel: StudyWebSelectionPayload) => {
      const cleanQuote = sel.text.trim().slice(0, 3500);
      if (cleanQuote.length < 2) return;
      const safeUrl = sanitizeWebUrlForStorage(sel.url || currentUrl || url);
      const ep = sel.episode || extractEpisodeFromUrl(sel.url || currentUrl || url);
      const source: StudioSource = {
        surface: 'web',
        resourceId,
        ...(safeUrl ? { url: safeUrl } : {}),
        title: (sel.title || pageTitle || title).slice(0, 180),
        ...(sel.heading ? { heading: sel.heading.slice(0, 180) } : {}),
        quote: cleanQuote,
        contextSnippet: '', // Privacy boundary: never attach unselected webpage body
        ...(sel.hasVideo ? { isVideo: true } : {}),
        ...(typeof sel.timestampSec === 'number' && Number.isFinite(sel.timestampSec) ? { timestampSec: sel.timestampSec } : {}),
        ...(ep ? { episode: ep } : {}),
        ...(sel.episodeTitle ? { episodeTitle: sel.episodeTitle.slice(0, 180) } : {}),
        ...(typeof sel.scrollY === 'number' && Number.isFinite(sel.scrollY) ? { scrollY: sel.scrollY } : {}),
        ...(sel.textPrefix ? { textPrefix: sel.textPrefix.slice(0, 80) } : {}),
        ...(sel.textSuffix ? { textSuffix: sel.textSuffix.slice(0, 80) } : {}),
      };
      const domRect = new DOMRect(sel.rect.left, sel.rect.top, sel.rect.width, sel.rect.height);
      onSelectAskRef.current?.({ rect: domRect, source });
    },
    [resourceId, currentUrl, url, pageTitle, title],
  );
  const emitSelectionAsAskRef = useRef(emitSelectionAsAsk);
  emitSelectionAsAskRef.current = emitSelectionAsAsk;

  const resetCropUi = useCallback(() => {
    cropDragRef.current = null;
    cropPendingMenuRef.current = false;
    setCropHint('');
    setCropBox(null);
    setCropping(false);
    setCropCapture(null);
    setFrozenImage(null);
    cleanupCropCanvas();
  }, [cleanupCropCanvas]);

  const finishCrop = useCallback(
    async (cancelled: boolean) => {
      const wasPlaying = Boolean(cropCapture?.wasPlaying);
      if (studyWeb) {
        const res = await studyWeb.endCrop({ resumeIfWasPlaying: cancelled }).catch(() => undefined);
        resetCropUi();
        if (cancelled && wasPlaying && res && !res.resumed) {
          setNotice('已取消框选；未能自动恢复视频播放，请手动点击播放。');
        }
      }
    },
    [studyWeb, resetCropUi, cropCapture],
  );

  const cancelCrop = useCallback(() => finishCrop(true), [finishCrop]);

  const startCrop = useCallback(async () => {
    if (!studyWeb || cropBusy) return;
    if (cropping) {
      await cancelCrop();
      return;
    }
    setNotice('');
    setCropBusy(true);
    try {
      const res = await studyWeb.beginCrop();
      if (!res || !res.dataUrl) {
        await studyWeb.endCrop({ resumeIfWasPlaying: true }).catch(() => undefined);
        setNotice('未能捕获当前网页画面，请稍后重试。');
        return;
      }
      const capture: CropCaptureState = {
        dataUrl: res.dataUrl,
        url: res.state?.url || currentUrl || url,
        title: res.state?.title || pageTitle || title,
        hasVideo: Boolean(res.hasVideo),
        wasPlaying: Boolean(res.wasPlaying),
        pausedNow: Boolean(res.paused),
        pauseFailed: Boolean(res.pauseFailed),
        mediaCapability: res.mediaCapability ?? res.state?.mediaCapability ?? 'unavailable',
        mediaSource: res.mediaSource ?? res.state?.mediaSource ?? 'none',
        timestampSec: res.hasVideo ? (res.state?.timestampSec ?? null) : null,
        episode: res.episode ?? res.state?.episode ?? extractEpisodeFromUrl(res.state?.url || currentUrl || url) ?? null,
        episodeTitle: res.episodeTitle ?? res.state?.episodeTitle ?? null,
        scrollY: res.scrollY ?? res.state?.scrollY ?? null,
      };
      setCropCapture(capture);
      setFrozenImage({ src: res.dataUrl, id: res.frameId });
      setCropping(true);
      setCropBox(null);
      setMediaCapability(capture.mediaCapability);
      setMediaSource(capture.mediaSource);
      setTimestampSec(capture.timestampSec);
      if (capture.episode) setEpisode(capture.episode);
      // Pre-decode full viewport frame into offscreen canvas so mouseUp crop is < 15ms
      cleanupCropCanvas();
      void decodeDataUrlToCanvas(res.dataUrl)
        .then((canvas) => {
          cropCanvasRef.current = canvas;
        })
        .catch(() => undefined);
    } catch (err) {
      await studyWeb.endCrop({ resumeIfWasPlaying: true }).catch(() => undefined);
      setNotice(message(err));
    } finally {
      setCropBusy(false);
    }
  }, [studyWeb, cropBusy, cropping, cancelCrop, currentUrl, url, pageTitle, title, timestampSec, cleanupCropCanvas]);

  useImperativeHandle(
    handleRef,
    () => ({
      locateSource: async (source: StudioSource) => {
        if (!studyWeb) return;
        if (cropping || cropPendingMenuRef.current) {
          await finishCrop(false);
        }
        const res = await studyWeb.locate({
          key: viewKey,
          url: source.url,
          timestampSec: source.timestampSec,
          episode: source.episode,
          quote: source.quote,
          textPrefix: source.textPrefix,
          textSuffix: source.textSuffix,
          scrollY: source.scrollY,
          rect: source.rect,
        });
        if (res?.state) {
          if (res.state.url) setCurrentUrl(res.state.url);
          if (res.state.title) setPageTitle(res.state.title);
          if (res.state.timestampSec !== undefined) setTimestampSec(res.state.timestampSec ?? null);
          if (res.state.episode !== undefined) setEpisode(res.state.episode ?? null);
          if (res.state.mediaCapability) setMediaCapability(res.state.mediaCapability);
          if (res.state.mediaSource) setMediaSource(res.state.mediaSource);
        }
        if (res?.degradedReason) {
          setNotice(res.degradedReason);
        } else {
          setNotice('');
        }
      },
      finishCrop,
      clearSelection: () => {
        void studyWeb?.clearSelection().catch(() => undefined);
      },
    }),
    [studyWeb, viewKey, cropping, finishCrop],
  );

  // Escape key cancels active crop and restores prior video play/pause state
  useEffect(() => {
    if (!cropping) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        void cancelCrop();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [cropping, cancelCrop]);

  // Attach / detach native WebContentsView lifecycle (keeps instance warm in 2-slot LRU pool on switch)
  useEffect(() => {
    if (!studyWeb) return;
    let active = true;
    setLoadError('');
    setNotice('');
    resetCropUi();

    const saved = latestSessionRef.current;
    const jump = latestJumpRef.current;
    setCurrentUrl(jump?.url || saved?.url || url);
    setPageTitle(saved?.title || title);
    setTimestampSec(typeof jump?.timestampSec === 'number' ? jump.timestampSec : (saved?.timestampSec ?? null));
    setEpisode(jump?.episode ?? saved?.episode ?? extractEpisodeFromUrl(jump?.url || saved?.url || url) ?? null);

    const mountBounds = readStageBounds(stageRef.current) ?? { x: 0, y: 0, width: 0, height: 0 };
    void studyWeb
      .attach({
        key: viewKey,
        url,
        bounds: mountBounds,
        restoreUrl: saved?.url,
        restoreTimeSec: saved?.timestampSec ?? null,
        ...(jump?.url ? { forceUrl: jump.url } : {}),
        ...(typeof jump?.timestampSec === 'number' ? { forceSeekSec: jump.timestampSec } : {}),
        ...(jump && (jump.quote || typeof jump.scrollY === 'number' || jump.rect)
          ? {
              pendingLocate: {
                quote: jump.quote,
                textPrefix: jump.textPrefix,
                textSuffix: jump.textSuffix,
                scrollY: jump.scrollY,
                rect: jump.rect,
              },
            }
          : {}),
      })
      .then((snap) => {
        if (!active || !snap) return;
        setCurrentUrl(snap.url || url);
        if (snap.title) setPageTitle(snap.title);
        setCanGoBack(Boolean(snap.canGoBack));
        setCanGoForward(Boolean(snap.canGoForward));
        setLoading(Boolean(snap.loading));
        if (snap.timestampSec !== undefined) setTimestampSec(snap.timestampSec ?? null);
        if (snap.episode !== undefined) setEpisode(snap.episode ?? null);
        if (snap.mediaCapability) setMediaCapability(snap.mediaCapability);
        if (snap.mediaSource) setMediaSource(snap.mediaSource);
        if (snap.siteLabel !== undefined) setSiteLabel(snap.siteLabel || '');
        setCleanModeSupported(Boolean(snap.cleanModeSupported));
        setCleanMode(Boolean(snap.cleanMode));
      })
      .catch((err) => {
        if (active) setLoadError(err instanceof Error ? err.message : '无法加载网页视图');
      });

    const offEvent = studyWeb.onEvent((evt) => {
      if (!active) return;
      if (evt.type === 'state' && evt.key === viewKey) {
        if (evt.url) setCurrentUrl(evt.url);
        if (evt.title) setPageTitle(evt.title);
        setCanGoBack(Boolean(evt.canGoBack));
        setCanGoForward(Boolean(evt.canGoForward));
        setLoading(Boolean(evt.loading));
        if (evt.timestampSec !== undefined) setTimestampSec(evt.timestampSec ?? null);
        if (evt.episode !== undefined) setEpisode(evt.episode ?? extractEpisodeFromUrl(evt.url) ?? null);
        if (evt.mediaCapability) setMediaCapability(evt.mediaCapability);
        if (evt.mediaSource) setMediaSource(evt.mediaSource);
        if (evt.siteLabel !== undefined) setSiteLabel(evt.siteLabel || '');
        if (evt.cleanModeSupported !== undefined) setCleanModeSupported(Boolean(evt.cleanModeSupported));
        if (evt.cleanMode !== undefined) setCleanMode(Boolean(evt.cleanMode));
        onSessionRef.current?.({
          url: evt.url || url,
          title: evt.title || title,
          timestampSec: evt.timestampSec ?? null,
          episode: evt.episode ?? extractEpisodeFromUrl(evt.url) ?? null,
          episodeTitle: evt.episodeTitle ?? null,
          hasVideo: evt.hasVideo,
        });
      } else if (evt.type === 'load-error' && evt.key === viewKey) {
        setLoading(false);
        setLoadError(`网页加载失败（${evt.errorDescription || evt.errorCode}），可点击刷新或用外部浏览器打开。`);
      } else if (evt.type === 'selection' && evt.key === viewKey) {
        if (!selectionModeRef.current || croppingRef.current) return;
        emitSelectionAsAskRef.current(evt);
      } else if (evt.type === 'selection-cleared' && evt.key === viewKey) {
        onDismissMenuRef.current?.();
      }
    });

    return () => {
      active = false;
      offEvent();
      cleanupCropCanvas();
      onRectRef.current?.(null);
      // Pause playing media & capture exact URL + episode + playback timestamp into session cache while keeping view in LRU pool
      void studyWeb.hide({ key: viewKey, pauseVideo: true }).then((snap) => {
        if (snap && snap.key === viewKey) {
          onSessionRef.current?.({
            url: snap.url || url,
            title: snap.title || title,
            timestampSec: snap.timestampSec ?? null,
            episode: snap.episode ?? extractEpisodeFromUrl(snap.url) ?? null,
            episodeTitle: snap.episodeTitle ?? null,
            hasVideo: snap.hasVideo,
          });
        }
      }).catch(() => undefined);
    };
  }, [studyWeb, viewKey, url, title, cleanupCropCanvas, resetCropUi]);

  // Live bounds sync via useLayoutEffect (synchronous on splitter drag/sidebar toggle) + ResizeObserver/window resize
  const lastBoundsKeyRef = useRef('');
  const syncBoundsRef = useRef<() => void>(() => {});
  syncBoundsRef.current = () => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    onRectRef.current?.(rect);
    if (studyWeb) {
      const bounds: StudyWebBounds = {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.max(0, Math.round(rect.width)),
        height: Math.max(0, Math.round(rect.height)),
      };
      const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
      if (key !== lastBoundsKeyRef.current) {
        lastBoundsKeyRef.current = key;
        void studyWeb.updateBounds(bounds);
      }
    }
  };

  useLayoutEffect(() => {
    syncBoundsRef.current();
  }, [studyWeb, viewKey, layoutKey]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    lastBoundsKeyRef.current = '';
    const sync = () => syncBoundsRef.current();
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    window.addEventListener('resize', sync);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', sync);
    };
  }, [studyWeb, viewKey]);

  // Freeze one frame only while occluded and not already frozen for an active crop.
  const occludedOnceRef = useRef(false);
  useEffect(() => {
    if (!studyWeb) return;
    if (cropping || cropPendingMenuRef.current) return;
    let cancelled = false;
    if (occluded) {
      occludedOnceRef.current = true;
      void studyWeb.freezeFrame().then((res) => {
        if (cancelled) return;
        setFrozenImage(res?.dataUrl ? { src: res.dataUrl, id: res.frameId } : null);
        if (res?.state?.key === viewKey) {
          onSessionRef.current?.({
            url: res.state.url || currentUrl,
            title: res.state.title || pageTitle,
            timestampSec: res.state.timestampSec ?? null,
            episode: res.state.episode ?? episode,
            episodeTitle: res.state.episodeTitle ?? null,
            hasVideo: res.state.hasVideo,
          });
        }
      }).catch(() => undefined);
    } else if (occludedOnceRef.current) {
      occludedOnceRef.current = false;
      void studyWeb.unfreeze().then(() => {
        if (!cancelled) setFrozenImage(null);
      });
    }
    return () => { cancelled = true; };
  }, [studyWeb, occluded, viewKey, cropping]);

  async function completeCrop(box: LocalBox, anchorViewportRect: DOMRect) {
    const stage = stageRef.current;
    const capture = cropCapture;
    setCropBox(null);
    if (!stage || !capture) {
      await cancelCrop();
      return;
    }
    try {
      const sourceCanvas = cropCanvasRef.current ?? (await decodeDataUrlToCanvas(capture.dataUrl));
      cropCanvasRef.current = sourceCanvas;
      const rect = stage.getBoundingClientRect();
      const mapped = mapBoxToCanvasPixels(box, rect.width, rect.height, sourceCanvas.width, sourceCanvas.height);
      if (!mapped) {
        setCropHint('框选区域太小，请重新框选或按 Esc 取消。');
        return;
      }
      const cropped = cropCanvasRegion(sourceCanvas, mapped);
      const dataUrl = await prepareImage(cropped);
      releaseCanvas(cropped);
      // Full-frame offscreen canvas is no longer needed once sub-region is extracted
      cleanupCropCanvas();
      setNotice('');
      setCropping(false);
      cropPendingMenuRef.current = true;

      const safeUrl = sanitizeWebUrlForStorage(capture.url);
      const ep = capture.episode || extractEpisodeFromUrl(capture.url);
      const timeStr = formatMediaTimestamp(capture.timestampSec);
      const quoteLabel = capture.hasVideo
        ? `视频${ep ? ` ${ep}` : ''}${timeStr ? ` ${timeStr}` : ''} 框选区域`
        : '网页框选区域';

      const source: StudioSource = {
        surface: 'web',
        resourceId,
        ...(safeUrl ? { url: safeUrl } : {}),
        title: (capture.title || title).slice(0, 180),
        quote: quoteLabel,
        contextSnippet: '', // Privacy invariant: never attach unselected webpage content
        rect: mapped.norm,
        ...(capture.hasVideo ? { isVideo: true } : {}),
        ...(typeof capture.timestampSec === 'number' && Number.isFinite(capture.timestampSec) ? { timestampSec: capture.timestampSec } : {}),
        ...(ep ? { episode: ep } : {}),
        ...(capture.episodeTitle ? { episodeTitle: capture.episodeTitle.slice(0, 180) } : {}),
        ...(typeof capture.scrollY === 'number' && Number.isFinite(capture.scrollY) ? { scrollY: capture.scrollY } : {}),
      };

      onSelectAskRef.current?.({
        rect: anchorViewportRect,
        image: dataUrl,
        source,
        fromWebCrop: true,
      });
    } catch (err) {
      setNotice(message(err));
      await cancelCrop();
    }
  }

  async function toggleSelectionMode() {
    if (!studyWeb || cropping) return;
    setNotice('');
    if (selectionMode) {
      setSelectionMode(false);
      onDismissMenuRef.current?.();
      void studyWeb.clearSelection?.().catch(() => undefined);
      return;
    }
    setSelectionMode(true);
    const sel = await studyWeb.getSelection?.().catch(() => null);
    if (sel && selectionModeRef.current) {
      emitSelectionAsAsk(sel);
    }
  }

  const timeBadge = (mediaCapability === 'full' || mediaCapability === 'read-only')
    ? formatMediaTimestamp(timestampSec)
    : '';

  if (!studyWeb) {
    return (
      <div className="studio-doc-pane">
        <div className="studio-empty-reader">
          <Globe size={28} />
          <h3>{title}</h3>
          <p>内嵌网页与视频视图仅在 Q Electron 桌面端可用，当前可直接在外部浏览器中打开此资料。</p>
          <div className="studio-empty-actions">
            <button type="button" className="primary" onClick={() => void platform.openExternal(url)}>
              <ExternalLink size={14} /> 在外部浏览器打开
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="studio-doc-pane studio-web-pane"
      data-web-key={viewKey}
      data-web-occluded={occluded || cropping ? 'true' : 'false'}
      data-web-cropping={cropping ? 'true' : 'false'}
      data-web-capability={mediaCapability}
      data-web-media-source={mediaSource}
    >
      <div className="studio-doc-toolbar studio-web-toolbar">
        <div className="studio-doc-actions">
          <button
            type="button"
            className="quiet-button"
            aria-label="网页后退"
            title="后退"
            disabled={!canGoBack || cropping}
            onClick={() => void studyWeb.navigate('back')}
          >
            <ArrowLeft size={14} />
          </button>
          <button
            type="button"
            className="quiet-button"
            aria-label="网页前进"
            title="前进"
            disabled={!canGoForward || cropping}
            onClick={() => void studyWeb.navigate('forward')}
          >
            <ArrowRight size={14} />
          </button>
          <button
            type="button"
            className="quiet-button"
            aria-label="刷新网页"
            title="刷新"
            disabled={cropping}
            onClick={() => {
              setLoadError('');
              setNotice('');
              void studyWeb.navigate('reload');
            }}
          >
            <RefreshCw size={14} className={loading ? 'is-spinning' : undefined} />
          </button>
        </div>
        <span className="studio-doc-path studio-web-url" title={currentUrl}>
          {currentUrl}
        </span>
        <div className="studio-doc-actions">
          {(episode || timeBadge) && (
            <span
              className="studio-web-time-pill"
              title={
                mediaSource === 'iframe'
                  ? '已识别嵌入式视频当前进度'
                  : mediaCapability === 'read-only'
                    ? '播放器仅支持读取画面（进度控制受限）'
                    : '已记录当前分集与播放位置'
              }
            >
              {episode ? `${episode}${timeBadge ? ' · ' : ''}` : ''}{timeBadge ? `▶ ${timeBadge}` : ''}
            </span>
          )}
          {cleanModeSupported && (
            <button
              type="button"
              className={cleanMode ? 'quiet-button is-active-toggle' : 'quiet-button'}
              aria-pressed={cleanMode}
              disabled={cropping}
              title={`切换 ${siteLabel || '当前站点'} 纯净模式（隐藏顶栏、推荐流、评论与干扰栏，保留分 P / 播放列表，随时可恢复）`}
              onClick={() => void studyWeb.setCleanMode(!cleanMode)}
            >
              <EyeOff size={13} /> 纯净
            </button>
          )}
          <button
            type="button"
            className={selectionMode ? 'quiet-button is-active-toggle' : 'quiet-button'}
            aria-pressed={selectionMode}
            disabled={cropping}
            title={selectionMode ? '划词提问已开启（在网页中划选文字即可弹出提问菜单，再点击关闭）' : '点击开启划词提问模式（再点击关闭）'}
            onClick={() => void toggleSelectionMode()}
          >
            <MessageSquareQuote size={14} /> 划词
          </button>
          <button
            type="button"
            className={cropping ? 'quiet-button is-active-toggle' : 'quiet-button'}
            aria-pressed={cropping}
            disabled={cropBusy}
            title="框选网页或视频区域提问（仅本轮发送，不落盘）"
            onClick={() => void startCrop()}
          >
            <Crop size={14} /> {cropping ? '取消框选' : '框选提问'}
          </button>
          <button
            type="button"
            className="quiet-button"
            title="在系统默认浏览器中打开"
            onClick={() => void platform.openExternal(currentUrl || url)}
          >
            <ExternalLink size={13} /> 外部打开
          </button>
        </div>
      </div>

      {cropping && !notice && (
        <div className="studio-doc-banner studio-crop-hint" role="status">
          {cropHint || (cropCapture?.hasVideo
            ? cropCapture.pausedNow
              ? cropCapture.wasPlaying
                ? '视频已暂停 · 拖动框选代码、公式或图表，松开后选择提问模板（按 Esc 取消并恢复原播放状态）。'
                : '视频当前处于暂停状态 · 拖动框选代码、公式或图表，松开后选择提问模板（按 Esc 取消）。'
              : cropCapture.pauseFailed
                ? '未能确认视频已暂停：视频可能仍在播放。已截取当前画面，仍可继续框选（按 Esc 取消）。'
                : '已截取当前可见画面 · 拖动框选代码、公式或图表，松开后选择提问模板（按 Esc 取消）。'
            : '已截取当前可见画面 · 拖动框选代码、公式或图表，松开后选择提问模板（按 Esc 取消）。')}
        </div>
      )}
      {notice && <div className={cropping ? 'studio-doc-banner studio-crop-hint' : 'studio-doc-banner'} role="status">{notice}</div>}
      {loadError && <div className="studio-doc-banner is-error" role="alert">{loadError}</div>}

      <div ref={stageRef} className="studio-web-stage" aria-label={`网页资料视图：${pageTitle || title}`}>
        {frozenImage ? (
          <img
            key={frozenImage.id}
            src={frozenImage.src}
            alt=""
            className="studio-web-freeze"
            onLoad={(event) => {
              const image = event.currentTarget;
              const id = frozenImage.id;
              if (id == null) return;
              requestAnimationFrame(() => requestAnimationFrame(() => {
                if (image.isConnected) void studyWeb.frameReady(id);
              }));
            }}
            onError={() => {
              if (cropping) void cancelCrop();
              else if (frozenImage.id != null) void studyWeb.frameReady(frozenImage.id);
              setNotice('网页截图加载失败，请重试。');
            }}
            draggable={false}
          />
        ) : loading ? (
          <p className="studio-doc-empty">正在加载网页资料…</p>
        ) : null}

        {cropping && (
          <div
            className="pdf-crop-overlay studio-web-crop-overlay"
            role="application"
            aria-label="框选网页或视频区域提问"
            onPointerDown={(event) => {
              if (event.button !== 0 || !stageRef.current) return;
              event.preventDefault();
              setCropHint('');
              event.currentTarget.setPointerCapture(event.pointerId);
              const rect = stageRef.current.getBoundingClientRect();
              const sx = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
              const sy = Math.max(0, Math.min(rect.height, event.clientY - rect.top));
              cropDragRef.current = { startX: sx, startY: sy, pointerId: event.pointerId };
              setCropBox({ x: sx, y: sy, w: 0, h: 0 });
            }}
            onPointerMove={(event) => {
              const drag = cropDragRef.current;
              if (!drag || drag.pointerId !== event.pointerId || !stageRef.current) return;
              const rect = stageRef.current.getBoundingClientRect();
              setCropBox(normalizeDragBox(drag.startX, drag.startY, event.clientX - rect.left, event.clientY - rect.top, rect.width, rect.height));
            }}
            onPointerUp={(event) => {
              const drag = cropDragRef.current;
              if (!drag || drag.pointerId !== event.pointerId || !stageRef.current) return;
              cropDragRef.current = null;
              const rect = stageRef.current.getBoundingClientRect();
              const finalBox = normalizeDragBox(drag.startX, drag.startY, event.clientX - rect.left, event.clientY - rect.top, rect.width, rect.height);
              const viewportRect = new DOMRect(rect.left + finalBox.x, rect.top + finalBox.y, finalBox.w, finalBox.h);
              void completeCrop(finalBox, viewportRect);
            }}
            onPointerCancel={() => {
              cropDragRef.current = null;
              setCropBox(null);
            }}
          >
            {cropBox && cropBox.w > 0 && cropBox.h > 0 && (
              <div
                className="pdf-crop-selection"
                style={{ left: `${cropBox.x}px`, top: `${cropBox.y}px`, width: `${cropBox.w}px`, height: `${cropBox.h}px` }}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
