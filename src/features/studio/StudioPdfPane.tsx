import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { getDocument, GlobalWorkerOptions, TextLayer } from 'pdfjs-dist';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { ChevronLeft, ChevronRight, Crop, ZoomIn, ZoomOut } from 'lucide-react';
import type { FileLocation } from '../../../shared/actions.ts';
import type { StudioCard, StudioSource } from '../../../shared/studio.ts';
import { message } from '../../services/api.ts';
import { loadPdf } from '../../services/fileApi.ts';
import { prepareImage } from '../ai/images.ts';
import { extractSelectionWithTex } from '../ai/selectionTex.ts';
import { cropCanvasRegion, mapBoxToCanvasPixels, normalizeDragBox, type LocalBox } from '../pdf/crop.ts';

GlobalWorkerOptions.workerSrc = workerUrl;

export interface StudioPdfHandle {
  jumpToPage: (page: number) => void;
}

export interface PdfSessionSnapshot {
  page: number;
  zoom: number;
  scrollTop: number;
}

function releaseCanvas(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
}

type PageTextContent = Awaited<ReturnType<PDFPageProxy['getTextContent']>>;

function cardPreviewText(card: StudioCard): string {
  if (card.kind === 'note') return card.noteText?.trim() || '（空便签）';
  const lastAssistant = [...card.messages].reverse().find((m) => m.role === 'assistant');
  return lastAssistant?.content.replace(/[#*`$>]/g, '').trim() || card.title;
}

export function StudioPdfPane({
  location,
  title,
  initialPage,
  cards,
  handleRef,
  sessionState,
  onSessionChange,
  onRememberPage,
  onSelectAsk,
  onOpenCard,
  onHoverPreview,
}: {
  location: FileLocation;
  title: string;
  initialPage: number;
  cards: StudioCard[];
  handleRef?: Ref<StudioPdfHandle>;
  sessionState?: PdfSessionSnapshot;
  onSessionChange?: (snapshot: PdfSessionSnapshot) => void;
  onRememberPage?: (page: number) => void;
  onSelectAsk: (payload: { rect: DOMRect; source: StudioSource; image?: string }) => void;
  onOpenCard: (cardId: string) => void;
  onHoverPreview: (info: { text: string; x: number; y: number } | null) => void;
}) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(sessionState?.page ?? initialPage ?? 1);
  const [zoom, setZoom] = useState(sessionState?.zoom ?? 1.1);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const [cropping, setCropping] = useState(false);
  const [cropBox, setCropBox] = useState<LocalBox | null>(null);
  const [pageTextCache, setPageTextCache] = useState<{ pdf: PDFDocumentProxy; number: number; text: string } | null>(null);
  const [rendered, setRendered] = useState<{ number: number; zoom: number; width: number; height: number }>();

  const scrollRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasHost = useRef<HTMLDivElement>(null);
  const textHost = useRef<HTMLDivElement>(null);
  const displayedCanvas = useRef<HTMLCanvasElement | undefined>(undefined);
  const pageTextRef = useRef<{ pdf: PDFDocumentProxy; number: number; content: PageTextContent } | null>(null);
  const cropDrag = useRef<{ startX: number; startY: number; pointerId: number } | null>(null);
  const cropGeneration = useRef(0);
  const scrollTopRef = useRef<number>(sessionState?.scrollTop ?? 0);
  const restoredScrollRef = useRef(false);
  const latestSessionRef = useRef(sessionState);
  latestSessionRef.current = sessionState;
  const onSessionRef = useRef(onSessionChange);
  onSessionRef.current = onSessionChange;

  const number = pdf ? Math.max(1, Math.min(pdf.numPages, page)) : 1;
  // Selections may only start once the displayed canvas matches the target page/zoom of the current document.
  const ready = !!pdf && !!rendered && rendered.number === number && rendered.zoom === zoom;
  const shownPageText = ready && pageTextCache && pageTextCache.pdf === pdf && pageTextCache.number === number
    ? pageTextCache.text
    : '';

  useEffect(() => {
    const saved = latestSessionRef.current;
    setPage(saved?.page ?? initialPage ?? 1);
    setZoom(saved?.zoom ?? 1.1);
    scrollTopRef.current = saved?.scrollTop ?? 0;
    restoredScrollRef.current = false;
  }, [location.rootId, location.path]);

  useEffect(() => {
    onSessionRef.current?.({ page, zoom, scrollTop: scrollTopRef.current });
  }, [page, zoom]);

  useEffect(() => {
    if (!rendered || restoredScrollRef.current || scrollTopRef.current <= 0) return;
    const raf = window.requestAnimationFrame(() => {
      restoredScrollRef.current = true;
      if (scrollRef.current) scrollRef.current.scrollTop = scrollTopRef.current;
    });
    return () => window.cancelAnimationFrame(raf);
  }, [rendered]);

  useImperativeHandle(handleRef, () => ({
    jumpToPage: (target: number) => {
      const clamped = pdf ? Math.max(1, Math.min(pdf.numPages, target)) : Math.max(1, target);
      setPage(clamped);
    },
  }), [pdf]);

  useEffect(() => {
    let done = false;
    let task: PDFDocumentLoadingTask | undefined;
    const ctrl = new AbortController();
    setError('');
    setPdf(undefined);
    void loadPdf(location, ctrl.signal).then(async (data) => {
      if (done) return;
      task = getDocument({
        data, useWasm: true, enableXfa: false, useSystemFonts: true,
        cMapUrl: new URL(import.meta.env.BASE_URL + 'pdf-assets/cmaps/', document.baseURI).href, cMapPacked: true,
        standardFontDataUrl: new URL(import.meta.env.BASE_URL + 'pdf-assets/standard_fonts/', document.baseURI).href,
        wasmUrl: new URL(import.meta.env.BASE_URL + 'pdf-assets/wasm/', document.baseURI).href,
      });
      const loaded = await task.promise;
      if (!done) setPdf(loaded);
    }).catch((err) => { if (!done) setError(message(err)); });
    return () => {
      done = true;
      ctrl.abort();
      if (task) void task.destroy().catch(() => {});
    };
  }, [location.rootId, location.path]);

  useEffect(() => () => {
    if (displayedCanvas.current) releaseCanvas(displayedCanvas.current);
    displayedCanvas.current = undefined;
    pageTextRef.current = null;
    setRendered(undefined);
  }, [pdf]);

  useEffect(() => {
    cropDrag.current = null;
    setCropBox(null);
  }, [pdf, number, zoom]);

  // Invalidate in-flight crop requests synchronously, before a new page/zoom can keep showing the old canvas.
  useLayoutEffect(() => () => {
    cropGeneration.current += 1;
  }, [pdf, number, zoom]);

  useEffect(() => {
    if (!cropping) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        cropDrag.current = null;
        setCropBox(null);
        setCropping(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cropping]);

  useEffect(() => {
    let done = false;
    let prefetch: number | undefined;
    let renderTask: RenderTask | undefined;
    let textLayer: TextLayer | undefined;
    const host = canvasHost.current;
    const tHost = textHost.current;
    if (!pdf || !host || !tHost) return;
    setError('');
    const cachedText = pageTextRef.current;
    const reusableText = cachedText && cachedText.pdf === pdf && cachedText.number === number
      ? cachedText.content
      : undefined;
    // Only the current page of the current document may stay cached.
    if (!reusableText) pageTextRef.current = null;

    void pdf.getPage(number).then(async (entry) => {
      if (done) return;
      const canvas = document.createElement('canvas');
      try {
        const viewport = entry.getViewport({ scale: zoom });
        const cssWidth = Math.min(10000, viewport.width);
        const cssHeight = Math.min(10000, viewport.height);
        const scale = Math.min(
          devicePixelRatio,
          5000 / viewport.width,
          5000 / viewport.height,
          Math.sqrt(12_000_000 / viewport.width / viewport.height),
        );
        canvas.ariaLabel = `PDF 第 ${number} 页`;
        canvas.width = Math.max(1, Math.floor(viewport.width * scale));
        canvas.height = Math.max(1, Math.floor(viewport.height * scale));
        canvas.style.width = `${cssWidth}px`;
        canvas.style.height = `${cssHeight}px`;
        renderTask = entry.render({ canvas, viewport, transform: [scale, 0, 0, scale, 0, 0], annotationMode: 0 });
        await renderTask.promise;
        if (done) return;

        const layerEl = document.createElement('div');
        layerEl.className = 'textLayer';
        layerEl.style.setProperty('--total-scale-factor', String(viewport.scale));
        layerEl.style.width = `${cssWidth}px`;
        layerEl.style.height = `${cssHeight}px`;
        const prev = displayedCanvas.current;
        host.replaceChildren(canvas);
        // Swap the text host together with the canvas so a stale layer never overlays the new page/zoom.
        tHost.replaceChildren(layerEl);
        displayedCanvas.current = canvas;
        if (prev) releaseCanvas(prev);
        setRendered({ number, zoom, width: cssWidth, height: cssHeight });

        const textContent = reusableText ?? await entry.getTextContent();
        if (done) return;
        pageTextRef.current = { pdf, number, content: textContent };
        const plain = textContent.items.map((item) => ('str' in item ? item.str : '')).join(' ').trim();
        setPageTextCache({ pdf, number, text: plain.slice(0, 2600) });

        // Render inside the attached container; a detached TextLayer can mis-measure text.
        textLayer = new TextLayer({ textContentSource: textContent, container: layerEl, viewport });
        await textLayer.render();
        if (done) return;
        // Ask PDF.js for metadata only. Never allocate offscreen page canvases.
        if (typeof window.requestIdleCallback === 'function' && !document.hidden) {
          prefetch = requestIdleCallback(() => {
            if (done || document.hidden) return;
            for (const n of [number + 1, number - 1]) {
              if (n >= 1 && n <= pdf.numPages) void pdf.getPage(n).catch(() => undefined);
            }
          });
        }
      } finally {
        if (displayedCanvas.current !== canvas) releaseCanvas(canvas);
        entry.cleanup();
      }
    }).catch((err) => { if (!done) setError(message(err)); });

    return () => {
      done = true;
      if (prefetch !== undefined) cancelIdleCallback(prefetch);
      renderTask?.cancel();
      textLayer?.cancel();
    };
  }, [pdf, number, zoom]);

  const turn = useCallback((next: number) => {
    if (!pdf) return;
    const clamped = Math.max(1, Math.min(pdf.numPages, next));
    setPage(clamped);
    onRememberPage?.(clamped);
  }, [pdf, onRememberPage]);

  const pageHighlights = useMemo(
    () =>
      cards.filter(
        (c) =>
          c.source.surface === 'pdf'
          && c.source.rootId === location.rootId
          && c.source.path === location.path
          && c.source.page === number
          && !!c.source.rect,
      ),
    [cards, location.rootId, location.path, number],
  );

  async function completeCrop(box: LocalBox, anchorViewportRect: DOMRect) {
    const stage = stageRef.current;
    const canvas = displayedCanvas.current;
    setCropBox(null);
    setCropping(false);
    if (!stage || !canvas || !ready) return;
    const pageNumber = number;
    const contextSnippet = shownPageText;
    const rect = stage.getBoundingClientRect();
    const mapped = mapBoxToCanvasPixels(box, rect.width, rect.height, canvas.width, canvas.height);
    if (!mapped) {
      setNotice('框选区域太小，已取消。');
      return;
    }
    const generation = cropGeneration.current;
    let cropped: HTMLCanvasElement | undefined;
    try {
      cropped = cropCanvasRegion(canvas, mapped);
      const dataUrl = await prepareImage(cropped);
      // Async prep may outlive a page/zoom/document swap; only report if the same generation and canvas are still current.
      if (cropGeneration.current !== generation || displayedCanvas.current !== canvas) return;
      setNotice('');
      onSelectAsk({
        rect: anchorViewportRect,
        image: dataUrl,
        source: {
          surface: 'pdf',
          rootId: location.rootId,
          path: location.path,
          title: title.slice(0, 180),
          page: pageNumber,
          quote: `第 ${pageNumber} 页框选区域`,
          contextSnippet,
          rect: mapped.norm,
        },
      });
    } catch (err) {
      if (cropGeneration.current !== generation) return;
      setNotice(message(err));
    } finally {
      if (cropped) releaseCanvas(cropped);
    }
  }

  return (
    <div className="studio-doc-pane">
      <div className="studio-doc-toolbar">
        <div className="studio-doc-actions">
          <button type="button" className="quiet-button" aria-label="上一页" disabled={!pdf || number <= 1} onClick={() => turn(number - 1)}>
            <ChevronLeft size={15} />
          </button>
          <span className="studio-pdf-pages">{pdf ? `${number} / ${pdf.numPages}` : '…'}</span>
          <button type="button" className="quiet-button" aria-label="下一页" disabled={!pdf || number >= pdf.numPages} onClick={() => turn(number + 1)}>
            <ChevronRight size={15} />
          </button>
        </div>
        <div className="studio-doc-actions">
          <button type="button" className="quiet-button" aria-label="缩小" disabled={zoom <= 0.6} onClick={() => setZoom((z) => Math.max(0.6, Math.round((z - 0.15) * 100) / 100))}>
            <ZoomOut size={14} />
          </button>
          <span className="studio-pdf-pages">{Math.round(zoom * 100)}%</span>
          <button type="button" className="quiet-button" aria-label="放大" disabled={zoom >= 2.5} onClick={() => setZoom((z) => Math.min(2.5, Math.round((z + 0.15) * 100) / 100))}>
            <ZoomIn size={14} />
          </button>
          <button
            type="button"
            className={cropping ? 'quiet-button is-active-toggle' : 'quiet-button'}
            aria-pressed={cropping}
            disabled={!pdf}
            onClick={() => {
              setNotice('');
              setCropping((v) => !v);
              setCropBox(null);
            }}
          >
            <Crop size={14} /> {cropping ? '取消框选' : '框选提问'}
          </button>
        </div>
      </div>

      {cropping && !notice && <div className="studio-doc-banner studio-crop-hint">在下方 PDF 上拖动框选公式或图表，松开后选择提问模板（Esc 取消）。</div>}
      {notice && <div className="studio-doc-banner studio-crop-hint" role="status">{notice}</div>}
      {error && <div className="studio-doc-banner is-error" role="alert">{error}</div>}
      {!pdf && !error && <p className="studio-doc-empty">正在加载 PDF…</p>}

      {pdf && (
        <div
          ref={scrollRef}
          className="studio-pdf-scroll"
          onScroll={(event) => {
            scrollTopRef.current = event.currentTarget.scrollTop;
            onSessionRef.current?.({ page, zoom, scrollTop: scrollTopRef.current });
          }}
        >
          <div
            ref={stageRef}
            className="pdf-page-stage"
            style={rendered ? { width: `${rendered.width}px`, height: `${rendered.height}px` } : undefined}
            onMouseUp={() => {
              if (cropping || !ready) return;
              const sel = window.getSelection();
              const extracted = extractSelectionWithTex(sel, textHost.current);
              if (!extracted || !stageRef.current) return;
              const stageRect = stageRef.current.getBoundingClientRect();
              const x = Math.max(0, Math.min(1, (extracted.rect.left - stageRect.left) / stageRect.width));
              const y = Math.max(0, Math.min(1, (extracted.rect.top - stageRect.top) / stageRect.height));
              const w = Math.max(0.01, Math.min(1 - x, extracted.rect.width / stageRect.width));
              const h = Math.max(0.01, Math.min(1 - y, extracted.rect.height / stageRect.height));
              onSelectAsk({
                rect: extracted.rect,
                source: {
                  surface: 'pdf',
                  rootId: location.rootId,
                  path: location.path,
                  title: title.slice(0, 180),
                  page: number,
                  quote: extracted.text.slice(0, 3500),
                  contextSnippet: shownPageText || extracted.text.slice(0, 2000),
                  rect: { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)), w: Number(w.toFixed(4)), h: Number(h.toFixed(4)) },
                },
              });
            }}
          >
            <div ref={canvasHost} className="pdf-canvas-host" />
            <div ref={textHost} className="pdf-text-host" hidden={cropping} style={ready ? undefined : { pointerEvents: 'none' }} />

            {/* Persistent colored PDF highlight boxes for every anchored card on this page */}
            {pageHighlights.map((card) => {
              const r = card.source.rect!;
              const preview = cardPreviewText(card);
              return (
                <button
                  key={card.id}
                  type="button"
                  className="studio-pdf-mark"
                  aria-label={`打开关联卡片：${card.title}`}
                  style={{
                    left: `${r.x * 100}%`,
                    top: `${r.y * 100}%`,
                    width: `${r.w * 100}%`,
                    height: `${r.h * 100}%`,
                    ['--mark-color' as string]: card.color,
                  }}
                  onClick={() => onOpenCard(card.id)}
                  onMouseMove={(e) => onHoverPreview({ text: preview, x: e.clientX, y: e.clientY })}
                  onMouseLeave={() => onHoverPreview(null)}
                />
              );
            })}

            {cropping && (
              <div
                className="pdf-crop-overlay"
                role="application"
                aria-label="框选 PDF 区域提问"
                onPointerDown={(event) => {
                  if (event.button !== 0 || !ready || !stageRef.current) return;
                  event.preventDefault();
                  event.currentTarget.setPointerCapture(event.pointerId);
                  const rect = stageRef.current.getBoundingClientRect();
                  const sx = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
                  const sy = Math.max(0, Math.min(rect.height, event.clientY - rect.top));
                  cropDrag.current = { startX: sx, startY: sy, pointerId: event.pointerId };
                  setCropBox({ x: sx, y: sy, w: 0, h: 0 });
                }}
                onPointerMove={(event) => {
                  const drag = cropDrag.current;
                  if (!drag || drag.pointerId !== event.pointerId || !stageRef.current) return;
                  const rect = stageRef.current.getBoundingClientRect();
                  setCropBox(normalizeDragBox(drag.startX, drag.startY, event.clientX - rect.left, event.clientY - rect.top, rect.width, rect.height));
                }}
                onPointerUp={(event) => {
                  const drag = cropDrag.current;
                  if (!drag || drag.pointerId !== event.pointerId || !stageRef.current) return;
                  cropDrag.current = null;
                  const rect = stageRef.current.getBoundingClientRect();
                  const finalBox = normalizeDragBox(drag.startX, drag.startY, event.clientX - rect.left, event.clientY - rect.top, rect.width, rect.height);
                  const viewportRect = new DOMRect(rect.left + finalBox.x, rect.top + finalBox.y, finalBox.w, finalBox.h);
                  void completeCrop(finalBox, viewportRect);
                }}
                onPointerCancel={() => {
                  cropDrag.current = null;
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
      )}
    </div>
  );
}
