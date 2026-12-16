export interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width?: number;
  height?: number;
}

/**
 * Pure geometric intersection check used by StudyStudio to enforce
 * Strategy C (layout-scoped non-overlapping overlays keep WebContentsView live)
 * with Strategy A (freeze-frame fallback) ONLY when an overlay actually overlaps
 * the native WebContentsView bounds.
 */
export function rectsOverlap(a: RectLike | null | undefined, b: RectLike | null | undefined, margin = 2): boolean {
  if (!a || !b) return false;
  const aW = a.width ?? (a.right - a.left);
  const aH = a.height ?? (a.bottom - a.top);
  const bW = b.width ?? (b.right - b.left);
  const bH = b.height ?? (b.bottom - b.top);
  if (aW <= 0 || aH <= 0 || bW <= 0 || bH <= 0) return false;
  return (
    a.left < b.right + margin
    && a.right + margin > b.left
    && a.top < b.bottom + margin
    && a.bottom + margin > b.top
  );
}
