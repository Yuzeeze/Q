import { useFrameUpdate } from './useFrameUpdate.ts';
import { useEffect, useLayoutEffect, useState, useRef, type ReactNode, type RefObject } from 'react';
import { ChevronDown, RotateCcw, Sparkles, Type } from 'lucide-react';
import type { StudioState } from '../../../shared/studio.ts';
import type { CanvasEdgeVisual, SnapGuideState } from './canvasLayout.ts';

type CanvasMode = 'auto' | 'list' | 'free';
type AnswerFont = 'system' | 'serif' | 'kai';

interface CanvasPreferences {
  mode: CanvasMode;
  fontSize: number;
  font: AnswerFont;
  color: string;
}

const CANVAS_PREFERENCES_KEY = 'q.studio.canvasPreferences.v1';
const DEFAULT_CANVAS_PREFERENCES: CanvasPreferences = { mode: 'auto', fontSize: 15, font: 'system', color: '' };
const ANSWER_FONTS: Record<AnswerFont, string> = {
  system: '"Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif',
  serif: '"Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", "SimSun", serif',
  kai: '"KaiTi", "STKaiti", "Kaiti SC", serif',
};
const ANSWER_COLORS = ['#292d28', '#4b4036', '#334155', '#55374f'];

function loadCanvasPreferences(): CanvasPreferences {
  if (typeof window === 'undefined') return { ...DEFAULT_CANVAS_PREFERENCES };
  try {
    const raw = window.localStorage.getItem(CANVAS_PREFERENCES_KEY);
    if (!raw) return { ...DEFAULT_CANVAS_PREFERENCES };
    const value = JSON.parse(raw) as Record<string, unknown>;
    return {
      mode: value.mode === 'list' || value.mode === 'free' ? value.mode : 'auto',
      fontSize: typeof value.fontSize === 'number' && Number.isFinite(value.fontSize)
        ? Math.max(12, Math.min(24, Math.round(value.fontSize)))
        : 15,
      font: value.font === 'serif' || value.font === 'kai' ? value.font : 'system',
      color: typeof value.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.color) ? value.color : '',
    };
  } catch {
    return { ...DEFAULT_CANVAS_PREFERENCES };
  }
}

export function StudioCanvas({ canvasRef, viewport, empty, widestCard, edges, snapGuide, onPan, onCommit, children }: {
  canvasRef: RefObject<HTMLDivElement | null>;
  viewport: StudioState['viewport'];
  empty: boolean;
  widestCard: number;
  edges?: readonly CanvasEdgeVisual[];
  snapGuide?: SnapGuideState | null;
  onPan: (viewport: StudioState['viewport']) => void;
  onCommit: () => void;
  children: ReactNode;
}) {
  const pan = useFrameUpdate(onPan);
  const panDrag = useRef<{ sx: number; sy: number; vx: number; vy: number; id: number } | null>(null);

  const [width, setWidth] = useState(0);
  const [preferences, setPreferences] = useState<CanvasPreferences>(loadCanvasPreferences);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsRef = useRef<HTMLDivElement>(null);
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const { mode, fontSize, font, color } = preferences;
  const stacked = !empty && (mode === 'list' || (mode === 'auto' && width > 0 && width < Math.max(600, widestCard + 48)));
  const updatePreferences = (patch: Partial<CanvasPreferences>) => {
    setPreferences((current) => ({ ...current, ...patch }));
  };

  useEffect(() => {
    try {
      window.localStorage.setItem(CANVAS_PREFERENCES_KEY, JSON.stringify(preferences));
    } catch {
      // Settings remain active for this session when storage is unavailable.
    }
  }, [preferences]);

  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--studio-answer-size', `${fontSize}px`);
    root.style.setProperty('--studio-answer-font', ANSWER_FONTS[font]);
    root.style.setProperty('--studio-answer-color', color || 'var(--text)');
  }, [fontSize, font, color]);

  useEffect(() => {
    if (!settingsOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!settingsRef.current?.contains(event.target as Node)) setSettingsOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setSettingsOpen(false);
      settingsTriggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [settingsOpen]);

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
        <div className={`studio-view-tools ${settingsOpen ? 'is-open' : ''}`} role="group" aria-label="右栏显示">
          <select
            aria-label="卡片布局"
            title="单列模式可拖动卡片底边调整高度；自由画布可拖动卡片边缘调整宽高"
            value={mode}
            onChange={event => updatePreferences({ mode: event.target.value as CanvasMode })}
          >
            <option value="auto">自动 · {stacked ? '单列' : '画布'}</option>
            <option value="list">单列阅读</option>
            <option value="free">自由画布</option>
          </select>
          <div className="studio-reading-settings" ref={settingsRef}>
            <button
              ref={settingsTriggerRef}
              type="button"
              className="studio-reading-trigger"
              aria-label="回答阅读设置"
              aria-expanded={settingsOpen}
              aria-controls="studio-reading-panel"
              onClick={() => setSettingsOpen((open) => !open)}
            >
              <Type size={14} />
              <span>阅读设置</span>
              <ChevronDown size={12} />
            </button>
            {settingsOpen && (
              <div className="studio-reading-popover" id="studio-reading-panel" role="dialog" aria-label="回答阅读设置面板">
                <div className="studio-reading-head">
                  <div>
                    <strong>阅读设置</strong>
                    <span>应用于所有问答卡片</span>
                  </div>
                  <button
                    type="button"
                    aria-label="重置阅读设置"
                    onClick={() => updatePreferences({ fontSize: 15, font: 'system', color: '' })}
                  >
                    <RotateCcw size={12} /> 重置
                  </button>
                </div>
                <div className="studio-reading-field">
                  <span>字号</span>
                  <div className="studio-font-stepper" role="group" aria-label="回答字号">
                    <button type="button" aria-label="缩小回答文字" disabled={fontSize <= 12} onClick={() => updatePreferences({ fontSize: fontSize - 1 })}>A−</button>
                    <output aria-live="polite">{fontSize}<small>px</small></output>
                    <button type="button" aria-label="放大回答文字" disabled={fontSize >= 24} onClick={() => updatePreferences({ fontSize: fontSize + 1 })}>A+</button>
                  </div>
                </div>
                <label className="studio-reading-field">
                  <span>字体</span>
                  <select aria-label="回答字体" value={font} onChange={event => updatePreferences({ font: event.target.value as AnswerFont })}>
                    <option value="system">系统黑体</option>
                    <option value="serif">宋体 / 衬线</option>
                    <option value="kai">楷体</option>
                  </select>
                </label>
                <div className="studio-reading-field studio-reading-colors">
                  <span>文字颜色</span>
                  <div className="studio-color-options" role="group" aria-label="回答文字颜色">
                    <button
                      type="button"
                      className="studio-color-theme"
                      aria-label="回答文字跟随主题"
                      aria-pressed={!color}
                      title="跟随主题"
                      onClick={() => updatePreferences({ color: '' })}
                    >Aa</button>
                    {ANSWER_COLORS.map((value) => (
                      <button
                        key={value}
                        type="button"
                        className="studio-color-swatch"
                        style={{ background: value }}
                        aria-label={`回答文字颜色 ${value}`}
                        aria-pressed={color.toLowerCase() === value}
                        title={value}
                        onClick={() => updatePreferences({ color: value })}
                      />
                    ))}
                    <input
                      type="color"
                      aria-label="自定义回答文字颜色"
                      title="自定义颜色"
                      value={color || '#292d28'}
                      onChange={event => updatePreferences({ color: event.target.value })}
                    />
                  </div>
                </div>
                <div
                  className="studio-reading-preview"
                  style={{ fontFamily: ANSWER_FONTS[font], fontSize: `${fontSize}px`, color: color || 'var(--text)' }}
                >
                  <strong>Aa</strong>
                  <span>清晰阅读，专注思考。</span>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      {!stacked && snapGuide && (
        <div className="studio-snap-overlay" aria-hidden="true">
          {snapGuide.dockSide && (
            <div className={`studio-snap-zone studio-snap-zone-${snapGuide.dockSide}`} />
          )}
          {snapGuide.verticalX !== null && (
            <div className="studio-snap-guide-v" style={{ left: `${snapGuide.verticalX}px` }} />
          )}
          {snapGuide.horizontalY !== null && (
            <div className="studio-snap-guide-h" style={{ top: `${snapGuide.horizontalY}px` }} />
          )}
        </div>
      )}
      <div
        className="studio-canvas-scene"
        style={{ transform: stacked ? "none" : `translate(${viewport.x}px, ${viewport.y}px)` }}
      >
        {!stacked && edges && edges.length > 0 && (
          <svg className="studio-canvas-edges" aria-hidden="true">
            {edges.map((edge) => (
              <path
                key={edge.id}
                d={edge.path}
                className={`studio-canvas-edge is-${edge.kind}`}
                style={{ ['--edge-color' as string]: edge.color }}
              />
            ))}
          </svg>
        )}
        {children}
      </div>
    </div>
  );
}
