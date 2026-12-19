import { useFrameUpdate } from './useFrameUpdate.ts';
import { useLayoutEffect, useState, useRef, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { Sparkles } from 'lucide-react';
import type { StudioState } from '../../../shared/studio.ts';

export function StudioCanvas({ canvasRef, viewport, empty, widestCard, onPan, onCommit, children }: {
  canvasRef: RefObject<HTMLDivElement | null>;
  viewport: StudioState['viewport'];
  empty: boolean;
  widestCard: number;
  onPan: (viewport: StudioState['viewport']) => void;
  onCommit: () => void;
  children: ReactNode;
}) {
  const pan = useFrameUpdate(onPan);
  const panDrag = useRef<{ sx: number; sy: number; vx: number; vy: number; id: number } | null>(null);

  const [width, setWidth] = useState(0);
  const [mode, setMode] = useState<'auto' | 'list' | 'free'>('auto');
  const [fontSize, setFontSize] = useState(15);
  const stacked = !empty && (mode === 'list' || (mode === 'auto' && width > 0 && width < Math.max(600, widestCard + 48)));
  useLayoutEffect(() => {
    const host = canvasRef.current;
    if (!host) return;
    const measure = () => setWidth(host.clientWidth);
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(host);
    return () => resize.disconnect();
  }, [canvasRef]);

  useLayoutEffect(() => {
    const scene = canvasRef.current?.querySelector('.studio-canvas-scene');
    if (!stacked) { scene?.scrollTo(0, 0); return; }
    const cards = scene?.querySelectorAll<HTMLElement>('.studio-window');
    if (!scene || !cards?.length) return;
    const front = Array.from(cards).reduce((a, b) => Number(a.style.zIndex) > Number(b.style.zIndex) ? a : b);
    scene.scrollTop = front.offsetTop - 10;
  }, [canvasRef, stacked]);

  return (
    <div
      ref={canvasRef}
      className={stacked ? "studio-canvas is-stacked" : "studio-canvas"}
      style={{ "--answer-size": fontSize + "px" } as CSSProperties}
      aria-label="AI 思考画布"
      onPointerDown={(event) => {
        if (stacked || event.button !== 0) return;
        if ((event.target as HTMLElement).closest('.studio-qa-expanded-backdrop, .studio-window, button, input, textarea, a, select, .studio-view-tools')) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        panDrag.current = {
          sx: event.clientX,
          sy: event.clientY,
          vx: viewport.x,
          vy: viewport.y,
          id: event.pointerId,
        };
      }}
      onPointerMove={(event) => {
        const drag = panDrag.current;
        if (!drag || drag.id !== event.pointerId) return;
        pan.schedule({
          x: Math.round(drag.vx + (event.clientX - drag.sx)),
          y: Math.round(drag.vy + (event.clientY - drag.sy)),
        });
      }}
      onPointerUp={(event) => {
        const drag = panDrag.current;
        if (!drag || drag.id !== event.pointerId) return;
        panDrag.current = null;
        pan.flush(); onCommit();
      }}
      onPointerCancel={() => { panDrag.current = null; pan.flush(); onCommit(); }}
      onWheel={(event) => {
        if (stacked) return;
        if ((event.target as HTMLElement).closest('.studio-qa-expanded-backdrop, .studio-window, .studio-view-tools')) return;
        const origin = pan.pending.current ?? viewport;
        pan.schedule({ x: Math.round(origin.x - event.deltaX), y: Math.round(origin.y - event.deltaY) });

      }}
    >
      <div
        className="studio-canvas-grid"
        style={{ backgroundPosition: `${viewport.x}px ${viewport.y}px` }}
      />

      {empty && (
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

      {!empty && (
        <div className="studio-view-tools" role="group" aria-label="右栏显示">
          <select aria-label="卡片布局" value={mode} onChange={event => setMode(event.target.value as typeof mode)}>
            <option value="auto">自动 · {stacked ? '单列' : '画布'}</option>
            <option value="list">单列阅读</option>
            <option value="free">自由画布</option>
          </select>
          <button type="button" aria-label="缩小回答文字" disabled={fontSize <= 13} onClick={() => setFontSize(fontSize - 1)}>A−</button>
          <button type="button" aria-label="恢复回答字号" title="恢复默认字号" onClick={() => setFontSize(15)}>{fontSize}px</button>
          <button type="button" aria-label="放大回答文字" disabled={fontSize >= 22} onClick={() => setFontSize(fontSize + 1)}>A+</button>
        </div>
      )}
      <div
        className="studio-canvas-scene"
        style={{ transform: stacked ? "none" : `translate(${viewport.x}px, ${viewport.y}px)` }}
      >
        {children}
      </div>
    </div>
  );
}
