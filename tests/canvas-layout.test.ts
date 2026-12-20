import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultStudioState,
  studioFrameSchema,
  studioStateSchema,
  type StudioCard,
  type StudioEdge,
} from '../shared/studio.ts';
import {
  buildCanvasEdges,
  computeEdgePath,
  computeInitialClusterLayout,
  computeSideSnap,
  DOCK_COLLAPSED_HEIGHT,
  DOCK_GAP,
  DOCK_TOP_START,
  EDGE_MARGIN,
} from '../src/features/studio/canvasLayout.ts';

function makeCard(overrides: Partial<StudioCard> & { id: string }): StudioCard {
  const { id, frame, source, ...rest } = overrides;
  return {
    id,
    kind: 'qa',
    provider: 'chatgpt',
    model: 'gpt-6-luna',
    templateId: 'tpl-why',
    title: `Card ${id}`,
    color: '#2F6798',
    source: source ?? {
      surface: 'free',
      title: '自由提问',
      quote: '',
      contextSnippet: '',
    },
    messages: [],
    frame: {
      x: 100,
      y: 120,
      w: 360,
      h: 280,
      z: 1,
      collapsed: false,
      open: true,
      ...frame,
    },
    createdAt: 1,
    updatedAt: 1,
    ...rest,
  };
}

test('computeSideSnap magnetically docks to left and right viewport edges and detaches smoothly', () => {
  const viewport = { x: -40, y: -20 };
  const canvasW = 900;
  const canvasH = 700;

  // Near left edge (sceneLeft = 40, leftDockX = 52)
  const left = computeSideSnap({
    rawX: 72,
    rawY: 160,
    cardId: 'a',
    cardW: 360,
    cardH: 260,
    collapsed: false,
    canvasW,
    canvasH,
    viewport,
    siblings: [],
  });
  assert.equal(left.dockSide, 'left');
  assert.equal(left.x, 40 + EDGE_MARGIN);
  assert.equal(left.guide?.dockSide, 'left');
  assert.equal(left.guide?.verticalX, EDGE_MARGIN);

  // Near right edge (sceneRight = 940, rightDockX = 940 - 12 - 360 = 568)
  const right = computeSideSnap({
    rawX: 542,
    rawY: 180,
    cardId: 'a',
    cardW: 360,
    cardH: 260,
    collapsed: false,
    canvasW,
    canvasH,
    viewport,
    siblings: [],
  });
  assert.equal(right.dockSide, 'right');
  assert.equal(right.x, 568);
  assert.equal(right.guide?.dockSide, 'right');
  assert.equal(right.guide?.verticalX, canvasW - EDGE_MARGIN);

  // Pulled past threshold detaches cleanly
  const detached = computeSideSnap({
    rawX: 220,
    rawY: 180,
    cardId: 'a',
    cardW: 360,
    cardH: 260,
    collapsed: false,
    canvasW,
    canvasH,
    viewport,
    siblings: [],
  });
  assert.equal(detached.dockSide, null);
  assert.equal(detached.x, 220);
  assert.equal(detached.guide, null);
});

test('computeSideSnap clears top toolbar and stacks cleanly under existing side-docked cards', () => {
  const existing = makeCard({
    id: 'docked-1',
    frame: { x: EDGE_MARGIN, y: DOCK_TOP_START, w: 340, h: 280, z: 1, collapsed: true, open: true, dockSide: 'left' },
  });

  // Top edge snap avoids overlapping `.studio-view-tools`
  const topSnap = computeSideSnap({
    rawX: 20,
    rawY: DOCK_TOP_START + 8,
    cardId: 'b',
    cardW: 340,
    cardH: 280,
    collapsed: true,
    canvasW: 800,
    canvasH: 600,
    viewport: { x: 0, y: 0 },
    siblings: [],
  });
  assert.equal(topSnap.dockSide, 'left');
  assert.equal(topSnap.y, DOCK_TOP_START);
  assert.equal(topSnap.guide?.horizontalY, DOCK_TOP_START);

  // Stacking beneath a collapsed left-docked card uses collapsed height + DOCK_GAP
  const expectedBelow = DOCK_TOP_START + DOCK_COLLAPSED_HEIGHT + DOCK_GAP;
  const stacked = computeSideSnap({
    rawX: 18,
    rawY: expectedBelow + 10,
    cardId: 'b',
    cardW: 340,
    cardH: 260,
    collapsed: false,
    canvasW: 800,
    canvasH: 600,
    viewport: { x: 0, y: 0 },
    siblings: [existing],
  });
  assert.equal(stacked.dockSide, 'left');
  assert.equal(stacked.y, expectedBelow);
  assert.equal(stacked.guide?.horizontalY, expectedBelow);
});

test('buildCanvasEdges merges real parent links with future related/manual edges and computes Bezier paths', () => {
  const parent = makeCard({ id: 'p1', frame: { x: 12, y: 60, w: 320, h: 220, z: 1, collapsed: false, open: true } });
  const child = makeCard({
    id: 'c1',
    color: '#0F766E',
    source: { surface: 'card', parentCardId: 'p1', title: 'Parent', quote: 'sub', contextSnippet: '' },
    frame: { x: 420, y: 80, w: 320, h: 220, z: 2, collapsed: false, open: true },
  });
  const peer = makeCard({ id: 'c2', frame: { x: 12, y: 340, w: 320, h: 220, z: 3, collapsed: false, open: true } });
  const closed = makeCard({ id: 'hidden', frame: { x: 0, y: 0, w: 320, h: 220, z: 1, collapsed: false, open: false } });

  const extraEdges: StudioEdge[] = [
    { id: 'rel-1', fromCardId: 'p1', toCardId: 'c2', kind: 'related', score: 0.82 },
    { id: 'dup-parent', fromCardId: 'p1', toCardId: 'c1', kind: 'parent' },
    { id: 'self', fromCardId: 'p1', toCardId: 'p1', kind: 'manual' },
    { id: 'to-hidden', fromCardId: 'p1', toCardId: 'hidden', kind: 'related' },
  ];

  const edges = buildCanvasEdges([parent, child, peer, closed], extraEdges);
  assert.equal(edges.length, 2);
  assert.equal(edges[0].kind, 'parent');
  assert.equal(edges[1].kind, 'related');
  assert.equal(edges[1].score, 0.82);
  assert.match(edges[0].path, /^M \d+ \d+ C /);

  const verticalPath = computeEdgePath(
    { x: 12, y: 60, w: 320, h: 200 },
    { x: 12, y: 320, w: 320, h: 200 },
  );
  assert.match(verticalPath, /^M 172 260 C /);
});

test('computeInitialClusterLayout places cards below toolbar, groups connected clusters, and clears dockSide', () => {
  const hub = makeCard({
    id: 'hub',
    createdAt: 1,
    frame: { x: 500, y: 10, w: 340, h: 240, z: 1, collapsed: true, open: true, dockSide: 'right' },
  });
  const child = makeCard({
    id: 'child',
    createdAt: 2,
    source: { surface: 'card', parentCardId: 'hub', title: 'Hub', quote: 'detail', contextSnippet: '' },
    frame: { x: 40, y: 10, w: 340, h: 200, z: 2, collapsed: false, open: true },
  });
  const solo = makeCard({
    id: 'solo',
    createdAt: 3,
    frame: { x: 20, y: 10, w: 340, h: 200, z: 3, collapsed: false, open: true },
  });

  const edges = buildCanvasEdges([hub, child, solo]);
  const laidOut = computeInitialClusterLayout([hub, child, solo], 920, edges);
  const byId = new Map(laidOut.map((c) => [c.id, c]));

  const pHub = byId.get('hub')!;
  const pChild = byId.get('child')!;
  const pSolo = byId.get('solo')!;

  assert.equal(pHub.frame.dockSide, undefined);
  assert.equal(pHub.frame.collapsed, true);
  assert.ok(pHub.frame.y >= DOCK_TOP_START);
  assert.equal(pHub.frame.x, EDGE_MARGIN);
  assert.ok(pChild.frame.x > pHub.frame.x + pHub.frame.w, 'linked child sits to the right of its hub');
  assert.ok(pSolo.frame.y >= pHub.frame.y + DOCK_COLLAPSED_HEIGHT + DOCK_GAP, 'separate component sits below');
});

test('studio schema accepts optional dockSide and edges while keeping legacy states valid', () => {
  const legacyFrame = { x: 10, y: 20, w: 360, h: 280, z: 1, collapsed: false, open: true };
  assert.equal(studioFrameSchema.safeParse(legacyFrame).success, true);
  assert.equal(studioFrameSchema.safeParse({ ...legacyFrame, dockSide: 'left' }).success, true);
  assert.equal(studioFrameSchema.safeParse({ ...legacyFrame, dockSide: 'right' }).success, true);
  assert.equal(studioFrameSchema.safeParse({ ...legacyFrame, dockSide: 'top' }).success, false);

  const state = defaultStudioState('linear-algebra');
  assert.equal(studioStateSchema.safeParse(state).success, true);
  const withEdges = {
    ...state,
    edges: [{ id: 'e1', fromCardId: 'a', toCardId: 'b', kind: 'related' as const, score: 0.75, label: '相关' }],
  };
  assert.equal(studioStateSchema.safeParse(withEdges).success, true);
  assert.equal(
    studioStateSchema.safeParse({
      ...state,
      edges: [{ id: 'e1', fromCardId: 'a', toCardId: 'b', kind: 'related', score: 1.5 }],
    }).success,
    false,
  );
});
