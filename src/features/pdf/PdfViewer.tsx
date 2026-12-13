import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getDocument, GlobalWorkerOptions, TextLayer } from 'pdfjs-dist';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { ListTree, Maximize2, ScrollText } from 'lucide-react';
import type { FileLocation } from '../../../shared/actions.ts';
import type { AiPreferences, SourceAnchor } from '../../../shared/ai.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { message } from '../../services/api.ts';
import { pdfUrl } from '../../services/fileApi.ts';
import { InlineAskBar } from '../ai/InlineAskBar.tsx';
import type { DocumentContextSnapshot, InlineAskAction } from '../workbench/types.ts';

GlobalWorkerOptions.workerSrc = workerUrl;

type OutlineEntry = { title: string; page: number; depth: number };

async function flattenOutline(
  pdf: PDFDocumentProxy,
  items: Awaited<ReturnType<PDFDocumentProxy['getOutline']>>,
  depth = 0,
  acc: OutlineEntry[] = [],
): Promise<OutlineEntry[]> {
  if (!items || acc.length >= 200) return acc;
  for (const item of items) {
    if (acc.length >= 200) break;
    let page = 1;
    try {
      const dest = typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest;
      if (Array.isArray(dest) && dest[0]) {
        const index = await pdf.getPageIndex(dest[0] as Parameters<PDFDocumentProxy['getPageIndex']>[0]);
        page = index + 1;
      }
    } catch {
      // Fallback to page 1 if destination cannot be resolved
    }
    acc.push({ title: item.title.trim() || '未命名章节', page, depth });
    if (item.items?.length) await flattenOutline(pdf, item.items, depth + 1, acc);
  }
  return acc;
}

async function renderPageInto(
  pdf: PDFDocumentProxy,
  entry: PDFPageProxy,
  pageNumber: number,
  zoom: number,
  host: HTMLElement,
  onJumpPage: (page: number) => void,
  cancelled: () => boolean,
  onTask: (task: RenderTask) => void,
): Promise<string> {
  const viewport = entry.getViewport({ scale: zoom });
  if (!Number.isFinite(viewport.width * viewport.height) || viewport.width <= 0 || viewport.height <= 0) {
    throw new Error('PDF 页面的尺寸无效。');
  }
  const scale = Math.min(
    window.devicePixelRatio || 1,
    5000 / viewport.width,
    5000 / viewport.height,
    Math.sqrt(12_000_000 / viewport.width / viewport.height),
  );
  const wrapper = document.createElement('div');
  wrapper.className = 'pdf-page-frame';
  wrapper.style.width = Math.min(10000, viewport.width) + 'px';
  wrapper.style.height = Math.min(10000, viewport.height) + 'px';

  const canvas = document.createElement('canvas');
  canvas.ariaLabel = 'PDF 第 ' + pageNumber + ' 页';
  canvas.width = Math.max(1, Math.floor(viewport.width * scale));
  canvas.height = Math.max(1, Math.floor(viewport.height * scale));
  canvas.style.width = wrapper.style.width;
  canvas.style.height = wrapper.style.height;
  wrapper.appendChild(canvas);

  const task = entry.render({ canvas, viewport, transform: [scale, 0, 0, scale, 0, 0], annotationMode: 0 });
  onTask(task);
  await task.promise;
  if (cancelled()) return '';

  let extractedText = '';
  try {
    const textContent = await entry.getTextContent();
    if (cancelled()) return '';
    extractedText = textContent.items
      .map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : ''))
      .join('')
      .replace(/[ \t]+\n/gu, '\n')
      .trim();

    const textDiv = document.createElement('div');
    textDiv.className = 'pdf-text-layer';
    textDiv.style.setProperty('--scale-factor', String(zoom));
    wrapper.appendChild(textDiv);
    const layer = new TextLayer({ textContentSource: textContent, container: textDiv, viewport });
    await layer.render();
  } catch {
    // Keep rendered canvas intact even if text layer extraction fails on scanned pages
  }

  try {
    const annotations = await entry.getAnnotations({ intent: 'display' });
    if (!cancelled() && annotations.length > 0) {
      const linkLayer = document.createElement('div');
      linkLayer.className = 'pdf-link-layer';
      for (const ann of annotations) {
        if (ann.subtype !== 'Link' || !Array.isArray(ann.rect) || ann.rect.length !== 4) continue;
        const [x1, y1] = viewport.convertToViewportPoint(ann.rect[0], ann.rect[1]);
        const [x2, y2] = viewport.convertToViewportPoint(ann.rect[2], ann.rect[3]);
        const left = Math.min(x1, x2);
        const top = Math.min(y1, y2);
        const width = Math.abs(x2 - x1);
        const height = Math.abs(y2 - y1);
        if (width < 2 || height < 2) continue;

        if (ann.dest) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'pdf-link-hotspot';
          btn.ariaLabel = '跳转到 PDF 内部目录位置';
          btn.style.left = left + 'px';
          btn.style.top = top + 'px';
          btn.style.width = width + 'px';
          btn.style.height = height + 'px';
          btn.addEventListener('click', () => {
            void (async () => {
              try {
                const dest = typeof ann.dest === 'string' ? await pdf.getDestination(ann.dest) : ann.dest;
                if (Array.isArray(dest) && dest[0]) {
                  const idx = await pdf.getPageIndex(dest[0] as Parameters<PDFDocumentProxy['getPageIndex']>[0]);
                  onJumpPage(idx + 1);
                }
              } catch { /* ignore invalid internal dest */ }
            })();
          });
          linkLayer.appendChild(btn);
        } else if (typeof ann.url === 'string' && /^https?:\/\//iu.test(ann.url)) {
          const a = document.createElement('a');
          a.className = 'pdf-link-hotspot';
          a.href = ann.url;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.ariaLabel = '打开外部链接 ' + ann.url;
          a.style.left = left + 'px';
          a.style.top = top + 'px';
          a.style.width = width + 'px';
          a.style.height = height + 'px';
          linkLayer.appendChild(a);
        }
      }
      if (linkLayer.childElementCount > 0) wrapper.appendChild(linkLayer);
    }
  } catch {
    // Ignore annotation layer failure
  }

  if (!cancelled()) {
    const previousLabel = host.querySelector('canvas')?.ariaLabel;
    host.replaceChildren(wrapper);
    if (previousLabel !== canvas.ariaLabel) host.scrollTo(0, 0);
  }
  return extractedText;
}

function ContinuousPdfPage({ pdf, pageNumber, zoom, onJumpPage, onVisible }: {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  zoom: number;
  onJumpPage: (page: number) => void;
  onVisible: (pageNumber: number, text: string) => void;
}) {
  const slotRef = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(pageNumber <= 3);
  const [text, setText] = useState('');

  useEffect(() => {
    const element = slotRef.current;
    if (!element) return;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      if (entry.isIntersecting) setInView(true);
      if (entry.intersectionRatio >= 0.45) onVisible(pageNumber, text);
    }, { rootMargin: '320px 0px', threshold: [0, 0.45] });
    observer.observe(element);
    return () => observer.disconnect();
  }, [pageNumber, onVisible, text]);

  useEffect(() => {
    if (!inView || !slotRef.current) return;
    let disposed = false;
    let task: RenderTask | undefined;
    const host = slotRef.current;
    void pdf.getPage(pageNumber).then(async (entry) => {
      if (disposed) return;
      const pageText = await renderPageInto(
        pdf, entry, pageNumber, zoom, host, onJumpPage, () => disposed, (next) => { task = next; },
      );
      if (!disposed) setText(pageText);
    }).catch(() => {});
    return () => { disposed = true; task?.cancel(); };
  }, [pdf, pageNumber, zoom, inView, onJumpPage]);

  return <div className="pdf-continuous-slot" data-page={pageNumber}>
    <div className="pdf-page-badge">第 {pageNumber} 页</div>
    <div ref={slotRef} className="pdf-continuous-canvas-host" style={{ minHeight: Math.round(780 * zoom) + 'px' }} />
  </div>;
}

export default function PdfViewer({
  location, title, lastPage, lastZoom, jumpPage, jumpNonce, embedded = false,
  remember, close, aiPrefs, hasProvider = false, onContextChange, onAsk, onAddReview,
}: {
  location: FileLocation;
  title: string;
  lastPage: number;
  lastZoom?: number;
  jumpPage?: number;
  jumpNonce?: number;
  embedded?: boolean;
  remember: (page: number, zoom?: number) => Promise<boolean>;
  close: () => void;
  aiPrefs?: AiPreferences;
  hasProvider?: boolean;
  onContextChange?: (snapshot: DocumentContextSnapshot) => void;
  onAsk?: (action: InlineAskAction) => void;
  onAddReview?: (prompt: string, anchor: SourceAnchor) => void;
}) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [outline, setOutline] = useState<OutlineEntry[]>([]);
  const [showOutline, setShowOutline] = useState(false);
  const [continuous, setContinuous] = useState(false);
  const [page, setPage] = useState(lastPage);
  const [pageInput, setPageInput] = useState(String(lastPage));
  const [zoom, setZoom] = useState(lastZoom ?? 1);
  const [loadError, setLoadError] = useState('');
  const [renderError, setRenderError] = useState('');
  const [pageText, setPageText] = useState('');
  const [selectionText, setSelectionText] = useState('');
  const pageView = useRef<HTMLDivElement>(null);
  const continuousHost = useRef<HTMLDivElement>(null);
  const [rendered, setRendered] = useState<{ number: number; zoom: number }>();
  const number = pdf ? Math.max(1, Math.min(pdf.numPages, page)) : 1;

  useEffect(() => { setPageInput(String(number)); }, [number]);

  useEffect(() => {
    if (jumpPage && jumpNonce !== undefined) {
      setPage(jumpPage);
      if (continuous) {
        requestAnimationFrame(() => {
          continuousHost.current?.querySelector(`[data-page="${jumpPage}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      }
    }
  }, [jumpPage, jumpNonce, continuous]);

  const currentSection = useMemo(() => {
    let active = '';
    for (const item of outline) {
      if (item.page <= number) active = item.title;
      else break;
    }
    return active;
  }, [outline, number]);

  const outlineText = useMemo(() => (
    outline.slice(0, 60).map((item) => '  '.repeat(Math.min(3, item.depth)) + '- ' + item.title + ' (p.' + item.page + ')').join('\n')
  ), [outline]);

  const currentAnchor: SourceAnchor = useMemo(() => ({
    kind: 'pdf',
    rootId: location.rootId,
    path: location.path,
    title,
    page: number,
    section: currentSection,
    quote: selectionText.slice(0, 1200),
  }), [location.rootId, location.path, title, number, currentSection, selectionText]);

  const contextSnapshot: DocumentContextSnapshot = useMemo(() => ({
    anchor: currentAnchor,
    selectionText,
    sectionText: pageText.slice(0, 12_000),
    outlineText,
  }), [currentAnchor, selectionText, pageText, outlineText]);

  useEffect(() => {
    if (pdf) onContextChange?.(contextSnapshot);
  }, [pdf, contextSnapshot, onContextChange]);

  useEffect(() => {
    let done = false;
    let request: PDFDocumentLoadingTask | undefined;
    setLoadError('');
    setPdf(undefined);
    setOutline([]);
    try {
      request = getDocument({
        url: pdfUrl({ rootId: location.rootId, path: location.path }),
        rangeChunkSize: 65536,
        disableAutoFetch: false,
        useWasm: false,
        enableXfa: false,
        useSystemFonts: true,
        cMapUrl: new URL('/pdf-assets/cmaps/', window.location.origin).href,
        cMapPacked: true,
        standardFontDataUrl: new URL('/pdf-assets/standard_fonts/', window.location.origin).href,
      });
      void request.promise.then(async (document) => {
        if (done) return;
        setPdf(document);
        const rawOutline = await document.getOutline().catch(() => null);
        if (!done && rawOutline?.length) setOutline(await flattenOutline(document, rawOutline));
      }).catch((failure) => { if (!done) setLoadError(message(failure)); });
    } catch (failure) {
      if (!done) setLoadError(message(failure));
    }
    return () => {
      done = true;
      if (request) void request.destroy().catch(() => {});
    };
  }, [location.rootId, location.path]);

  // Immediate non-blocking persistence (server queues PATCHes cleanly without disabling UI)
  const lastSavedRef = useRef<string>('');
  const persistPosition = useCallback((nextPage: number, nextZoom: number) => {
    const sig = nextPage + '@' + nextZoom;
    if (lastSavedRef.current === sig) return;
    lastSavedRef.current = sig;
    void remember(nextPage, nextZoom);
  }, [remember]);

  const jumpTo = useCallback((target: number) => {
    if (!pdf) return;
    const clamped = Math.max(1, Math.min(pdf.numPages, Math.floor(target)));
    setPage(clamped);
    setSelectionText('');
    persistPosition(clamped, zoom);
    if (continuous) {
      requestAnimationFrame(() => {
        continuousHost.current?.querySelector(`[data-page="${clamped}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
  }, [pdf, zoom, persistPosition, continuous]);

  const handleContinuousVisible = useCallback((visiblePage: number, visibleText: string) => {
    setPage(visiblePage);
    if (visibleText) setPageText(visibleText);
    persistPosition(visiblePage, zoom);
  }, [persistPosition, zoom]);

  useEffect(() => {
    if (continuous) return;
    let done = false;
    let renderTask: RenderTask | undefined;
    const view = pageView.current;
    if (!pdf || !view) return;
    setRenderError('');
    void pdf.getPage(number).then(async (entry) => {
      if (done) return;
      const extracted = await renderPageInto(
        pdf, entry, number, zoom, view, jumpTo, () => done, (task) => { renderTask = task; },
      );
      if (done) return;
      setPageText(extracted);
      setRendered({ number, zoom });
    }).catch((failure) => { if (!done) setRenderError(message(failure)); });
    return () => { done = true; renderTask?.cancel(); };
  }, [pdf, number, zoom, continuous, jumpTo]);

  function fitToWidth() {
    const container = continuous ? continuousHost.current : pageView.current;
    if (!pdf || !container) return;
    void pdf.getPage(number).then((entry) => {
      const base = entry.getViewport({ scale: 1 });
      const available = Math.max(280, container.clientWidth - 28);
      const next = Math.max(0.5, Math.min(3, Math.round((available / base.width) * 20) / 20));
      setZoom(next);
      persistPosition(number, next);
    }).catch(() => {});
  }

  function captureSelection() {
    const selected = window.getSelection()?.toString().trim() ?? '';
    if (selected.length >= 2) setSelectionText(selected.slice(0, 4000));
  }

  const rendering = !continuous && !!pdf && !renderError && (rendered?.number !== number || rendered?.zoom !== zoom);

  const body = <div className={'file-viewer form pdf-reader' + (embedded ? ' embedded-viewer' : '')}
    onKeyDown={(event) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      if (event.key === 'ArrowRight' || event.key === 'PageDown') {
        event.preventDefault();
        if (pdf && number < pdf.numPages) jumpTo(number + 1);
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        if (number > 1) jumpTo(number - 1);
      }
    }}>
    {embedded && <div className="pane-toolbar">
      <div className="pane-title-group">
        <strong>{title}</strong>
        <small className="muted preserve-lines">{location.path}{currentSection ? ' · ' + currentSection : ''}</small>
      </div>
      <div className="row pane-toolbar-actions">
        <button type="button" className="quiet-button" onClick={close}>关闭</button>
      </div>
    </div>}
    {!embedded && <p className="muted preserve-lines">{location.path}</p>}
    {loadError && <p className="error" role="alert">{loadError}</p>}
    {renderError && <p className="error" role="alert">{renderError}</p>}
    {pdf ? <>
      <div className="row pdf-controls">
        {outline.length > 0 && (
          <button type="button" className="quiet-button" aria-pressed={showOutline} onClick={() => setShowOutline(!showOutline)}>
            <ListTree className="tool-icon" aria-hidden="true" />目录
          </button>
        )}
        <button type="button" disabled={number <= 1} onClick={() => jumpTo(number - 1)}>上一页</button>
        <span role="status">第 {number} / {pdf.numPages} 页</span>
        <button type="button" disabled={number >= pdf.numPages} onClick={() => jumpTo(number + 1)}>下一页</button>
        <form className="pdf-jump-form" onSubmit={(event) => {
          event.preventDefault();
          const parsed = Number(pageInput);
          if (Number.isFinite(parsed)) jumpTo(parsed);
        }}>
          <input className="pdf-jump-input" type="number" min={1} max={pdf.numPages} aria-label="跳转页码"
            value={pageInput} onChange={(event) => setPageInput(event.target.value)} />
        </form>
        <button type="button" disabled={zoom <= 0.5} onClick={() => {
          const next = Math.max(0.5, Math.round((zoom - 0.25) * 100) / 100);
          setZoom(next);
          persistPosition(number, next);
        }}>缩小</button>
        <span>{Math.round(zoom * 100)}%</span>
        <button type="button" disabled={zoom >= 3} onClick={() => {
          const next = Math.min(3, Math.round((zoom + 0.25) * 100) / 100);
          setZoom(next);
          persistPosition(number, next);
        }}>放大</button>
        <button type="button" className="quiet-button" onClick={fitToWidth} title="自适应页宽">
          <Maximize2 className="tool-icon" aria-hidden="true" />适宽
        </button>
        <button type="button" className="quiet-button" aria-pressed={continuous} onClick={() => setContinuous(!continuous)}>
          <ScrollText className="tool-icon" aria-hidden="true" />{continuous ? '单页' : '连续'}
        </button>
      </div>
      {selectionText && aiPrefs && onAsk && onAddReview && (
        <InlineAskBar context={contextSnapshot} aiPrefs={aiPrefs} hasProvider={hasProvider}
          onAsk={onAsk} onAddReview={onAddReview} onDismiss={() => setSelectionText('')} />
      )}
      <div className={'pdf-workspace-body' + (showOutline ? ' with-outline' : '')}>
        {showOutline && outline.length > 0 && (
          <aside className="doc-outline" aria-label="PDF 章节目录">
            <ul className="plain-list">
              {outline.map((item, idx) => (
                <li key={idx} style={{ paddingInlineStart: Math.min(3, item.depth) * 12 + 'px' }}>
                  <button type="button" className="quiet-button outline-item" aria-current={item.page === number ? 'location' : undefined}
                    onClick={() => jumpTo(item.page)}>
                    <span>{item.title}</span><small className="muted">p.{item.page}</small>
                  </button>
                </li>
              ))}
            </ul>
          </aside>
        )}
        <div className="pdf-viewport" onMouseUp={captureSelection}>
          {continuous ? (
            <div className="pdf-continuous-list" ref={continuousHost}>
              {Array.from({ length: pdf.numPages }, (_, index) => (
                <ContinuousPdfPage key={index + 1} pdf={pdf} pageNumber={index + 1} zoom={zoom}
                  onJumpPage={jumpTo} onVisible={handleContinuousVisible} />
              ))}
            </div>
          ) : <>
            <div className="pdf-page" ref={pageView} aria-busy={rendering} />
            {rendering && <span className="pdf-render-status" role="status">正在渲染第 {number} 页…</span>}
          </>}
        </div>
      </div>
    </> : !loadError && <p role="status">正在加载 PDF…</p>}
  </div>;

  if (embedded) return body;
  return <Dialog title={title} className="reader-dialog" onClose={close}>{body}</Dialog>;
}
