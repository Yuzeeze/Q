import { useCallback, useEffect, useRef, useState } from 'react';
import { clampSplitWidth } from './splitBounds.ts';

export { clampSplitWidth };

export interface SplitConfig {
  storageKey: string;
  defaultWidth: number;
  minWidth: number;
  getMaxWidth: () => number;
}

function readStoredWidth(key: string): number | undefined {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeStoredWidth(key: string, width: number | undefined) {
  try {
    if (width === undefined) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, String(Math.round(width)));
  } catch {
    // Ignore storage quota / privacy mode failures.
  }
}

export function useSplitWidth({ storageKey, defaultWidth, minWidth, getMaxWidth }: SplitConfig) {
  const [max, setMax] = useState(() => Math.max(minWidth, getMaxWidth()));
  const [width, setWidthState] = useState(() => {
    const stored = readStoredWidth(storageKey);
    return clampSplitWidth(stored ?? defaultWidth, minWidth, Math.max(minWidth, getMaxWidth()));
  });

  useEffect(() => {
    const syncBounds = () => {
      const nextMax = Math.max(minWidth, getMaxWidth());
      setMax(nextMax);
      setWidthState((current) => clampSplitWidth(current, minWidth, nextMax));
    };
    window.addEventListener('resize', syncBounds);
    return () => window.removeEventListener('resize', syncBounds);
  }, [minWidth, getMaxWidth]);

  const setWidth = useCallback((next: number, persist = true) => {
    const bound = Math.max(minWidth, getMaxWidth());
    const clamped = clampSplitWidth(next, minWidth, bound);
    setMax(bound);
    setWidthState(clamped);
    if (persist) writeStoredWidth(storageKey, clamped);
  }, [storageKey, minWidth, getMaxWidth]);

  const reset = useCallback(() => {
    const bound = Math.max(minWidth, getMaxWidth());
    const clamped = clampSplitWidth(defaultWidth, minWidth, bound);
    setMax(bound);
    setWidthState(clamped);
    writeStoredWidth(storageKey, undefined);
  }, [storageKey, defaultWidth, minWidth, getMaxWidth]);

  return { width, min: minWidth, max, setWidth, reset };
}

export function SplitHandle({
  label,
  width,
  min,
  max,
  onChange,
  onReset,
  className = '',
}: {
  label: string;
  width: number;
  min: number;
  max: number;
  onChange: (next: number, persist?: boolean) => void;
  onReset: () => void;
  className?: string;
}) {
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ startX: number; startWidth: number; pointerId: number } | null>(null);

  useEffect(() => {
    if (!dragging) return;
    const prevSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    return () => {
      document.body.style.userSelect = prevSelect;
      document.body.style.cursor = prevCursor;
    };
  }, [dragging]);

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(width)}
      aria-valuemin={Math.round(min)}
      aria-valuemax={Math.round(max)}
      data-dragging={dragging ? 'true' : 'false'}
      title="拖动调整宽度，双击或按 Home 恢复默认"
      className={`q-split-handle ${className}`.trim()}
      onDoubleClick={onReset}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = { startX: event.clientX, startWidth: width, pointerId: event.pointerId };
        setDragging(true);
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        onChange(drag.startWidth + (drag.startX - event.clientX), false);
      }}
      onPointerUp={(event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        const next = drag.startWidth + (drag.startX - event.clientX);
        dragRef.current = null;
        setDragging(false);
        onChange(next, true);
      }}
      onPointerCancel={() => {
        dragRef.current = null;
        setDragging(false);
      }}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 60 : 24;
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          onChange(width + step, true);
        } else if (event.key === 'ArrowRight') {
          event.preventDefault();
          onChange(width - step, true);
        } else if (event.key === 'Home' || event.key === '0' || event.key === 'Enter') {
          event.preventDefault();
          onReset();
        } else if (event.key === 'End') {
          event.preventDefault();
          onChange(max, true);
        }
      }}
    >
      <span className="q-split-grip" aria-hidden="true" />
    </div>
  );
}
