import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { GripVertical, Plus, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { HOME_MAX_COLUMNS, HOME_MAX_HEIGHT, HOME_MIN_COLUMNS, HOME_MIN_HEIGHT } from '../../../shared/home.ts';
import { isHomeWidgetId } from '../../../shared/home.ts';
import type { HomeCardInstance, HomeInstanceId } from '../../../shared/home.ts';
import { findBestDropTarget, packHomeGrid } from './packHomeGrid.ts';
import type { DropCandidateRect, PackInput } from './packHomeGrid.ts';
import { useFlipGrid } from './useFlipGrid.ts';

export type HomeCardDefinition = { title: string; description?: string; group?: string; render: (instance?: HomeCardInstance) => ReactNode };
export type HomeLayoutDraft = {
  pageId: string;
  original: HomeCardInstance[];
  cards: HomeCardInstance[];
  seeds: Record<string, Pick<HomeCardInstance, 'config' | 'pluginSlot'>>;
};

type ResizeAxis = 'e' | 's' | 'se';

const HEIGHT_SNAP = 8;
const KEYBOARD_HEIGHT_STEP = 24;
const NARROW_QUERY = '(max-width: 900px)';
const DEFAULT_GAP = 16;

function measureIntrinsicHeight(slot: HTMLElement): number {
  const card = slot.querySelector<HTMLElement>('.home-card');
  if (!card) return Math.max(HOME_MIN_HEIGHT, Math.round(slot.offsetHeight));
  const style = getComputedStyle(card);
  let total = (Number.parseFloat(style.borderTopWidth) || 0)
    + (Number.parseFloat(style.borderBottomWidth) || 0)
    + (Number.parseFloat(style.paddingTop) || 0)
    + (Number.parseFloat(style.paddingBottom) || 0);
  const rowGap = Number.parseFloat(style.rowGap) || 0;
  let flowCount = 0;
  for (const child of card.children) {
    const el = child as HTMLElement;
    if (el.classList.contains('welcome-sky') || el.classList.contains('welcome-day-track')) continue;
    const cs = getComputedStyle(el);
    if (cs.position === 'absolute' || cs.position === 'fixed' || cs.display === 'none') continue;
    total += el.getBoundingClientRect().height
      + (Number.parseFloat(cs.marginTop) || 0)
      + (Number.parseFloat(cs.marginBottom) || 0);
    flowCount++;
  }
  if (flowCount > 1) total += rowGap * (flowCount - 1);
  return Math.max(HOME_MIN_HEIGHT, Math.round(total));
}

function reducedMotion() {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function clampColumns(value: number): number {
  return Math.max(HOME_MIN_COLUMNS, Math.min(HOME_MAX_COLUMNS, Math.round(value)));
}

function clampHeight(value: number): number {
  return Math.max(HOME_MIN_HEIGHT, Math.min(HOME_MAX_HEIGHT, Math.round(value)));
}

function snapHeight(value: number): number {
  return clampHeight(Math.round(value / HEIGHT_SNAP) * HEIGHT_SNAP);
}

function columnSpanForWidth(targetWidth: number, gridWidth: number, gap: number): number {
  const trackWidth = (gridWidth - gap * (HOME_MAX_COLUMNS - 1)) / HOME_MAX_COLUMNS;
  if (trackWidth <= 0) return 6;
  return clampColumns((targetWidth + gap) / (trackWidth + gap));
}

function applyCardPatch(card: HomeCardInstance, fields: { columns?: number; height?: number | null; hidden?: boolean }): HomeCardInstance {
  const next: HomeCardInstance = { ...card };
  if (fields.columns !== undefined) next.columns = clampColumns(fields.columns);
  if (fields.hidden !== undefined) next.hidden = fields.hidden;
  if (fields.height === null) delete next.height;
  else if (fields.height !== undefined) next.height = clampHeight(fields.height);
  return next;
}

type DragSession = {
  id: HomeInstanceId;
  pointerId: number;
  startX: number;
  startY: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  lastX: number;
  lastY: number;
  active: boolean;
  snapshot: HomeCardInstance[];
  lastSwapTime: number;
  blockedSwap?: { id: HomeInstanceId; x: number; y: number; dirX: number; dirY: number };
};

type ResizeSession = {
  id: HomeInstanceId;
  axis: ResizeAxis;
  pointerId: number;
  startX: number;
  startY: number;
  startWidth: number;
  startHeight: number;
  gridWidth: number;
  gridGap: number;
  hadHeight: boolean;
  heightTouched: boolean;
  currentColumns: number;
  currentHeight?: number;
  snapshot: HomeCardInstance[];
};

type ResizeBadgeState = {
  id: HomeInstanceId;
  axis: ResizeAxis;
  columns: number;
  height?: number;
};

function formatResizeBadge(state: ResizeBadgeState): string {
  const colText = `${state.columns}/${HOME_MAX_COLUMNS} 列`;
  if (state.axis === 'e') return colText;
  if (state.axis === 's') return `${Math.round(state.height ?? 0)} px`;
  return state.height !== undefined ? `${colText} · ${Math.round(state.height)} px` : colText;
}

export function HomeLayoutGrid({ cards, definitions, change, busy, duplicate }: {
  cards: HomeCardInstance[]; definitions: Map<HomeInstanceId, HomeCardDefinition>;
  change?: (next: HomeCardInstance[], record?: boolean) => void; busy: boolean;
  duplicate?: (card: HomeCardInstance) => void;
}) {
  const gridRef = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  const changeRef = useRef(change);
  changeRef.current = change;

  const dragRef = useRef<DragSession | null>(null);
  const resizeRef = useRef<ResizeSession | null>(null);
  const [draggingId, setDraggingId] = useState<HomeInstanceId>();
  const [resizingState, setResizingState] = useState<ResizeBadgeState>();
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia(NARROW_QUERY).matches);
  const [measuredHeights, setMeasuredHeights] = useState<Record<string, number>>({});
  const [gridGap, setGridGap] = useState(DEFAULT_GAP);

  useEffect(() => {
    const media = window.matchMedia(NARROW_QUERY);
    const sync = () => setNarrow(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  const visible = cards.filter(({ id, hidden }) => !hidden && definitions.has(id));
  const visibleIdsKey = visible.map(({ id }) => id).join('|');
  const layoutKey = visible.map(({ id, columns, height }) => `${id}:${columns}:${height ?? ''}`).join('|');

  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid || narrow) return;

    const readAll = () => {
      const gapValue = Number.parseFloat(getComputedStyle(grid).columnGap);
      if (Number.isFinite(gapValue) && gapValue > 0) setGridGap((prev) => prev === gapValue ? prev : gapValue);
      const updates: Record<string, number> = {};
      for (const slot of grid.querySelectorAll<HTMLElement>('[data-home-card]')) {
        const id = slot.dataset.homeCard;
        if (!id || slot.dataset.sized === 'true' || slot.dataset.dragging === 'true') continue;
        updates[id] = measureIntrinsicHeight(slot);
      }
      setMeasuredHeights((prev) => {
        let changed = false;
        const next: Record<string, number> = { ...prev };
        for (const [id, h] of Object.entries(updates)) {
          if (prev[id] === undefined || Math.abs(prev[id] - h) >= 2) {
            next[id] = h;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };

    readAll();
    if (typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        readAll();
      });
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(grid);
    const observeCards = () => {
      for (const slot of grid.querySelectorAll<HTMLElement>('[data-home-card]')) {
        const card = slot.querySelector<HTMLElement>('.home-card');
        if (!card) continue;
        observer.observe(card);
        for (const child of card.children) {
          const el = child as HTMLElement;
          if (!el.classList.contains('welcome-sky') && !el.classList.contains('welcome-day-track')) {
            observer.observe(el);
          }
        }
      }
    };
    observeCards();
    const mutation = new MutationObserver(() => {
      observeCards();
      schedule();
    });
    mutation.observe(grid, { childList: true, subtree: true });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      mutation.disconnect();
    };
  }, [narrow, visibleIdsKey, layoutKey]);

  const packInputs = useMemo<PackInput[]>(() => visible.map((card) => {
    const isDragging = draggingId === card.id;
    const isResizing = resizingState?.id === card.id;
    const activeHeight = isResizing && resizingState.height !== undefined ? resizingState.height : card.height;
    const locked = isDragging || activeHeight !== undefined;
    const height = isDragging && dragRef.current
      ? dragRef.current.height
      : activeHeight !== undefined
        ? activeHeight
        : (measuredHeights[card.id] ?? 0);
    return { id: card.id, columns: card.columns, height, locked };
  }), [visible, draggingId, resizingState, measuredHeights]);

  const canPack = !narrow && visible.length > 0 && packInputs.every((item) => item.height > 0);
  const packed = useMemo(() => {
    if (!canPack) return null;
    const result = packHomeGrid(packInputs, gridGap, HOME_MAX_COLUMNS);
    return {
      totalHeight: result.totalHeight,
      byId: new Map(result.slots.map((slot) => [slot.id, slot])),
    };
  }, [canPack, packInputs, gridGap]);

  const packInputsRef = useRef(packInputs);
  packInputsRef.current = packInputs;
  const gridGapRef = useRef(gridGap);
  gridGapRef.current = gridGap;
  const { capture } = useFlipGrid(gridRef, layoutKey, draggingId);

  const groups = new Map<string, { id: HomeInstanceId; definition: HomeCardDefinition }[]>();
  for (const { id, hidden } of cards) {
    const definition = definitions.get(id);
    if (!hidden || !definition) continue;
    const group = definition.group ?? '学习';
    const options = groups.get(group) ?? [];
    options.push({ id, definition });
    groups.set(group, options);
  }

  const update = useCallback((id: HomeInstanceId, fields: { columns?: number; height?: number | null; hidden?: boolean }) => {
    capture();
    const next = cardsRef.current.map((card) => card.id === id ? applyCardPatch(card, fields) : card);
    cardsRef.current = next;
    changeRef.current?.(next, !resizeRef.current);
  }, [capture]);

  const move = useCallback((source: HomeInstanceId, destination: HomeInstanceId) => {
    if (source === destination) return;
    const current = cardsRef.current;
    const from = current.findIndex(({ id }) => id === source);
    const to = current.findIndex(({ id }) => id === destination);
    if (from < 0 || to < 0) return;
    capture();
    const next = [...current];
    next.splice(from, 1);
    next.splice(to, 0, current[from]);
    cardsRef.current = next;
    changeRef.current?.(next, !dragRef.current);
  }, [capture]);

  // Pointer-driven live drag & free 2D resize (transform-immune layout rects, directional
  // anti-oscillation guard, calm rAF edge scroll, live pixel height tracking, and Esc cancel).
  useEffect(() => {
    let rafId = 0;
    let lastFrameTime = 0;

    function applyFloatingTransform(session: DragSession) {
      const slot = gridRef.current?.querySelector<HTMLElement>(`[data-home-card="${CSS.escape(session.id)}"]`);
      const body = slot?.querySelector<HTMLElement>('.home-slot-floating');
      if (!body) return;
      body.style.setProperty('--drag-x', (session.lastX - session.offsetX) + 'px');
      body.style.setProperty('--drag-y', (session.lastY - session.offsetY) + 'px');
      body.style.setProperty('--drag-w', session.width + 'px');
      body.style.setProperty('--drag-h', session.height + 'px');
    }

    function checkSwap(session: DragSession) {
      const grid = gridRef.current;
      if (!grid) return;
      const now = performance.now();
      if (now - session.lastSwapTime < 150) return;

      // Measure pointer & floating card rect in grid-local coordinates using offsetLeft/offsetTop so FLIP transforms never cause feedback loops.
      const gridRect = grid.getBoundingClientRect();
      const px = session.lastX - gridRect.left;
      const py = session.lastY - gridRect.top;
      const dragRect = {
        left: px - session.offsetX,
        top: py - session.offsetY,
        width: session.width,
        height: session.height,
      };

      const candidates: DropCandidateRect[] = [];
      let sourceRect: { left: number; top: number; width: number; height: number } | undefined;
      for (const candidate of grid.querySelectorAll<HTMLElement>('[data-home-card]')) {
        const candidateId = candidate.dataset.homeCard as HomeInstanceId | undefined;
        if (!candidateId) continue;
        const rect = {
          id: candidateId,
          left: candidate.offsetLeft,
          top: candidate.offsetTop,
          width: candidate.offsetWidth,
          height: candidate.offsetHeight,
        };
        if (candidateId === session.id) sourceRect = rect;
        else candidates.push(rect);
      }

      const target = findBestDropTarget({
        dragId: session.id,
        pointer: { x: px, y: py },
        dragRect,
        sourceRect,
        candidates,
        packItems: packInputsRef.current.every((item) => item.height > 0) ? packInputsRef.current : [],
        gridWidth: gridRect.width,
        gap: gridGapRef.current,
        totalCols: HOME_MAX_COLUMNS,
      });

      if (!target) {
        session.blockedSwap = undefined;
        return;
      }

      if (session.blockedSwap?.id === target.id) {
        // Unlock the just-swapped neighbor only after the user deliberately reverses along the swap axis by >= 42px.
        const movedBack = (session.lastX - session.blockedSwap.x) * -session.blockedSwap.dirX
          + (session.lastY - session.blockedSwap.y) * -session.blockedSwap.dirY;
        if (movedBack < 42) return;
        session.blockedSwap = undefined;
      }

      const sourceCx = sourceRect ? sourceRect.left + sourceRect.width / 2 : px;
      const sourceCy = sourceRect ? sourceRect.top + sourceRect.height / 2 : py;
      const dx = target.cx - sourceCx;
      const dy = target.cy - sourceCy;
      const len = Math.hypot(dx, dy) || 1;

      session.lastSwapTime = now;
      session.blockedSwap = {
        id: target.id,
        x: session.lastX,
        y: session.lastY,
        dirX: Math.abs(dx) >= 16 ? dx / len : 0,
        dirY: Math.abs(dy) >= 16 ? dy / len : 0,
      };
      move(session.id, target.id);
    }

    function stopLoop() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      lastFrameTime = 0;
    }

    function tick(now: number) {
      const session = dragRef.current;
      if (!session || !session.active) {
        stopLoop();
        return;
      }
      const dt = lastFrameTime ? Math.min(0.032, (now - lastFrameTime) / 1000) : 0.016;
      lastFrameTime = now;

      // Calm quadratic edge auto-scroll (36px edge zone, max 240px/s).
      const scroller = gridRef.current?.closest<HTMLElement>('.workspace');
      if (scroller) {
        const bounds = scroller.getBoundingClientRect();
        const edge = 36;
        const maxSpeed = 240;
        let delta = 0;
        if (session.lastY < bounds.top + edge) {
          const t = Math.min(1, Math.max(0, (bounds.top + edge - session.lastY) / edge));
          delta = -(t * t * maxSpeed * dt);
        } else if (session.lastY > bounds.bottom - edge) {
          const t = Math.min(1, Math.max(0, (session.lastY - (bounds.bottom - edge)) / edge));
          delta = t * t * maxSpeed * dt;
        }
        if (Math.abs(delta) >= 0.4) {
          const before = scroller.scrollTop;
          scroller.scrollTop += delta;
          if (scroller.scrollTop !== before) checkSwap(session);
        }
      }

      rafId = requestAnimationFrame(tick);
    }

    function startLoop() {
      if (!rafId) {
        lastFrameTime = 0;
        rafId = requestAnimationFrame(tick);
      }
    }

    function finishDrag(cancelled: boolean) {
      stopLoop();
      const session = dragRef.current;
      if (!session) return;
      dragRef.current = null;
      const wasActive = session.active;
      const slot = gridRef.current?.querySelector<HTMLElement>(`[data-home-card="${CSS.escape(session.id)}"]`);
      const body = slot?.querySelector<HTMLElement>('.home-slot-floating');
      const liftedRect = wasActive && body ? body.getBoundingClientRect() : null;

      if (cancelled && wasActive) {
        capture();
        changeRef.current?.(session.snapshot, false);
      } else if (wasActive) {
        changeRef.current?.(cardsRef.current);
      }
      setDraggingId(undefined);

      if (wasActive && slot && liftedRect && !reducedMotion() && typeof slot.animate === 'function') {
        requestAnimationFrame(() => {
          const settled = slot.getBoundingClientRect();
          const dx = liftedRect.left - settled.left;
          const dy = liftedRect.top - settled.top;
          if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
            slot.animate(
              [
                { transform: `translate3d(${dx}px, ${dy}px, 0) scale(1.012)`, zIndex: 25 },
                { transform: 'translate3d(0, 0, 0) scale(1)', zIndex: 25 },
              ],
              { duration: 280, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' },
            );
          }
        });
      }
    }

    function finishResize(cancelled: boolean) {
      const resize = resizeRef.current;
      if (!resize) return;
      resizeRef.current = null;
      if (cancelled) {
        capture();
        changeRef.current?.(resize.snapshot, false);
      } else if (resize.heightTouched && resize.currentHeight !== undefined) {
        update(resize.id, { height: snapHeight(resize.currentHeight) });
      } else {
        changeRef.current?.(cardsRef.current);
      }
      setResizingState(undefined);
    }

    function onPointerMove(event: PointerEvent) {
      const resize = resizeRef.current;
      if (resize && event.pointerId === resize.pointerId) {
        const dx = event.clientX - resize.startX;
        const dy = event.clientY - resize.startY;
        let changedBadge = false;

        if (resize.axis === 'e' || resize.axis === 'se') {
          const nextColumns = columnSpanForWidth(resize.startWidth + dx, resize.gridWidth, resize.gridGap);
          if (nextColumns !== resize.currentColumns) {
            resize.currentColumns = nextColumns;
            update(resize.id, { columns: nextColumns });
            changedBadge = true;
          }
        }

        if (resize.axis === 's' || resize.axis === 'se') {
          const shouldTrackHeight = resize.axis === 's' || resize.hadHeight || resize.heightTouched || Math.abs(dy) >= 8;
          if (shouldTrackHeight) {
            const nextHeight = clampHeight(resize.startHeight + dy);
            if (!resize.heightTouched || nextHeight !== resize.currentHeight) {
              resize.heightTouched = true;
              resize.currentHeight = nextHeight;
              changedBadge = true;
            }
          }
        }

        if (changedBadge) {
          setResizingState({
            id: resize.id,
            axis: resize.axis,
            columns: resize.currentColumns,
            height: resize.heightTouched ? resize.currentHeight : undefined,
          });
        }
        return;
      }

      const session = dragRef.current;
      if (!session || event.pointerId !== session.pointerId) return;

      if (!session.active) {
        if (Math.hypot(event.clientX - session.startX, event.clientY - session.startY) < 4) return;
        session.active = true;
        session.lastX = event.clientX;
        session.lastY = event.clientY;
        setDraggingId(session.id);
        startLoop();
      }

      session.lastX = event.clientX;
      session.lastY = event.clientY;
      applyFloatingTransform(session);
      checkSwap(session);
    }

    function onPointerUp(event: PointerEvent) {
      if (resizeRef.current && event.pointerId === resizeRef.current.pointerId) {
        finishResize(false);
        return;
      }
      if (dragRef.current && event.pointerId === dragRef.current.pointerId) {
        finishDrag(false);
      }
    }

    function onKeyDown(event: KeyboardEvent) {
      if ((dragRef.current?.active || resizeRef.current) && (event.ctrlKey || event.metaKey)
          && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (event.key !== 'Escape') return;
      if (resizeRef.current) {
        event.preventDefault();
        finishResize(true);
        return;
      }
      if (dragRef.current?.active) {
        event.preventDefault();
        finishDrag(true);
      }
    }

    function onPointerCancel(event: PointerEvent) {
      if (resizeRef.current?.pointerId === event.pointerId) finishResize(true);
      if (dragRef.current?.pointerId === event.pointerId) finishDrag(true);
    }

    function onBlur() {
      if (resizeRef.current) finishResize(true);
      if (dragRef.current) finishDrag(true);
    }

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      stopLoop();
      const snapshot = resizeRef.current?.snapshot ?? (dragRef.current?.active ? dragRef.current.snapshot : undefined);
      resizeRef.current = null;
      dragRef.current = null;
      if (snapshot) changeRef.current?.(snapshot, false);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [capture, move, update]);

  function startDrag(event: ReactPointerEvent<HTMLElement>, id: HomeInstanceId) {
    if (!change || busy || event.button !== 0) return;
    const slot = event.currentTarget.closest<HTMLElement>('[data-home-card]');
    if (!slot) return;
    const rect = slot.getBoundingClientRect();
    dragRef.current = {
      id,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      width: rect.width,
      height: rect.height,
      lastX: event.clientX,
      lastY: event.clientY,
      active: false,
      snapshot: cardsRef.current,
      lastSwapTime: 0,
    };
  }

  function startResize(event: ReactPointerEvent<HTMLDivElement>, card: HomeCardInstance, axis: ResizeAxis) {
    if (!change || busy || event.button !== 0 || !gridRef.current) return;
    const slot = event.currentTarget.closest<HTMLElement>('[data-home-card]');
    if (!slot) return;
    event.preventDefault();
    event.stopPropagation();
    const slotRect = slot.getBoundingClientRect();
    const gridRect = gridRef.current.getBoundingClientRect();
    const gap = Number.parseFloat(getComputedStyle(gridRef.current).columnGap) || 16;
    const startHeight = Math.round(slotRect.height);
    resizeRef.current = {
      id: card.id,
      axis,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startWidth: slotRect.width,
      startHeight,
      gridWidth: gridRect.width,
      gridGap: gap,
      hadHeight: card.height !== undefined,
      heightTouched: false,
      currentColumns: card.columns,
      currentHeight: card.height ?? startHeight,
      snapshot: cardsRef.current,
    };
    setResizingState({
      id: card.id,
      axis,
      columns: card.columns,
      height: axis === 's' || card.height !== undefined ? (card.height ?? startHeight) : undefined,
    });
  }

  const resizeCursor = resizingState?.axis === 'e' ? 'ew-resize' : resizingState?.axis === 's' ? 'ns-resize' : resizingState ? 'nwse-resize' : undefined;
  const activeGuideId = draggingId ?? resizingState?.id;
  const guide = activeGuideId ? packed?.byId.get(activeGuideId) : undefined;

  return <>
    {change && <div className="home-add-row">
      <DropdownMenu.Root modal={false}>
        <DropdownMenu.Trigger asChild><button ref={addButton} type="button" disabled={busy}>
          <Plus className="tool-icon" aria-hidden="true" />添加组件
        </button></DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content className="course-management-actions home-widget-menu" align="start" sideOffset={6} collisionPadding={8}>
            {groups.size ? [...groups].map(([group, options]) => <DropdownMenu.Group key={group} aria-label={group}>
              <DropdownMenu.Label className="home-widget-menu-label">{group}</DropdownMenu.Label>
              {options.map(({ id, definition }) => <DropdownMenu.Item key={id} className="course-management-item"
                textValue={definition.title} onSelect={() => update(id, { hidden: false })}>
                <span>{definition.title}{definition.description && <small aria-hidden="true">{definition.description}</small>}</span>
              </DropdownMenu.Item>)}
            </DropdownMenu.Group>)
              : <DropdownMenu.Item className="course-management-item" disabled>所有可用组件都已添加</DropdownMenu.Item>}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <span>拖动标题栏移动或换位 · 拖动右下角或边缘自由调节宽高（双击重置高度）· Shift + 方向键调整尺寸 · Esc 取消</span>
    </div>}
    <div ref={gridRef} className="home-grid" aria-label="首页组件"
      data-packed={packed ? 'true' : undefined}
      data-reordering={draggingId ? 'true' : undefined}
      data-resizing-grid={resizingState ? resizingState.axis : undefined}
      style={{
        ...(resizeCursor ? { cursor: resizeCursor } : {}),
        ...(packed ? { height: packed.totalHeight + 'px' } : {}),
      }}>
      {change && !narrow && <div className="home-guide-rails" aria-hidden="true">
        {Array.from({ length: HOME_MAX_COLUMNS }, (_, index) => <i key={index}
          data-active={guide && index >= guide.colStart && index < guide.colStart + guide.colSpan ? 'true' : undefined} />)}
      </div>}
      {visible.map((card, index) => {
        const { id, columns, height } = card;
        const definition = definitions.get(id)!;
        const isDragging = draggingId === id;
        const isResizing = resizingState?.id === id;
        const activeHeight = isResizing && resizingState.height !== undefined ? resizingState.height : height;
        const slotBox = packed?.byId.get(id);
        const dragInitStyle: CSSProperties | undefined = isDragging && dragRef.current ? {
          '--drag-x': (dragRef.current.lastX - dragRef.current.offsetX) + 'px',
          '--drag-y': (dragRef.current.lastY - dragRef.current.offsetY) + 'px',
          '--drag-w': dragRef.current.width + 'px',
          '--drag-h': dragRef.current.height + 'px',
        } as CSSProperties : undefined;

        const packedStyle: CSSProperties | undefined = slotBox ? {
          left: `calc(${slotBox.colStart} * ((100% - ${HOME_MAX_COLUMNS - 1} * var(--home-gap)) / ${HOME_MAX_COLUMNS} + var(--home-gap)))`,
          width: `calc(${slotBox.colSpan} * (100% - ${HOME_MAX_COLUMNS - 1} * var(--home-gap)) / ${HOME_MAX_COLUMNS} + ${slotBox.colSpan - 1} * var(--home-gap))`,
          top: slotBox.top + 'px',
          ...(isDragging && dragRef.current
            ? { height: dragRef.current.height + 'px' }
            : activeHeight !== undefined
              ? { height: activeHeight + 'px' }
              : slotBox.stretched
                ? { minHeight: slotBox.height + 'px' }
                : {}),
        } : {
          height: isDragging && dragRef.current ? dragRef.current.height + 'px' : activeHeight !== undefined ? activeHeight + 'px' : undefined,
        };

        return <div key={id} className="home-slot" data-home-card={id}
          data-editing={change ? 'true' : undefined}
          data-dragging={isDragging ? 'true' : undefined}
          data-resizing={isResizing ? 'true' : undefined}
          data-sized={activeHeight !== undefined ? 'true' : undefined}
          style={{
            '--home-columns': columns,
            '--home-height': activeHeight !== undefined ? activeHeight + 'px' : undefined,
            ...packedStyle,
          } as CSSProperties}>
          <div className="home-slot-floating" style={dragInitStyle}>
            <div className="home-slot-content" onPointerDown={change ? (event) => {
              const target = event.target as HTMLElement;
              if (!target.closest('.home-card-header') || target.closest('.home-edit-control')) return;
              startDrag(event, id);
            } : undefined}>{definition.render()}</div>
            {change && <>
              <button type="button" className="quiet-button home-edit-control home-grip" disabled={busy}
                aria-label={'移动' + definition.title}
                title="拖动排序 · ↑/↓ 移动 · Shift + 方向键调整尺寸"
                onPointerDown={(event) => startDrag(event, id)}
                onKeyDown={(event) => {
                  if (event.shiftKey) {
                    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                      const next = clampColumns(columns + (event.key === 'ArrowRight' ? 1 : -1));
                      if (next !== columns) update(id, { columns: next });
                      event.preventDefault();
                      return;
                    }
                    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                      const slot = event.currentTarget.closest<HTMLElement>('[data-home-card]');
                      const base = height ?? Math.round(slot?.getBoundingClientRect().height ?? 240);
                      const next = snapHeight(base + (event.key === 'ArrowDown' ? KEYBOARD_HEIGHT_STEP : -KEYBOARD_HEIGHT_STEP));
                      update(id, { height: next });
                      event.preventDefault();
                      return;
                    }
                    if (event.key === 'Backspace' && height !== undefined) {
                      update(id, { height: null });
                      event.preventDefault();
                      return;
                    }
                  }
                  const adjacent = event.key === 'ArrowUp' ? visible[index - 1]
                    : event.key === 'ArrowDown' ? visible[index + 1] : undefined;
                  if (!adjacent) return;
                  event.preventDefault();
                  move(id, adjacent.id);
                }}><GripVertical className="tool-icon" aria-hidden="true" /></button>
              <button type="button" className="quiet-button home-edit-control home-remove" disabled={busy}
                aria-label={'移出首页 · ' + definition.title} title="移出首页"
                onClick={() => { addButton.current?.focus({ preventScroll: true }); update(id, { hidden: true }); }}>
                <X className="tool-icon" aria-hidden="true" />
              </button>
              {duplicate && (isHomeWidgetId(card.kind) || card.kind.startsWith('plugin:')) &&
                <button type="button" className="quiet-button home-edit-control home-duplicate" disabled={busy}
                  aria-label={'复制卡片 · ' + definition.title} title="复制卡片" onClick={() => duplicate(card)}>＋</button>}
            </>}
            {change && !isDragging && <>
              <div className="home-resize-edge home-resize-edge-e" aria-hidden="true" title="拖动调整宽度"
                onPointerDown={(event) => startResize(event, card, 'e')}>
                <span />
              </div>
              <div className="home-resize-edge home-resize-edge-s" aria-hidden="true"
                title={height !== undefined ? '拖动调整高度（双击恢复自动高度）' : '拖动调整高度'}
                onPointerDown={(event) => startResize(event, card, 's')}
                onDoubleClick={() => { if (height !== undefined) update(id, { height: null }); }}>
                <span />
              </div>
              <div className="home-resize-corner" data-home-resize={id} aria-hidden="true"
                title={height !== undefined ? '拖动自由调节宽高（双击恢复自动高度）' : '拖动自由调节宽高'}
                onPointerDown={(event) => startResize(event, card, 'se')}
                onDoubleClick={() => { if (height !== undefined) update(id, { height: null }); }} />
            </>}
            {isResizing && <span className="home-resize-badge" aria-hidden="true">{formatResizeBadge(resizingState)}</span>}
          </div>
        </div>;
      })}
      {visible.length === 0 && <p className="home-layout-empty muted">首页还没有组件。</p>}
    </div>
  </>;
}
