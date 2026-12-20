import type { StudioCard, StudioEdge, StudioFrame } from '../../../shared/studio.ts';

export type DockSide = 'left' | 'right';

export const EDGE_MARGIN = 12;
export const DOCK_SNAP_THRESHOLD = 36;
export const TOP_SNAP_THRESHOLD = 18;
export const DOCK_TOP_START = 54;
export const DOCK_GAP = 12;
export const DOCK_COLLAPSED_HEIGHT = 44;
export const LAYOUT_COL_GAP = 48;
export const LAYOUT_ROW_GAP = 24;

export interface CardRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SnapGuideState {
  dockSide: DockSide | null;
  verticalX: number | null;
  horizontalY: number | null;
}

export interface SideSnapResult {
  x: number;
  y: number;
  dockSide: DockSide | null;
  guide: SnapGuideState | null;
}

export interface CanvasEdgeVisual {
  id: string;
  fromCardId: string;
  toCardId: string;
  kind: StudioEdge['kind'];
  color: string;
  path: string;
  score?: number;
  label?: string;
}

export function cardVisualHeight(frame: Pick<StudioFrame, 'h' | 'collapsed'>): number {
  return frame.collapsed ? DOCK_COLLAPSED_HEIGHT : frame.h;
}

/**
 * Computes magnetic edge-docking coordinates for a dragged card in freeform canvas mode.
 * Coordinates are in scene space; returned `guide` lines are in canvas viewport space so
 * guides always hug the visible left/right/top edge regardless of pan offset.
 */
export function computeSideSnap(params: {
  rawX: number;
  rawY: number;
  cardId: string;
  cardW: number;
  cardH: number;
  collapsed: boolean;
  canvasW: number;
  canvasH: number;
  viewport: { x: number; y: number };
  siblings: readonly Pick<StudioCard, 'id' | 'frame'>[];
}): SideSnapResult {
  const { rawX, rawY, cardId, cardW, collapsed, canvasW, viewport, siblings } = params;
  const effectiveH = collapsed ? DOCK_COLLAPSED_HEIGHT : params.cardH;

  if (canvasW <= 0) {
    return { x: Math.round(rawX), y: Math.round(rawY), dockSide: null, guide: null };
  }

  const sceneLeft = -viewport.x;
  const sceneRight = -viewport.x + canvasW;
  const sceneTop = -viewport.y;

  const leftDockX = Math.round(sceneLeft + EDGE_MARGIN);
  const rightDockX = Math.round(sceneRight - EDGE_MARGIN - cardW);

  const distLeft = Math.abs(rawX - leftDockX);
  const distRight = Math.abs(rawX - rightDockX);
  const nearLeft = (rawX <= leftDockX + DOCK_SNAP_THRESHOLD && rawX >= sceneLeft - cardW * 0.65);
  const nearRight = (rawX + cardW >= sceneRight - EDGE_MARGIN - DOCK_SNAP_THRESHOLD && rawX <= sceneRight + cardW * 0.65);

  let nextX = Math.round(rawX);
  let nextY = Math.round(rawY);
  let dockSide: DockSide | null = null;
  let verticalX: number | null = null;
  let horizontalY: number | null = null;

  // On very narrow panes where a single card spans nearly the whole width, prefer left dock so the title stays visible.
  if (nearLeft && (!nearRight || distLeft <= distRight || cardW >= canvasW - EDGE_MARGIN * 2)) {
    nextX = leftDockX;
    dockSide = 'left';
    verticalX = EDGE_MARGIN;
  } else if (nearRight) {
    nextX = rightDockX;
    dockSide = 'right';
    verticalX = canvasW - EDGE_MARGIN;
  }

  // Softly snap Y to clear the top floating toolbar (`自由画布` / `阅读设置`).
  const topDockY = Math.round(sceneTop + DOCK_TOP_START);
  if (Math.abs(rawY - topDockY) <= TOP_SNAP_THRESHOLD) {
    nextY = topDockY;
    horizontalY = DOCK_TOP_START;
  }

  // When docking onto a side rail, softly align Y directly beneath any existing card on that same rail.
  if (dockSide) {
    const railCards = siblings
      .filter((s) => s.id !== cardId && s.frame.open && s.frame.dockSide === dockSide)
      .sort((a, b) => a.frame.y - b.frame.y);

    for (const sibling of railCards) {
      const sibTop = sibling.frame.y;
      const sibBottom = sibTop + cardVisualHeight(sibling.frame);
      const belowY = Math.round(sibBottom + DOCK_GAP);
      const aboveY = Math.round(sibTop - DOCK_GAP - effectiveH);
      if (Math.abs(nextY - belowY) <= TOP_SNAP_THRESHOLD + 6) {
        nextY = belowY;
        horizontalY = Math.round(belowY + viewport.y);
        break;
      }
      if (aboveY >= topDockY && Math.abs(nextY - aboveY) <= TOP_SNAP_THRESHOLD + 6) {
        nextY = aboveY;
        horizontalY = Math.round(aboveY + viewport.y);
        break;
      }
    }
  }

  const guide: SnapGuideState | null = dockSide !== null || horizontalY !== null
    ? { dockSide, verticalX, horizontalY }
    : null;

  return { x: nextX, y: nextY, dockSide, guide };
}

/**
 * Computes an Obsidian-style smooth cubic Bezier SVG path connecting the nearest facing
 * edges between two cards (right→left, left→right, or bottom→top/top→bottom).
 */
export function computeEdgePath(from: CardRect, to: CardRect): string {
  const fromCx = from.x + from.w / 2;
  const fromCy = from.y + from.h / 2;
  const toCx = to.x + to.w / 2;
  const toCy = to.y + to.h / 2;
  const dx = toCx - fromCx;
  const dy = toCy - fromCy;

  if (Math.abs(dx) >= Math.abs(dy) * 0.85) {
    const fromRight = dx >= 0;
    const x1 = fromRight ? from.x + from.w : from.x;
    const y1 = fromCy;
    const x2 = fromRight ? to.x : to.x + to.w;
    const y2 = toCy;
    const bend = Math.max(48, Math.min(160, Math.abs(x2 - x1) * 0.45));
    const c1x = fromRight ? x1 + bend : x1 - bend;
    const c2x = fromRight ? x2 - bend : x2 + bend;
    return `M ${Math.round(x1)} ${Math.round(y1)} C ${Math.round(c1x)} ${Math.round(y1)}, ${Math.round(c2x)} ${Math.round(y2)}, ${Math.round(x2)} ${Math.round(y2)}`;
  }

  const fromBottom = dy >= 0;
  const x1 = fromCx;
  const y1 = fromBottom ? from.y + from.h : from.y;
  const x2 = toCx;
  const y2 = fromBottom ? to.y : to.y + to.h;
  const bend = Math.max(40, Math.min(140, Math.abs(y2 - y1) * 0.45));
  const c1y = fromBottom ? y1 + bend : y1 - bend;
  const c2y = fromBottom ? y2 - bend : y2 + bend;
  return `M ${Math.round(x1)} ${Math.round(y1)} C ${Math.round(x1)} ${Math.round(c1y)}, ${Math.round(x2)} ${Math.round(c2y)}, ${Math.round(x2)} ${Math.round(y2)}`;
}

/**
 * Collects drawable graph edges connecting currently open cards.
 * Automatically derives real `parent` links from follow-up cards (`source.parentCardId`)
 * and merges optional `related` / `manual` edges prepared for future relevance graphs.
 */
export function buildCanvasEdges(
  openCards: readonly StudioCard[],
  extraEdges: readonly StudioEdge[] = [],
): CanvasEdgeVisual[] {
  const cardById = new Map<string, StudioCard>();
  for (const card of openCards) {
    if (card.frame.open) cardById.set(card.id, card);
  }

  const seen = new Set<string>();
  const out: CanvasEdgeVisual[] = [];

  const pushEdge = (edge: StudioEdge) => {
    if (edge.fromCardId === edge.toCardId) return;
    const from = cardById.get(edge.fromCardId);
    const to = cardById.get(edge.toCardId);
    if (!from || !to) return;
    const pairKey = `${edge.kind}:${edge.fromCardId}->${edge.toCardId}`;
    if (seen.has(pairKey)) return;
    seen.add(pairKey);
    const fromRect: CardRect = { x: from.frame.x, y: from.frame.y, w: from.frame.w, h: cardVisualHeight(from.frame) };
    const toRect: CardRect = { x: to.frame.x, y: to.frame.y, w: to.frame.w, h: cardVisualHeight(to.frame) };
    out.push({
      id: edge.id,
      fromCardId: edge.fromCardId,
      toCardId: edge.toCardId,
      kind: edge.kind,
      color: to.color || from.color,
      path: computeEdgePath(fromRect, toRect),
      score: edge.score,
      label: edge.label,
    });
  };

  for (const card of openCards) {
    if (!card.frame.open) continue;
    if (card.source.surface === 'card' && card.source.parentCardId) {
      pushEdge({
        id: `parent:${card.source.parentCardId}->${card.id}`,
        fromCardId: card.source.parentCardId,
        toCardId: card.id,
        kind: 'parent',
      });
    }
  }

  for (const edge of extraEdges) {
    pushEdge(edge);
  }

  return out;
}

/**
 * Deterministic preliminary graph-ready layout for `整理画布`.
 * - Starts below the floating toolbar (`DOCK_TOP_START`) so cards never hide behind controls.
 * - Clusters connected cards together (hub card on the left, linked follow-ups/neighbors in the next column)
 *   to keep future Obsidian-style edge networks readable with minimal crossings.
 * - Falls back to clean non-overlapping column packing when cards have no edges yet.
 */
export function computeInitialClusterLayout(
  cards: readonly StudioCard[],
  canvasW: number,
  edges: readonly Pick<StudioEdge, 'fromCardId' | 'toCardId' | 'kind'>[] = [],
): StudioCard[] {
  const open = cards.filter((c) => c.frame.open);
  if (!open.length) return cards.map((c) => c);

  const openIds = new Set(open.map((c) => c.id));
  const adjacency = new Map<string, Set<string>>();
  for (const card of open) adjacency.set(card.id, new Set());
  for (const edge of edges) {
    if (!openIds.has(edge.fromCardId) || !openIds.has(edge.toCardId) || edge.fromCardId === edge.toCardId) continue;
    adjacency.get(edge.fromCardId)!.add(edge.toCardId);
    adjacency.get(edge.toCardId)!.add(edge.fromCardId);
  }

  const hasConnections = Array.from(adjacency.values()).some((set) => set.size > 0);
  const placements = new Map<string, { x: number; y: number }>();

  if (!hasConnections) {
    const safeW = Math.max(320, canvasW);
    const maxW = Math.max(...open.map((c) => c.frame.w));
    const colStep = Math.max(maxW, 380) + LAYOUT_ROW_GAP;
    const cols = Math.max(1, Math.floor((safeW - EDGE_MARGIN * 2 + LAYOUT_ROW_GAP) / colStep));
    const colBottom = new Array<number>(cols).fill(DOCK_TOP_START);

    for (const card of open) {
      let bestCol = 0;
      for (let i = 1; i < cols; i++) {
        if (colBottom[i] < colBottom[bestCol]) bestCol = i;
      }
      const x = cols === 1 ? EDGE_MARGIN : EDGE_MARGIN + bestCol * colStep;
      const y = colBottom[bestCol];
      placements.set(card.id, { x: Math.round(x), y: Math.round(y) });
      colBottom[bestCol] = y + cardVisualHeight(card.frame) + LAYOUT_ROW_GAP;
    }
  } else {
    // Group connected components and lay out each cluster by BFS depth (left -> right).
    const visited = new Set<string>();
    const cardById = new Map(open.map((c) => [c.id, c]));
    let clusterTop = DOCK_TOP_START;

    const orderedRoots = [...open].sort((a, b) => (adjacency.get(b.id)!.size - adjacency.get(a.id)!.size) || (a.createdAt - b.createdAt));

    for (const root of orderedRoots) {
      if (visited.has(root.id)) continue;
      const levels: StudioCard[][] = [];
      const queue: Array<{ id: string; depth: number }> = [{ id: root.id, depth: 0 }];
      visited.add(root.id);

      while (queue.length > 0) {
        const cur = queue.shift()!;
        const curCard = cardById.get(cur.id)!;
        if (!levels[cur.depth]) levels[cur.depth] = [];
        levels[cur.depth].push(curCard);
        for (const neighborId of adjacency.get(cur.id)!) {
          if (visited.has(neighborId)) continue;
          visited.add(neighborId);
          queue.push({ id: neighborId, depth: cur.depth + 1 });
        }
      }

      let cursorX = EDGE_MARGIN;
      let clusterBottom = clusterTop;
      for (const column of levels) {
        let cursorY = clusterTop;
        let maxColW = 0;
        for (const card of column) {
          placements.set(card.id, { x: Math.round(cursorX), y: Math.round(cursorY) });
          cursorY += cardVisualHeight(card.frame) + LAYOUT_ROW_GAP;
          maxColW = Math.max(maxColW, card.frame.w);
        }
        clusterBottom = Math.max(clusterBottom, cursorY);
        cursorX += maxColW + LAYOUT_COL_GAP;
      }
      clusterTop = clusterBottom + LAYOUT_ROW_GAP;
    }
  }

  return cards.map((card) => {
    const pos = placements.get(card.id);
    if (!pos) return card;
    const { dockSide: _cleared, ...restFrame } = card.frame;
    return {
      ...card,
      frame: { ...restFrame, x: pos.x, y: pos.y },
    };
  });
}
