import type { HomeInstanceId } from '../../../shared/home.ts';

export type PackInput = {
  id: HomeInstanceId;
  columns: number;
  height: number;
  locked: boolean;
};

export type PackedSlot = {
  id: HomeInstanceId;
  colStart: number;
  colSpan: number;
  top: number;
  height: number;
  stretched: boolean;
};

const MAX_STRETCH_DELTA = 180;

/**
 * Deterministic 12-column skyline packer for the Home Bento grid.
 * Places each card at the lowest available vertical coordinate (leftmost tie-break)
 * so short cards naturally fill space beneath other short cards beside tall neighbors,
 * while gently equalizing bottom edges of close-height sibling rows with no card underneath.
 */
export function packHomeGrid(
  items: readonly PackInput[],
  gap = 16,
  totalCols = 12,
): { slots: PackedSlot[]; totalHeight: number } {
  const colY = new Array<number>(totalCols).fill(0);
  const slots: PackedSlot[] = [];

  for (const item of items) {
    const colSpan = Math.max(1, Math.min(totalCols, Math.round(item.columns)));
    const height = Math.max(1, Math.round(item.height));
    let bestCol = 0;
    let bestY = Number.POSITIVE_INFINITY;

    for (let start = 0; start <= totalCols - colSpan; start++) {
      let y = 0;
      for (let c = start; c < start + colSpan; c++) {
        if (colY[c] > y) y = colY[c];
      }
      if (y < bestY) {
        bestY = y;
        bestCol = start;
      }
    }

    const top = Number.isFinite(bestY) ? bestY : 0;
    slots.push({ id: item.id, colStart: bestCol, colSpan, top, height, stretched: false });
    const nextY = top + height + gap;
    for (let c = bestCol; c < bestCol + colSpan; c++) colY[c] = nextY;
  }

  const maxColY = colY.reduce((m, y) => Math.max(m, y), 0);
  const totalHeight = Math.max(0, maxColY - gap);
  const lockedById = new Map(items.map((item) => [item.id, item.locked]));

  for (const slot of slots) {
    if (lockedById.get(slot.id)) continue;
    const slotEnd = slot.colStart + slot.colSpan;
    const slotBottom = slot.top + slot.height;

    let ceiling = totalHeight;
    for (const other of slots) {
      if (other === slot) continue;
      if (other.colStart < slotEnd && other.colStart + other.colSpan > slot.colStart && other.top >= slotBottom) {
        ceiling = Math.min(ceiling, other.top - gap);
      }
    }

    let partnerBottom = slotBottom;
    for (const other of slots) {
      if (other === slot || other.top !== slot.top) continue;
      const otherBottom = other.top + other.height;
      if (otherBottom > partnerBottom && otherBottom <= ceiling) {
        partnerBottom = otherBottom;
      }
    }

    const delta = partnerBottom - slotBottom;
    if (delta > 0 && delta <= MAX_STRETCH_DELTA) {
      slot.height = partnerBottom - slot.top;
      slot.stretched = true;
    }
  }

  return { slots, totalHeight };
}

export type DropCandidateRect = {
  id: HomeInstanceId;
  left: number;
  top: number;
  width: number;
  height: number;
};

export function findBestDropTarget(params: {
  dragId: HomeInstanceId;
  pointer: { x: number; y: number };
  dragRect: { left: number; top: number; width: number; height: number };
  sourceRect?: { left: number; top: number; width: number; height: number };
  candidates: readonly DropCandidateRect[];
  packItems: readonly PackInput[];
  gridWidth: number;
  gap: number;
  totalCols?: number;
}): { id: HomeInstanceId; cx: number; cy: number; reason: 'pointer' | 'overlap' | 'pocket' } | undefined {
  const { dragId, pointer, dragRect, sourceRect, candidates, packItems, gridWidth, gap, totalCols = 12 } = params;

  const dragRight = dragRect.left + dragRect.width;
  const dragBottom = dragRect.top + dragRect.height;
  const dragArea = Math.max(1, dragRect.width * dragRect.height);
  const cardCx = dragRect.left + dragRect.width / 2;
  const cardCy = dragRect.top + dragRect.height / 2;
  const curCx = sourceRect ? sourceRect.left + sourceRect.width / 2 : cardCx;
  const curCy = sourceRect ? sourceRect.top + sourceRect.height / 2 : cardCy;
  const curDist = Math.hypot(cardCx - curCx, cardCy - curCy);
  const fromIndex = packItems.findIndex((item) => item.id === dragId);
  const trackWidth = gridWidth > 0 ? (gridWidth - gap * (totalCols - 1)) / totalCols : 0;

  // Verify a candidate swap actually places `dragId` near the floating card (prevents grazing
  // the bottom edge of a tall neighbor from yanking the dragged card all the way to y = 0).
  const isPlausibleSwap = (cand: DropCandidateRect, isPointerHit: boolean): boolean => {
    if (fromIndex < 0 || trackWidth <= 0) return true;
    const toIndex = packItems.findIndex((item) => item.id === cand.id);
    if (toIndex < 0 || toIndex === fromIndex) return false;
    const trial = [...packItems];
    const [moved] = trial.splice(fromIndex, 1);
    trial.splice(toIndex, 0, moved);
    const { slots } = packHomeGrid(trial, gap, totalCols);
    const placed = slots.find((slot) => slot.id === dragId);
    if (!placed) return false;
    const left = placed.colStart * (trackWidth + gap);
    const width = placed.colSpan * trackWidth + (placed.colSpan - 1) * gap;
    const right = left + width;
    const top = placed.top;
    const bottom = top + placed.height;

    if (isPointerHit && pointer.x >= left && pointer.x <= right && pointer.y >= top && pointer.y <= bottom) return true;
    const iy = Math.max(0, Math.min(dragBottom, bottom) - Math.max(dragRect.top, top));
    // Allowing wider cross-column drops (e.g. dragging a 6-col card onto a 12-col card's center)
    if (isPointerHit && cand.width > dragRect.width * 1.35 && iy > 0) return true;
    const ix = Math.max(0, Math.min(dragRight, right) - Math.max(dragRect.left, left));
    const ratio = (ix * iy) / Math.min(dragArea, Math.max(1, width * placed.height));
    if (ratio >= 0.16) return true;
    const newDist = Math.hypot(cardCx - (left + width / 2), cardCy - (top + placed.height / 2));
    return newDist < curDist * 0.88;
  };

  // 1. Direct pointer hit keeps keyboard/automation dragTo and cursor-guided drops exact.
  for (const cand of candidates) {
    if (cand.id === dragId) continue;
    if (pointer.x >= cand.left && pointer.x <= cand.left + cand.width
      && pointer.y >= cand.top && pointer.y <= cand.top + cand.height) {
      if (isPlausibleSwap(cand, true)) {
        return { id: cand.id, cx: cand.left + cand.width / 2, cy: cand.top + cand.height / 2, reason: 'pointer' };
      }
    }
  }

  // 2. Floating card body overlap / center hit fixes dragging from the far-left grip handle over right-hand cards.
  const halfGap = gap / 2;

  let bestOverlap: { cand: DropCandidateRect; score: number } | undefined;
  for (const cand of candidates) {
    if (cand.id === dragId) continue;
    const candRight = cand.left + cand.width;
    const candBottom = cand.top + cand.height;
    const centerInside = cardCx >= cand.left - halfGap && cardCx <= candRight + halfGap
      && cardCy >= cand.top - halfGap && cardCy <= candBottom + halfGap;
    const ix = Math.max(0, Math.min(dragRight, candRight) - Math.max(dragRect.left, cand.left));
    const iy = Math.max(0, Math.min(dragBottom, candBottom) - Math.max(dragRect.top, cand.top));
    const area = ix * iy;
    const ratio = area / Math.min(dragArea, Math.max(1, cand.width * cand.height));
    const score = centerInside ? Math.max(ratio, 0.5) + 0.5 : ratio;
    if ((centerInside || ratio >= 0.22) && (!bestOverlap || score > bestOverlap.score) && isPlausibleSwap(cand, false)) {
      bestOverlap = { cand, score };
    }
  }
  if (bestOverlap) {
    const { cand } = bestOverlap;
    return { id: cand.id, cx: cand.left + cand.width / 2, cy: cand.top + cand.height / 2, reason: 'overlap' };
  }

  // 3. Empty-pocket virtual insertion: snap cleanly into open right-column pockets under shorter cards.
  if (packItems.length < 2 || fromIndex < 0 || trackWidth <= 0) return undefined;
  if (curDist < 64) return undefined;

  let bestPocket: { id: HomeInstanceId; cx: number; cy: number; dist: number } | undefined;
  for (let to = 0; to < packItems.length; to++) {
    if (to === fromIndex) continue;
    const trial = [...packItems];
    const [moved] = trial.splice(fromIndex, 1);
    trial.splice(to, 0, moved);
    const { slots } = packHomeGrid(trial, gap, totalCols);
    const placed = slots.find((slot) => slot.id === dragId);
    if (!placed) continue;
    const slotLeft = placed.colStart * (trackWidth + gap);
    const slotWidth = placed.colSpan * trackWidth + (placed.colSpan - 1) * gap;
    const slotCx = slotLeft + slotWidth / 2;
    const slotCy = placed.top + placed.height / 2;
    const dist = Math.hypot(cardCx - slotCx, cardCy - slotCy);
    if (!bestPocket || dist < bestPocket.dist) {
      bestPocket = { id: packItems[to].id, cx: slotCx, cy: slotCy, dist };
    }
  }

  const maxSnapRadius = Math.max(dragRect.width, dragRect.height) * 0.72;
  if (bestPocket && bestPocket.dist < curDist * 0.62 && bestPocket.dist <= maxSnapRadius) {
    return { id: bestPocket.id, cx: bestPocket.cx, cy: bestPocket.cy, reason: 'pocket' };
  }
  return undefined;
}
