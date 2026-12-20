import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { rectsOverlap, type RectLike } from './rectOverlap.ts';

export interface OcclusionRegistry {
  readonly size: number;
  readonly elements: ReadonlyMap<string, HTMLElement>;
  setModal: (id: string, open: boolean) => void;
  setRect: (id: string, rect: RectLike | null) => void;
  setElement: (id: string, element: HTMLElement | null) => void;
  registerPopover: (id: string, open: boolean, ref: RefObject<HTMLElement | null>) => void;
  clearByPrefix: (prefix: string) => void;
  clearDynamic: () => void;
  clear: () => void;
  compute: (viewportRect: RectLike | null) => boolean;
}

export function computeWebOcclusion(
  viewportRect: RectLike | null,
  modals: ReadonlySet<string>,
  rects: ReadonlyMap<string, RectLike>,
  elements: ReadonlyMap<string, HTMLElement>,
): boolean {
  if (modals.size > 0) return true;
  if (!viewportRect) return false;
  for (const rect of rects.values()) {
    if (rectsOverlap(rect, viewportRect)) return true;
  }
  for (const element of elements.values()) {
    if (rectsOverlap(element.getBoundingClientRect(), viewportRect)) return true;
  }
  return false;
}

export function createOcclusionRegistry(): OcclusionRegistry {
  const modals = new Set<string>();
  const rects = new Map<string, RectLike>();
  const elements = new Map<string, HTMLElement>();

  const clearByPrefix = (prefix: string): void => {
    for (const id of modals) {
      if (id.startsWith(prefix)) modals.delete(id);
    }
    for (const id of rects.keys()) {
      if (id.startsWith(prefix)) rects.delete(id);
    }
    for (const id of elements.keys()) {
      if (id.startsWith(prefix)) elements.delete(id);
    }
  };

  const clearDynamic = (): void => {
    rects.clear();
    elements.clear();
  };

  return {
    get size() {
      return modals.size + rects.size + elements.size;
    },
    elements,
    setModal(id, open) {
      if (open) modals.add(id);
      else modals.delete(id);
    },
    setRect(id, rect) {
      if (rect) rects.set(id, rect);
      else rects.delete(id);
    },
    setElement(id, element) {
      if (element) elements.set(id, element);
      else elements.delete(id);
    },
    registerPopover(id, open, ref) {
      if (open && ref.current) elements.set(id, ref.current);
      else elements.delete(id);
    },
    clearByPrefix,
    clearDynamic,
    clear() {
      modals.clear();
      clearDynamic();
    },
    compute(viewportRect) {
      return computeWebOcclusion(viewportRect, modals, rects, elements);
    },
  };
}

export function useWebOcclusion(
  viewportRect: DOMRect | null,
  layoutDeps: readonly unknown[] = [],
) {
  const registryRef = useRef<OcclusionRegistry | null>(null);
  if (!registryRef.current) registryRef.current = createOcclusionRegistry();
  const registry = registryRef.current;
  const viewportRef = useRef<RectLike | null>(viewportRect);
  viewportRef.current = viewportRect;
  const [occluded, setOccluded] = useState(false);
  const occludedRef = useRef(false);
  const mountedRef = useRef(false);
  const frameRef = useRef<number | null>(null);
  const observersRef = useRef(new Map<string, { element: HTMLElement; observer: ResizeObserver }>());

  const publish = useCallback(() => {
    const next = registry.compute(viewportRef.current);
    if (occludedRef.current === next) return;
    occludedRef.current = next;
    setOccluded(next);
  }, [registry]);

  const scheduleMeasure = useCallback(() => {
    if (!mountedRef.current || frameRef.current !== null || typeof window === 'undefined') return;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      if (mountedRef.current) publish();
    });
  }, [publish]);

  const syncObserver = useCallback((id: string, element: HTMLElement | null) => {
    const previous = observersRef.current.get(id);
    if (previous?.element === element) return;
    previous?.observer.disconnect();
    observersRef.current.delete(id);
    if (!element || !mountedRef.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(element);
    observersRef.current.set(id, { element, observer });
  }, [scheduleMeasure]);

  const setModal = useCallback((id: string, open: boolean) => {
    registry.setModal(id, open);
    publish();
  }, [publish, registry]);

  const setRect = useCallback((id: string, rect: RectLike | null) => {
    registry.setRect(id, rect);
    publish();
  }, [publish, registry]);

  const setElement = useCallback((id: string, element: HTMLElement | null) => {
    registry.setElement(id, element);
    syncObserver(id, element);
    publish();
    scheduleMeasure();
  }, [publish, registry, scheduleMeasure, syncObserver]);

  const registerPopover = useCallback((
    id: string,
    open: boolean,
    ref: RefObject<HTMLElement | null>,
  ) => {
    setElement(id, open ? ref.current : null);
  }, [setElement]);

  const clearByPrefix = useCallback((prefix: string) => {
    registry.clearByPrefix(prefix);
    for (const [id, entry] of observersRef.current) {
      if (!id.startsWith(prefix)) continue;
      entry.observer.disconnect();
      observersRef.current.delete(id);
    }
    publish();
    scheduleMeasure();
  }, [publish, registry, scheduleMeasure]);

  const clearDynamic = useCallback(() => {
    registry.clearDynamic();
    for (const entry of observersRef.current.values()) entry.observer.disconnect();
    observersRef.current.clear();
    publish();
    scheduleMeasure();
  }, [publish, registry, scheduleMeasure]);

  useLayoutEffect(() => {
    mountedRef.current = true;
    for (const [id, element] of registry.elements) syncObserver(id, element);
    const onResize = () => scheduleMeasure();
    window.addEventListener('resize', onResize);
    publish();
    scheduleMeasure();
    return () => {
      mountedRef.current = false;
      window.removeEventListener('resize', onResize);
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      for (const entry of observersRef.current.values()) entry.observer.disconnect();
      observersRef.current.clear();
      registry.clear();
    };
  }, [publish, registry, scheduleMeasure, syncObserver]);

  useLayoutEffect(() => {
    viewportRef.current = viewportRect;
    publish();
    scheduleMeasure();
  }, [viewportRect, publish, scheduleMeasure, ...layoutDeps]);

  return useMemo(() => ({
    occluded,
    setModal,
    setRect,
    setElement,
    registerPopover,
    clearByPrefix,
    clearDynamic,
  }), [occluded, setModal, setRect, setElement, registerPopover, clearByPrefix, clearDynamic]);
}
