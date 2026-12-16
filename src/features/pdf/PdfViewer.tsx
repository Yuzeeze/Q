import { useEffect, useRef, useState } from 'react';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { FileLocation } from '../../../shared/actions.ts';
import type { Home } from '../../../shared/home.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { isPagesDemo, message } from '../../services/api.ts';
import { ReaderAssistant } from '../ai/ReaderAssistant.tsx';
import { loadPdf } from '../../services/fileApi.ts';

type ReviewAnchor = NonNullable<NonNullable<Home['reviewItems']>[number]['anchor']>;

GlobalWorkerOptions.workerSrc = workerUrl;

function releaseCanvas(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
}

export default function PdfViewer({ location, title, lastPage, remember, onAddAnchor, close }: {
  location: FileLocation; title: string; lastPage: number;
  remember: (page: number) => Promise<boolean>;
  onAddAnchor?: (kind: 'review' | 'mistake', itemTitle: string, anchor: ReviewAnchor) => Promise<boolean>;
  close: () => void;
}) {
  const [assistant,setAssistant] = useState(false);
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(lastPage);
  const [zoom, setZoom] = useState(1);
  const [loadError, setLoadError] = useState('');
  const [renderError, setRenderError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [anchorNotice, setAnchorNotice] = useState('');
  const [pageJump, setPageJump] = useState('');
  const [saving, setSaving] = useState(false);
  const pageView = useRef<HTMLDivElement>(null);
  const displayedCanvas = useRef<HTMLCanvasElement | undefined>(undefined);
  const [rendered, setRendered] = useState<{ number: number; zoom: number }>();
  const number = pdf ? Math.max(1, Math.min(pdf.numPages, page)) : 1;

  useEffect(() => { setPage(lastPage); }, [lastPage]);

  const turnRef = useRef<(next: number) => Promise<void>>(async () => {});
  useEffect(() => {
    if (!pdf) return;
    function onKeyDown(event: KeyboardEvent) {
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
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pdf, number, saving]);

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

  useEffect(() => {
    let done = false;
    let renderTask: RenderTask | undefined;
    const view = pageView.current;
    if (!pdf || !view) return;
    setRenderError('');
    void pdf.getPage(number).then(async (entry) => {
      if (done) return;
      const canvas = document.createElement('canvas');
      try {
        const viewport = entry.getViewport({ scale: zoom });
        if (!Number.isFinite(viewport.width * viewport.height) || viewport.width <= 0 || viewport.height <= 0) throw new Error('PDF 页面的尺寸无效。');
        const scale = Math.min(devicePixelRatio, 5000 / viewport.width, 5000 / viewport.height,
          Math.sqrt(12_000_000 / viewport.width / viewport.height));
        // Keep the displayed canvas intact until the new render is complete.
        canvas.ariaLabel = 'PDF 第 ' + number + ' 页';
        canvas.width = Math.max(1, Math.floor(viewport.width * scale));
        canvas.height = Math.max(1, Math.floor(viewport.height * scale));
        canvas.style.width = Math.min(10000, viewport.width) + 'px';
        canvas.style.height = Math.min(10000, viewport.height) + 'px';
        renderTask = entry.render({ canvas, viewport, transform: [scale, 0, 0, scale, 0, 0], annotationMode: 0 });
        await renderTask.promise;
        if (done) return;
        const previous = displayedCanvas.current;
        view.replaceChildren(canvas);
        displayedCanvas.current = canvas;
        if (previous?.ariaLabel !== canvas.ariaLabel) view.scrollTo(0, 0);
        if (previous) releaseCanvas(previous);
        setRendered({ number, zoom });
      } finally {
        if (displayedCanvas.current !== canvas) releaseCanvas(canvas);
        entry.cleanup();
      }
    }).catch((failure) => { if (!done) setRenderError(message(failure)); });
    return () => { done = true; renderTask?.cancel(); };
  }, [pdf, number, zoom]);

  async function turn(next: number) {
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
  }

  turnRef.current = turn;
  const rendering = !!pdf && !renderError && (rendered?.number !== number || rendered?.zoom !== zoom);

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
          {!isPagesDemo && <button aria-pressed={assistant} onClick={()=>setAssistant(!assistant)}>问 AI</button>}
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
        <div className="pdf-viewport">
          <div className="pdf-page" ref={pageView} aria-busy={rendering} />
          {rendering && <span className="pdf-render-status" role="status">正在渲染第 {number} 页…</span>}
        </div>
      </> : !loadError && <p role="status">正在加载 PDF…</p>}
    </div>
    {pdf && <ReaderAssistant pageImage={()=>rendering||renderError?null:displayedCanvas.current??null} open={assistant} close={()=>setAssistant(false)} quote={async()=>{
      const page=await pdf.getPage(number);
      const text=(await page.getTextContent()).items.map(item=>'str' in item?item.str:'').join(' ').trim();
      if (!text) throw Error('当前页没有可提取文字，扫描件需要先做 OCR。');
      return title+' · 第 '+number+' 页\n'+text;
    }}/>}
  </Dialog>;
}

