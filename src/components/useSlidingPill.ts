import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';

type PillRect = { left: number; top: number; width: number; height: number };

export function useSlidingPill<T extends HTMLElement>(activeSelector: string, dependency: string | number) {
  const containerRef = useRef<T>(null);
  const [rect, setRect] = useState<PillRect | null>(null);
  const [animated, setAnimated] = useState(false);
  const [moving, setMoving] = useState(false);
  const prevRectRef = useRef<PillRect | null>(null);

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const active = container.querySelector<HTMLElement>(activeSelector);
    if (!active) {
      setRect(null);
      return;
    }
    const next: PillRect = {
      left: active.offsetLeft,
      top: active.offsetTop,
      width: active.offsetWidth,
      height: active.offsetHeight,
    };
    setRect((current) => current
      && current.left === next.left && current.top === next.top
      && current.width === next.width && current.height === next.height
      ? current : next);
  }, [activeSelector]);

  useLayoutEffect(() => {
    measure();
  }, [measure, dependency]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [measure]);

  useEffect(() => {
    if (!rect || animated) return;
    const frame = requestAnimationFrame(() => setAnimated(true));
    return () => cancelAnimationFrame(frame);
  }, [rect, animated]);

  useEffect(() => {
    const prev = prevRectRef.current;
    prevRectRef.current = rect;
    if (!animated || !prev || !rect) return;
    if (prev.left === rect.left && prev.top === rect.top && prev.width === rect.width) return;
    setMoving(true);
    const timer = window.setTimeout(() => setMoving(false), 380);
    return () => window.clearTimeout(timer);
  }, [rect, animated]);

  const pillStyle: CSSProperties | undefined = rect ? {
    width: rect.width + 'px',
    height: rect.height + 'px',
    transform: `translate3d(${rect.left}px, ${rect.top}px, 0)`,
  } : undefined;

  return { containerRef, pillStyle, ready: !!rect, animated, moving };
}
