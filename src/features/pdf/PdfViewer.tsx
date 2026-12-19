import { useCallback, useEffect, useRef, useState } from 'react';
import { getDocument, GlobalWorkerOptions, TextLayer } from 'pdfjs-dist';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { FileLocation } from '../../../shared/actions.ts';
import type { AiAnchor, AiRect, Provider } from '../../../shared/ai.ts';
import type { Home } from '../../../shared/home.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { isPagesDemo, message } from '../../services/api.ts';
import { ReaderAssistant } from '../ai/ReaderAssistant.tsx';
import type { AssistantJumpTarget, IncomingAiPayload } from '../ai/Assistant.tsx';
import { prepareImage } from '../ai/images.ts';
import { SelectionMenu, type SelectionMenuAnchor } from '../ai/SelectionMenu.tsx';
import { extractSelectionWithTex } from '../ai/selectionTex.ts';
import { RelatedAnswersButton } from '../ai/RelatedAnswersButton.tsx';
import { loadPdf } from '../../services/fileApi.ts';
import { cropCanvasRegion, mapBoxToCanvasPixels, normalizeDragBox, type LocalBox } from './crop.ts';

type ReviewAnchor = NonNullable<NonNullable<Home['reviewItems']>[number]['anchor']>;

GlobalWorkerOptions.workerSrc = workerUrl;

function releaseCanvas(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
}

export default function PdfViewer({
  location,
  title,
  lastPage,
  initialAnchor,
  initialAnchorNonce,
  courseContext,
  remember,
  onAddAnchor,
  onOpenAnchor,
  onOpenStudio,
  close,
}: {
  location: FileLocation;
  title: string;
  lastPage: number;
  initialAnchor?: AiAnchor;
  initialAnchorNonce?: number;
  courseContext?: { id: string; name: string };
  remember: (page: number) => Promise<boolean>;
  onAddAnchor?: (kind: 'review' | 'mistake', itemTitle: string, anchor: ReviewAnchor) => Promise<boolean>;
  onOpenAnchor?: (anchor: AiAnchor) => void;
  onOpenStudio?: () => void;
  close: () => void;
}) {
  const [assistant, setAssistant] = useState(false);
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(initialAnchor?.page ?? lastPage);
  const [zoom, setZoom] = useState(1);
  const [loadError, setLoadError] = useState('');
  const [renderError, setRenderError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [anchorNotice, setAnchorNotice] = useState('');
  const [pageJump, setPageJump] = useState('');
  const [saving, setSaving] = useState(false);
  const [cropping, setCropping] = useState(false);
  const [cropBox, setCropBox] = useState<LocalBox | null>(null);
  const [selectionMenu, setSelectionMenu] = useState<(SelectionMenuAnchor & { normRect?: AiRect }) | null>(null);
  const [incoming, setIncoming] = useState<IncomingAiPayload>();
  const [jumpTarget, setJumpTarget] = useState<AssistantJumpTarget>();
  const [liveAnchors, setLiveAnchors] = useState<AiAnchor[]>([]);
  const [highlight, setHighlight] = useState<{ page: number; rect?: AiRect; nonce: number } | null>(() =>
    initialAnchor?.page ? { page: initialAnchor.page, rect: initialAnchor.rect, nonce: 1 } : null,
  );

  const pageView = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasHost = useRef<HTMLDivElement>(null);
  const textLayerHost = useRef<HTMLDivElement>(null);
  const displayedCanvas = useRef<HTMLCanvasElement | undefined>(undefined);
  const cropDrag = useRef<{ startX: number; startY: number; pointerId: number } | null>(null);
  const seqRef = useRef(0);

  const [rendered, setRendered] = useState<{ number: number; zoom: number; width: number; height: number }>();
  const number = pdf ? Math.max(1, Math.min(pdf.numPages, page)) : 1;

  useEffect(() => { setPage(lastPage); }, [lastPage]);

  useEffect(() => {
    if (!initialAnchor?.page) return;
    setPage(initialAnchor.page);
    setHighlight({ page: initialAnchor.page, rect: initialAnchor.rect, nonce: initialAnchorNonce ?? Date.now() });
    setAnchorNotice(initialAnchor.rect ? `已定位到第 ${initialAnchor.page} 页框选位置` : `已定位到第 ${initialAnchor.page} 页`);
  }, [initialAnchor, initialAnchorNonce]);

  const turnRef = useRef<(next: number) => Promise<void>>(async () => {});
  useEffect(() => {
    if (!pdf) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && cropping) {
        event.preventDefault();
        event.stopPropagation();
        cropDrag.current = null;
        setCropBox(null);
        setCropping(false);
        return;
      }
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.target instanceof HTMLElement && (event.target.isContentEditable || !!event.target.closest('input, textarea, select'))) return;
      if ((event.key === 'ArrowLeft' || event.key === 'PageUp') && !saving && number > 1) {
        event.preventDefault();
        void turnRef.current(number - 1);
      } else if ((event.key === 'ArrowRight' || event.key === 'PageDown') && !saving && number < pdf!.numPages) {
        event.preventDefault();
        void turnRef.current(number + 1);
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        setZoom((z) => Math.min(3, Math.round((z + 0.25) * 100) / 100));
      } else if (event.key === '-') {
        event.preventDefault();
        setZoom((z) => Math.max(0.5, Math.round((z - 0.25) * 100) / 100));
      } else if (event.key === '0') {
        event.preventDefault();
        setZoom(1);
      }
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [pdf, number, saving, cropping]);

  useEffect(() => {
    let done = false;
    let request: PDFDocumentLoadingTask | undefined;
    const controller = new AbortController();
    void loadPdf(location, controller.signal).then(async (data) => {
      if (done) return;
      request = getDocument({
        data, useWasm: true, enableXfa: false, useSystemFonts: true,
        cMapUrl: new URL(import.meta.env.BASE_URL + 'pdf-assets/cmaps/', document.baseURI).href, cMapPacked: true,
        standardFontDataUrl: new URL(import.meta.env.BASE_URL + 'pdf-assets/standard_fonts/', document.baseURI).href,
        wasmUrl: new URL(import.meta.env.BASE_URL + 'pdf-assets/wasm/', document.baseURI).href,
      });
      const loadedPdf = await request.promise;
      if (!done) setPdf(loadedPdf);
    }).catch((failure) => { if (!done) setLoadError(message(failure)); });
    return () => {
      done = true;
      controller.abort();
      if (request) void request.destroy().catch(() => {});
    };
  }, [location]);

  useEffect(() => () => {
    if (displayedCanvas.current) releaseCanvas(displayedCanvas.current);
    displayedCanvas.current = undefined;
  }, [pdf]);

  // Render PDF Canvas + Official PDF.js TextLayer
  useEffect(() => {
    let done = false;
    let prefetch: number | undefined;
    let renderTask: RenderTask | undefined;
    let textLayerTask: TextLayer | undefined;
    const host = canvasHost.current;
    const textHost = textLayerHost.current;
    const view = pageView.current;
    if (!pdf || !host || !textHost || !view) return;
    setRenderError('');
    setSelectionMenu(null);

    void pdf.getPage(number).then(async (entry) => {
      if (done) return;
      const canvas = document.createElement('canvas');
      try {
        const viewport = entry.getViewport({ scale: zoom });
        if (!Number.isFinite(viewport.width * viewport.height) || viewport.width <= 0 || viewport.height <= 0) {
          throw new Error('PDF 页面的尺寸无效。');
        }
        const cssWidth = Math.min(10000, viewport.width);
        const cssHeight = Math.min(10000, viewport.height);
        const scale = Math.min(
          devicePixelRatio,
          5000 / viewport.width,
          5000 / viewport.height,
          Math.sqrt(12_000_000 / viewport.width / viewport.height),
        );
        // Keep the displayed canvas intact until the new render is complete.
        canvas.ariaLabel = 'PDF 第 ' + number + ' 页';
        canvas.width = Math.max(1, Math.floor(viewport.width * scale));
        canvas.height = Math.max(1, Math.floor(viewport.height * scale));
        canvas.style.width = cssWidth + 'px';
        canvas.style.height = cssHeight + 'px';
        renderTask = entry.render({ canvas, viewport, transform: [scale, 0, 0, scale, 0, 0], annotationMode: 0 });
        await renderTask.promise;
        if (done) return;

        const previous = displayedCanvas.current;
        host.replaceChildren(canvas);
        displayedCanvas.current = canvas;
        if (previous?.ariaLabel !== canvas.ariaLabel) view.scrollTo(0, 0);
        if (previous) releaseCanvas(previous);
        setRendered({ number, zoom, width: cssWidth, height: cssHeight });

        // Render official PDF.js TextLayer aligned over the canvas
        const layerEl = document.createElement('div');
        layerEl.className = 'textLayer';
        layerEl.style.setProperty('--total-scale-factor', String(viewport.scale));
        layerEl.style.width = cssWidth + 'px';
        layerEl.style.height = cssHeight + 'px';
        const textContent = await entry.getTextContent();
        if (done) return;
        textLayerTask = new TextLayer({
          textContentSource: textContent,
          container: layerEl,
          viewport,
        });
        await textLayerTask.render();
        if (done) return;
        textHost.replaceChildren(layerEl);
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
    }).catch((failure) => { if (!done) setRenderError(message(failure)); });

    return () => {
      done = true;
      if (prefetch !== undefined) cancelIdleCallback(prefetch);
      renderTask?.cancel();
      textLayerTask?.cancel();
    };
  }, [pdf, number, zoom]);

  // Track PDF TextLayer selection for floating selection menu
  useEffect(() => {
    if (cropping) {
      setSelectionMenu(null);
      return;
    }
    const capture = () => {
      const sel = window.getSelection();
      const extracted = extractSelectionWithTex(sel, textLayerHost.current);
      if (!extracted || !stageRef.current) {
        if (!sel || sel.isCollapsed) setSelectionMenu(null);
        return;
      }
      const stageRect = stageRef.current.getBoundingClientRect();
      let normRect: AiRect | undefined;
      if (stageRect.width > 0 && stageRect.height > 0) {
        const x = Math.max(0, Math.min(1, (extracted.rect.left - stageRect.left) / stageRect.width));
        const y = Math.max(0, Math.min(1, (extracted.rect.top - stageRect.top) / stageRect.height));
        const w = Math.max(0.01, Math.min(1 - x, extracted.rect.width / stageRect.width));
        const h = Math.max(0.01, Math.min(1 - y, extracted.rect.height / stageRect.height));
        normRect = {
          x: Number(x.toFixed(4)),
          y: Number(y.toFixed(4)),
          w: Number(w.toFixed(4)),
          h: Number(h.toFixed(4)),
        };
      }
      setSelectionMenu({ text: extracted.text, rect: extracted.rect, normRect });
    };
    document.addEventListener('selectionchange', capture);
    return () => document.removeEventListener('selectionchange', capture);
  }, [cropping]);

  // Scroll highlight box into view after target page finishes rendering
  useEffect(() => {
    if (!highlight || highlight.page !== number || rendered?.number !== number) return;
    const box = stageRef.current?.querySelector<HTMLElement>('.pdf-anchor-highlight');
    box?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [highlight, number, rendered]);

  const turn = useCallback(async (next: number) => {
    setPage(next);
    setSaving(true);
    setSaveError('');
    try {
      if (!await remember(next)) setSaveError('页码尚未保存。返回课程查看保存状态。');
    } catch (failure) {
      setSaveError(message(failure));
    } finally {
      setSaving(false);
    }
  }, [remember]);

  turnRef.current = turn;
  const rendering = !!pdf && !renderError && (rendered?.number !== number || rendered?.zoom !== zoom);

  async function finishCrop(box: LocalBox) {
    const stage = stageRef.current;
    const canvas = displayedCanvas.current;
    setCropBox(null);
    setCropping(false);
    if (!stage || !canvas || rendering || renderError) return;
    const rect = stage.getBoundingClientRect();
    const mapped = mapBoxToCanvasPixels(box, rect.width, rect.height, canvas.width, canvas.height);
    if (!mapped) {
      setAnchorNotice('框选区域太小，已取消。');
      return;
    }
    try {
      const croppedCanvas = cropCanvasRegion(canvas, mapped);
      const dataUrl = await prepareImage(croppedCanvas);
      releaseCanvas(croppedCanvas);
      const anchor: AiAnchor = {
        kind: 'pdf',
        rootId: location.rootId,
        path: location.path,
        title: title.slice(0, 180),
        page: number,
        rect: mapped.norm,
      };
      setAssistant(true);
      setIncoming({ id: ++seqRef.current, image: dataUrl, anchor });
      setAnchorNotice(`已截取第 ${number} 页选区并加入 AI 草稿。`);
    } catch (err) {
      setAnchorNotice(message(err));
    }
  }

  function askFromPdfSelection(selectedText: string, normRect?: AiRect) {
    const anchor: AiAnchor = {
      kind: 'pdf',
      rootId: location.rootId,
      path: location.path,
      title: title.slice(0, 180),
      page: number,
      excerpt: selectedText.replace(/\s+/gu, ' ').trim().slice(0, 240),
      ...(normRect ? { rect: normRect } : {}),
    };
    setAssistant(true);
    setIncoming({
      id: ++seqRef.current,
      text: `${title} · 第 ${number} 页\n${selectedText}`,
      anchor,
    });
    setSelectionMenu(null);
  }

  function handleJumpAnchor(anchor: AiAnchor) {
    if (anchor.kind === 'pdf' && anchor.rootId === location.rootId && anchor.path === location.path) {
      const targetPage = pdf ? Math.max(1, Math.min(pdf.numPages, anchor.page ?? 1)) : (anchor.page ?? 1);
      setHighlight({ page: targetPage, rect: anchor.rect, nonce: Date.now() });
      setAnchorNotice(anchor.rect ? `已定位到第 ${targetPage} 页选区` : `已定位到第 ${targetPage} 页`);
      if (targetPage !== number) void turn(targetPage);
      return;
    }
    onOpenAnchor?.(anchor);
  }

  const activeHighlightRect = highlight && highlight.page === number ? highlight.rect : undefined;

  return <Dialog title={title} className="reader-dialog" onClose={() => { if (!saving) close(); }}>
    <div className="file-viewer form">
      <p className="muted preserve-lines">{location.path}</p>
      {loadError && <p className="error" role="alert">{loadError}</p>}
      {renderError && <p className="error" role="alert">{renderError}</p>}
      {saveError && <p className="error" role="alert">{saveError}</p>}
      {pdf ? <>
        <div className="row">
          <button type="button" title="上一页 (←)" disabled={saving || number <= 1} onClick={() => void turn(number - 1)}>上一页</button>
          <span role="status">第 {number} / {pdf.numPages} 页</span>
          <button type="button" title="下一页 (→)" disabled={saving || number >= pdf.numPages} onClick={() => void turn(number + 1)}>下一页</button>
          {pdf.numPages > 2 && <form className="pdf-jump-form" onSubmit={(event) => {
            event.preventDefault();
            const parsed = Number.parseInt(pageJump, 10);
            if (Number.isFinite(parsed) && parsed >= 1 && parsed <= pdf.numPages) {
              setPageJump('');
              void turn(parsed);
            }
          }}>
            <input type="number" className="pdf-jump-input" aria-label="跳转页码" min={1} max={pdf.numPages}
              placeholder="跳页" value={pageJump} disabled={saving}
              onChange={(event) => setPageJump(event.target.value)} />
          </form>}
          <button type="button" title="缩小 (-)" disabled={zoom <= .5} onClick={() => setZoom(Math.max(.5, zoom - .25))}>缩小</button>
          <span>{Math.round(zoom * 100)}%</span>
          <button type="button" title="放大 (+)" disabled={zoom >= 3} onClick={() => setZoom(Math.min(3, zoom + .25))}>放大</button>
          {!isPagesDemo && (
            <>
              <button
                type="button"
                aria-pressed={cropping}
                disabled={rendering || !!renderError}
                onClick={() => {
                  setCropping((v) => !v);
                  setCropBox(null);
                  setSelectionMenu(null);
                }}
              >
                {cropping ? '取消框选' : '区域截图'}
              </button>
              <button aria-pressed={assistant} onClick={() => setAssistant(!assistant)}>问 AI</button>
              {onOpenStudio && <button type="button" className="primary" onClick={onOpenStudio}>精读画布</button>}
              <RelatedAnswersButton
                location={location}
                currentPage={number}
                liveAnchors={liveAnchors}
                onSelect={(hit: { provider?: Provider; threadId?: string; turnIndex: number }) => {
                  setAssistant(true);
                  setJumpTarget({ id: ++seqRef.current, ...hit });
                }}
              />
            </>
          )}
          {onAddAnchor && <>
            <button type="button" className="quiet-button" disabled={saving} onClick={async () => {
              const saved = await onAddAnchor('review', `${title} · 第 ${number} 页`.slice(0, 240), {
                kind: 'pdf',
                location: { rootId: location.rootId, path: location.path },
                title: title.slice(0, 160),
                page: number,
              });
              if (saved) setAnchorNotice(`已将第 ${number} 页加入复习清单`);
              else setAnchorNotice('未保存。请检查工作区状态或是否已达 300 条上限，已有记录已保留。');
            }}>本页加入复习</button>
            <button type="button" className="quiet-button" disabled={saving} onClick={async () => {
              const saved = await onAddAnchor('mistake', `${title} · 第 ${number} 页`.slice(0, 240), {
                kind: 'pdf',
                location: { rootId: location.rootId, path: location.path },
                title: title.slice(0, 160),
                page: number,
              });
              if (saved) setAnchorNotice(`已将第 ${number} 页记入错题本`);
              else setAnchorNotice('未保存。请检查工作区状态或是否已达 300 条上限，已有记录已保留。');
            }}>本页记入错题</button>
          </>}
          {anchorNotice && <small role="status" className="muted">{anchorNotice}</small>}
        </div>
        {cropping && (
          <div className="pdf-crop-banner" role="status">
            在下方 PDF 页面拖动框选要发送给 AI 的公式或图表区域（按 Esc 取消）。
          </div>
        )}
        <div className="pdf-viewport">
          <div className="pdf-page" ref={pageView} aria-busy={rendering}>
            <div
              ref={stageRef}
              className="pdf-page-stage"
              style={rendered ? { width: `${rendered.width}px`, height: `${rendered.height}px` } : undefined}
            >
              <div ref={canvasHost} className="pdf-canvas-host" />
              <div ref={textLayerHost} className="pdf-text-host" hidden={cropping} />
              {activeHighlightRect && (
                <div
                  key={highlight?.nonce}
                  className="pdf-anchor-highlight"
                  aria-label="已定位的原文区域"
                  style={{
                    left: `${activeHighlightRect.x * 100}%`,
                    top: `${activeHighlightRect.y * 100}%`,
                    width: `${activeHighlightRect.w * 100}%`,
                    height: `${activeHighlightRect.h * 100}%`,
                  }}
                />
              )}
              {cropping && (
                <div
                  className="pdf-crop-overlay"
                  role="application"
                  aria-label="框选 PDF 截图区域"
                  onPointerDown={(event) => {
                    if (event.button !== 0 || !stageRef.current) return;
                    event.preventDefault();
                    event.currentTarget.setPointerCapture(event.pointerId);
                    const rect = stageRef.current.getBoundingClientRect();
                    const startX = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
                    const startY = Math.max(0, Math.min(rect.height, event.clientY - rect.top));
                    cropDrag.current = { startX, startY, pointerId: event.pointerId };
                    setCropBox({ x: startX, y: startY, w: 0, h: 0 });
                  }}
                  onPointerMove={(event) => {
                    const drag = cropDrag.current;
                    if (!drag || drag.pointerId !== event.pointerId || !stageRef.current) return;
                    const rect = stageRef.current.getBoundingClientRect();
                    setCropBox(normalizeDragBox(
                      drag.startX,
                      drag.startY,
                      event.clientX - rect.left,
                      event.clientY - rect.top,
                      rect.width,
                      rect.height,
                    ));
                  }}
                  onPointerUp={(event) => {
                    const drag = cropDrag.current;
                    if (!drag || drag.pointerId !== event.pointerId || !stageRef.current) return;
                    cropDrag.current = null;
                    const rect = stageRef.current.getBoundingClientRect();
                    const finalBox = normalizeDragBox(
                      drag.startX,
                      drag.startY,
                      event.clientX - rect.left,
                      event.clientY - rect.top,
                      rect.width,
                      rect.height,
                    );
                    void finishCrop(finalBox);
                  }}
                  onPointerCancel={() => {
                    cropDrag.current = null;
                    setCropBox(null);
                  }}
                >
                  {cropBox && cropBox.w > 0 && cropBox.h > 0 && (
                    <div
                      className="pdf-crop-selection"
                      style={{
                        left: `${cropBox.x}px`,
                        top: `${cropBox.y}px`,
                        width: `${cropBox.w}px`,
                        height: `${cropBox.h}px`,
                      }}
                    />
                  )}
                </div>
              )}
            </div>
          </div>
          {rendering && <span className="pdf-render-status" role="status">正在渲染第 {number} 页…</span>}
        </div>
        <SelectionMenu
          anchor={selectionMenu}
          onAskAi={!isPagesDemo && selectionMenu ? () => askFromPdfSelection(selectionMenu.text, selectionMenu.normRect) : undefined}
          onReview={onAddAnchor && selectionMenu ? () => {
            const excerpt = selectionMenu.text.replace(/\s+/gu, ' ').trim().slice(0, 220);
            void onAddAnchor('review', `${title} · 第 ${number} 页 · ${excerpt}`.slice(0, 240), {
              kind: 'pdf',
              location: { rootId: location.rootId, path: location.path },
              title: title.slice(0, 160),
              page: number,
              excerpt,
            }).then((saved) => setAnchorNotice(saved ? `已将第 ${number} 页选区加入复习` : '未保存，请检查上限。'));
            setSelectionMenu(null);
          } : undefined}
          onMistake={onAddAnchor && selectionMenu ? () => {
            const excerpt = selectionMenu.text.replace(/\s+/gu, ' ').trim().slice(0, 220);
            void onAddAnchor('mistake', `${title} · 第 ${number} 页 · ${excerpt}`.slice(0, 240), {
              kind: 'pdf',
              location: { rootId: location.rootId, path: location.path },
              title: title.slice(0, 160),
              page: number,
              excerpt,
            }).then((saved) => setAnchorNotice(saved ? `已将第 ${number} 页选区记入错题` : '未保存，请检查上限。'));
            setSelectionMenu(null);
          } : undefined}
          onCopy={selectionMenu ? () => {
            void navigator.clipboard.writeText(selectionMenu.text).then(
              () => setAnchorNotice('已复制选中文字'),
              () => setAnchorNotice('无法复制，请按 Ctrl+C 手动复制。'),
            );
            setSelectionMenu(null);
          } : undefined}
          onDismiss={() => setSelectionMenu(null)}
        />
      </> : !loadError && <p role="status">正在加载 PDF…</p>}
    </div>
    {pdf && <ReaderAssistant
      mode="reader"
      open={assistant}
      close={() => setAssistant(false)}
      courseContext={courseContext}
      sourceLocation={location}
      incoming={incoming}
      jumpTarget={jumpTarget}
      cropping={cropping}
      onStartCrop={() => {
        setCropping((v) => !v);
        setCropBox(null);
        setSelectionMenu(null);
      }}
      onJumpAnchor={handleJumpAnchor}
      onAnchorsChanged={setLiveAnchors}
      pageImage={() => rendering || renderError ? null : displayedCanvas.current ?? null}
      quote={async () => {
        const selected = extractSelectionWithTex(window.getSelection(), textLayerHost.current);
        if (selected?.text) {
          return {
            text: `${title} · 第 ${number} 页\n${selected.text}`,
            anchor: {
              kind: 'pdf',
              rootId: location.rootId,
              path: location.path,
              title: title.slice(0, 180),
              page: number,
              excerpt: selected.text.slice(0, 240),
            },
          };
        }
        const entry = await pdf.getPage(number);
        const text = (await entry.getTextContent()).items.map((item) => 'str' in item ? item.str : '').join(' ').trim();
        if (!text) throw Error('当前页没有可提取文字，扫描件需要先做 OCR。');
        return {
          text: title + ' · 第 ' + number + ' 页\n' + text,
          anchor: {
            kind: 'pdf',
            rootId: location.rootId,
            path: location.path,
            title: title.slice(0, 180),
            page: number,
            excerpt: text.slice(0, 240),
          },
        };
      }}
    />}
  </Dialog>;
}
