import { useFrameUpdate } from './useFrameUpdate.ts';
import { useRef, type ReactNode } from 'react';
import type { StudioFrame } from '../../../shared/studio.ts';

type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
const HANDLES: ResizeDir[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

function computeResizedFrame(
  dir: ResizeDir,
  origin: Pick<StudioFrame, 'x' | 'y' | 'w' | 'h'>,
  dx: number,
  dy: number,
  minW = 290,
  minH = 190,
): Pick<StudioFrame, 'x' | 'y' | 'w' | 'h'> {
  const east = dir.includes('e');
  const west = dir.includes('w');
  const south = dir.includes('s');
  const north = dir.includes('n');
  const nextW = Math.max(minW, Math.min(1100, origin.w + (east ? dx : 0) - (west ? dx : 0)));
  const nextH = Math.max(minH, Math.min(1100, origin.h + (south ? dy : 0) - (north ? dy : 0)));
  return {
    x: Math.round(west ? origin.x + (origin.w - nextW) : origin.x),
    y: Math.round(north ? origin.y + (origin.h - nextH) : origin.y),
    w: Math.round(nextW),
    h: Math.round(nextH),
  };
}

export function SpatialWindow({
  frame,
  cardId,
  color,
  title,
  badge,
  actions,
  className = '',
  onFocus,
  onFrameChange,
  resolveDragPosition,
  onDragEnd,
  onCommit,
  children,
}: {
  frame: StudioFrame;
  cardId: string;
  color: string;
  title: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  className?: string;
  onFocus: () => void;
  onFrameChange: (patch: Partial<StudioFrame>) => void;
  resolveDragPosition?: (cardId: string, raw: { x: number; y: number }, frame: StudioFrame) => { x: number; y: number; dockSide?: 'left' | 'right' | null };
  onDragEnd?: () => void;
  onCommit?: () => void;
  children: ReactNode;
}) {
  const motion = useFrameUpdate(onFrameChange);
  const dragOrigin = useRef<{ sx: number; sy: number; ox: number; oy: number; id: number } | null>(null);
  const resizeOrigin = useRef<{
    dir: ResizeDir;
    sx: number;
    sy: number;
    origin: Pick<StudioFrame, 'x' | 'y' | 'w' | 'h'>;
    id: number;
  } | null>(null);

  const dockClass = frame.dockSide ? `is-docked-${frame.dockSide}` : '';

  return (
    <section
      data-studio-card={cardId}
      data-dock-side={frame.dockSide || undefined}
      className={`studio-window ${className} ${frame.collapsed ? 'is-collapsed' : ''} ${dockClass}`.trim()}
      style={{
        left: `${frame.x}px`,
        top: `${frame.y}px`,
        width: `${frame.w}px`,
        height: frame.collapsed ? undefined : `${frame.h}px`,
        zIndex: frame.z,
        ['--card-accent' as string]: color,
      }}
      onPointerDown={() => onFocus()}
    >
      <header
        className="studio-window-bar"
        onPointerDown={(event) => {
          if (event.button !== 0 || event.currentTarget.closest('.is-stacked')) return;
          if ((event.target as HTMLElement).closest('button, input, textarea, a, select')) return;
          onFocus();
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.setPointerCapture(event.pointerId);
          dragOrigin.current = {
            sx: event.clientX,
            sy: event.clientY,
            ox: frame.x,
            oy: frame.y,
            id: event.pointerId,
          };
        }}
        onPointerMove={(event) => {
          const drag = dragOrigin.current;
          if (!drag || drag.id !== event.pointerId) return;
          const raw = {
            x: Math.round(drag.ox + (event.clientX - drag.sx)),
            y: Math.round(drag.oy + (event.clientY - drag.sy)),
          };
          if (resolveDragPosition) {
            const resolved = resolveDragPosition(cardId, raw, frame);
            motion.schedule({
              x: resolved.x,
              y: resolved.y,
              dockSide: resolved.dockSide ?? undefined,
            });
            return;
          }
          motion.schedule(raw);
        }}
        onPointerUp={(event) => {
          const drag = dragOrigin.current;
          if (!drag || drag.id !== event.pointerId) return;
          dragOrigin.current = null;
          motion.flush();
          onDragEnd?.();
          onCommit?.();
        }}
        onPointerCancel={() => {
          motion.flush();
          onDragEnd?.();
          onCommit?.();
          dragOrigin.current = null;
        }}
      >
        <span className="studio-window-dot" aria-hidden="true" />
        <div className="studio-window-title">{title}</div>
        {badge}
        <div className="studio-window-actions">{actions}</div>
      </header>
      {!frame.collapsed && <div className="studio-window-body">{children}</div>}
      {!frame.collapsed &&
        HANDLES.map((dir) => (
          <div
            key={dir}
            role={dir === 's' ? 'separator' : 'presentation'}
            aria-label={dir === 's' ? '调整卡片高度' : undefined}
            aria-orientation={dir === 's' ? 'horizontal' : undefined}
            aria-valuemin={dir === 's' ? 190 : undefined}
            aria-valuemax={dir === 's' ? 1100 : undefined}
            aria-valuenow={dir === 's' ? frame.h : undefined}
            tabIndex={dir === 's' ? 0 : -1}
            className={`studio-resize studio-resize-${dir}`}
            title={dir === 's' ? '拖动调整卡片高度；也可用方向键微调' : '拖动调整卡片大小'}
            onKeyDown={(event) => {
              if (dir !== 's' || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
              event.preventDefault();
              const delta = (event.key === 'ArrowDown' ? 1 : -1) * (event.shiftKey ? 24 : 6);
              onFocus();
              onFrameChange(computeResizedFrame(dir, frame, 0, delta));
              onCommit?.();
            }}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              onFocus();
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.setPointerCapture(event.pointerId);
              resizeOrigin.current = {
                dir,
                sx: event.clientX,
                sy: event.clientY,
                origin: { x: frame.x, y: frame.y, w: frame.w, h: frame.h },
                id: event.pointerId,
              };
            }}
            onPointerMove={(event) => {
              const r = resizeOrigin.current;
              if (!r || r.id !== event.pointerId) return;
              motion.schedule(computeResizedFrame(r.dir, r.origin, event.clientX - r.sx, event.clientY - r.sy));
            }}
            onPointerUp={(event) => {
              const r = resizeOrigin.current;
              if (!r || r.id !== event.pointerId) return;
              resizeOrigin.current = null;
              motion.flush();
              onCommit?.();
            }}
            onPointerCancel={() => {
              motion.flush();
              onCommit?.();
              resizeOrigin.current = null;
            }}
          />
        ))}
    </section>
  );
}
