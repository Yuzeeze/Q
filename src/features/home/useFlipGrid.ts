import { useCallback, useLayoutEffect, useRef } from 'react';

type RectSnapshot = Map<string, { left: number; top: number }>;

const FLIP_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';
const FLIP_DURATION = 320;

function reducedMotion() {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function useFlipGrid(containerRef: React.RefObject<HTMLElement | null>, layoutKey: string, activeDragId?: string) {
  const previousRects = useRef<RectSnapshot>(new Map());
  const animations = useRef<Map<string, Animation>>(new Map());
  const activeDragRef = useRef(activeDragId);
  activeDragRef.current = activeDragId;

  const capture = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const gridRect = container.getBoundingClientRect();
    const next: RectSnapshot = new Map();
    for (const element of container.querySelectorAll<HTMLElement>('[data-home-card]')) {
      const id = element.dataset.homeCard;
      if (!id) continue;
      const rect = element.getBoundingClientRect();
      next.set(id, { left: rect.left - gridRect.left, top: rect.top - gridRect.top });
    }
    previousRects.current = next;
  }, [containerRef]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const prev = previousRects.current;
    if (!container || prev.size === 0 || reducedMotion()) {
      capture();
      return;
    }

    const gridRect = container.getBoundingClientRect();
    const slots = container.querySelectorAll<HTMLElement>('[data-home-card]');
    for (const element of slots) {
      const id = element.dataset.homeCard;
      if (!id || id === activeDragRef.current) continue;
      const oldPos = prev.get(id);
      if (!oldPos) continue;

      animations.current.get(id)?.cancel();
      animations.current.delete(id);

      const newRect = element.getBoundingClientRect();
      const dx = oldPos.left - (newRect.left - gridRect.left);
      const dy = oldPos.top - (newRect.top - gridRect.top);

      if (Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5) continue;
      if (typeof element.animate !== 'function') continue;

      const animation = element.animate(
        [
          { transform: `translate3d(${dx}px, ${dy}px, 0)` },
          { transform: 'translate3d(0, 0, 0)' },
        ],
        { duration: FLIP_DURATION, easing: FLIP_EASING },
      );
      animations.current.set(id, animation);
      animation.onfinish = () => {
        if (animations.current.get(id) === animation) animations.current.delete(id);
      };
      animation.oncancel = () => {
        if (animations.current.get(id) === animation) animations.current.delete(id);
      };
    }

    capture();
  }, [containerRef, layoutKey, capture]);

  return { capture };
}
