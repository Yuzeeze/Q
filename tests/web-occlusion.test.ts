import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import test from 'node:test';
import {
  computeWebOcclusion,
  createOcclusionRegistry,
} from '../src/features/studio/useWebOcclusion.ts';
import type { RectLike } from '../src/features/studio/rectOverlap.ts';

const require = createRequire(import.meta.url);
const webViewport = rect(260, 96, 780, 860);
const sideRect = rect(820, 240, 1088, 480);
const overlappingRect = rect(420, 140, 960, 620);

function rect(left: number, top: number, right: number, bottom: number): RectLike {
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

function elementAt(rectValue: RectLike): HTMLElement {
  return { getBoundingClientRect: () => rectValue } as HTMLElement;
}

test('occlusion registry starts empty and modal blockers do not require viewport geometry', () => {
  const registry = createOcclusionRegistry();
  assert.equal(computeWebOcclusion(webViewport, new Set(), new Map(), new Map()), false);
  assert.equal(registry.compute(webViewport), false);
  registry.setModal('app', true);
  assert.equal(registry.compute(null), true);
  registry.setModal('app', false);
  assert.equal(registry.compute(webViewport), false);
});

test('side-placed Ask menu stays live while an overlapping menu freezes until cleared', () => {
  const registry = createOcclusionRegistry();
  registry.setRect('ask-menu', sideRect);
  assert.equal(registry.compute(webViewport), false);
  registry.setRect('ask-menu', overlappingRect);
  assert.equal(registry.compute(webViewport), true);
  registry.setRect('ask-menu', null);
  assert.equal(registry.compute(webViewport), false);
});

test('DOM popovers use measured overlap and close without stale entries', () => {
  const registry = createOcclusionRegistry();
  registry.registerPopover('tpl-popover', true, { current: elementAt(sideRect) });
  assert.equal(registry.compute(webViewport), false);
  registry.setElement('tpl-popover', elementAt(overlappingRect));
  assert.equal(registry.compute(webViewport), true);
  registry.registerPopover('tpl-popover', false, { current: null });
  assert.equal(registry.compute(webViewport), false);

  registry.registerPopover('ai-popover', true, { current: elementAt(sideRect) });
  assert.equal(registry.compute(webViewport), false);
  registry.setElement('ai-popover', elementAt(overlappingRect));
  assert.equal(registry.compute(webViewport), true);
  registry.setElement('ai-popover', null);
  assert.equal(registry.compute(webViewport), false);
  assert.equal(registry.size, 0);
});

test('all simultaneous blockers must clear before the web view becomes live', () => {
  const registry = createOcclusionRegistry();
  registry.setModal('app', true);
  registry.setModal('expanded:card1', true);
  registry.setElement('tpl-popover', elementAt(overlappingRect));
  assert.equal(registry.compute(webViewport), true);

  registry.setModal('app', false);
  assert.equal(registry.compute(webViewport), true);
  registry.setModal('expanded:card1', false);
  assert.equal(registry.compute(webViewport), true);
  registry.setElement('tpl-popover', null);
  assert.equal(registry.compute(webViewport), false);
});

test('prefix cleanup removes expanded cards without clearing the app modal', () => {
  const registry = createOcclusionRegistry();
  registry.setModal('app', true);
  registry.setModal('expanded:card1', true);
  registry.setModal('expanded:card2', true);
  registry.clearByPrefix('expanded:');
  assert.equal(registry.compute(null), true);
  assert.equal(registry.size, 1);
  registry.setModal('app', false);
  assert.equal(registry.compute(webViewport), false);
});

test('unknown IDs are safe and repeated StrictMode-style registration leaves no stale entries', () => {
  const registry = createOcclusionRegistry();
  registry.setModal('missing', false);
  registry.setRect('missing', null);
  registry.setElement('missing', null);
  registry.clearByPrefix('missing:');
  assert.equal(registry.size, 0);

  for (let cycle = 0; cycle < 2; cycle += 1) {
    registry.setModal('app', true);
    registry.setRect('ask-menu', overlappingRect);
    registry.setElement('tpl-popover', elementAt(overlappingRect));
    assert.equal(registry.size, 3);
    registry.setModal('app', false);
    registry.setModal('app', false);
    registry.setRect('ask-menu', null);
    registry.setElement('tpl-popover', null);
    assert.equal(registry.size, 0);
    assert.equal(registry.compute(webViewport), false);
  }
});

class FakeWebContents {
  private destroyed = false;
  private url = '';
  readonly mainFrame = {
    url: '',
    processId: 1,
    routingId: 1,
    detached: false,
    framesInSubtree: [] as unknown[],
    executeJavaScript: async () => ({
      videos: [],
      scrollY: 0,
      episodeTitle: null,
      domEpisode: null,
      hasEmbedIframe: false,
    }),
  };
  readonly debugger = {
    isAttached: () => false,
    attach: () => undefined,
    detach: () => undefined,
    sendCommand: async () => ({ data: 'ZmFrZQ==' }),
  };

  on(): this {
    return this;
  }

  setWindowOpenHandler(): void {}

  loadURL(url: string): Promise<void> {
    this.url = url;
    this.mainFrame.url = url;
    return Promise.resolve();
  }

  getURL(): string {
    return this.url;
  }

  getTitle(): string {
    return '';
  }

  canGoBack(): boolean {
    return false;
  }

  canGoForward(): boolean {
    return false;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  capturePage(): Promise<{ isEmpty: () => boolean; toDataURL: () => string }> {
    return Promise.resolve({
      isEmpty: () => false,
      toDataURL: () => 'data:image/png;base64,ZmFrZQ==',
    });
  }

  close(): void {
    this.destroyed = true;
  }
}

class FakeWebContentsView {
  readonly webContents = new FakeWebContents();
  readonly visibleCalls: boolean[] = [];

  setVisible(visible: boolean): void {
    this.visibleCalls.push(visible);
  }

  setBounds(): void {}
}

class FakeMainWindow {
  readonly contentView = {
    children: [] as FakeWebContentsView[],
    addChildView: (view: FakeWebContentsView): void => {
      if (!this.contentView.children.includes(view)) this.contentView.children.push(view);
    },
    removeChildView: (view: FakeWebContentsView): void => {
      const index = this.contentView.children.indexOf(view);
      if (index >= 0) this.contentView.children.splice(index, 1);
    },
  };

  isDestroyed(): boolean {
    return false;
  }

  getContentBounds(): { width: number; height: number } {
    return { width: 1200, height: 800 };
  }

  isFullScreen(): boolean {
    return false;
  }

  setFullScreen(): void {}
}

type FrameResult = { frameId?: number | null; dataUrl: string | null };
type StudyWebManager = {
  attach: (payload: {
    key: string;
    url: string;
    bounds: { x: number; y: number; width: number; height: number };
  }) => Promise<unknown>;
  freezeFrame: (defer?: boolean) => Promise<FrameResult>;
  frameReady: (id: number) => Promise<boolean>;
  unfreeze: () => Promise<boolean>;
  beginCrop: (defer?: boolean) => Promise<FrameResult>;
  endCrop: () => Promise<unknown>;
  releaseAll: (options: { clearCheckpoints: boolean }) => Promise<unknown>;
  getDebugInfo: () => { frozen: boolean };
};
type CreateStudyWebManager = (options: {
  getMainWindow: () => FakeMainWindow;
  getShellView: () => null;
  getWebSession: () => null;
  onEvent: () => void;
  isAllowedUrl: (url: string) => boolean;
}) => StudyWebManager;

function loadStudyWebManagerFactory(): CreateStudyWebManager {
  const loader = Module as unknown as {
    _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
  };
  const originalLoad = loader._load;
  loader._load = (request, parent, isMain) => {
    if (request === 'electron') return { WebContentsView: FakeWebContentsView };
    return originalLoad(request, parent, isMain);
  };
  try {
    const managerModule = require('../electron/studyWebManager.cjs') as {
      createStudyWebManager: CreateStudyWebManager;
    };
    return managerModule.createStudyWebManager;
  } finally {
    loader._load = originalLoad;
  }
}

const createStudyWebManager = loadStudyWebManagerFactory();

async function withStudyWebManager(
  run: (manager: StudyWebManager, view: FakeWebContentsView) => Promise<void>,
): Promise<void> {
  const win = new FakeMainWindow();
  const manager = createStudyWebManager({
    getMainWindow: () => win,
    getShellView: () => null,
    getWebSession: () => null,
    onEvent: () => undefined,
    isAllowedUrl: () => true,
  });
  try {
    await manager.attach({
      key: 'course:web',
      url: 'https://example.com/lecture',
      bounds: { x: 240, y: 80, width: 640, height: 520 },
    });
    const view = win.contentView.children[0];
    assert.ok(view);
    view.visibleCalls.length = 0;
    await run(manager, view);
  } finally {
    await manager.releaseAll({ clearCheckpoints: true });
  }
}

function assertNotHidden(view: FakeWebContentsView): void {
  assert.equal(view.visibleCalls.includes(false), false);
}

test('studyWebManager rejects stale frameReady acknowledgements without hiding the native view', async () => {
  await withStudyWebManager(async (manager, view) => {
    const frame = await manager.freezeFrame(true);
    assert.equal(frame.frameId, 1);
    assert.equal(manager.getDebugInfo().frozen, false);
    assertNotHidden(view);
    assert.equal(await manager.frameReady(999), false);
    assertNotHidden(view);
  });

  await withStudyWebManager(async (manager, view) => {
    const frame = await manager.freezeFrame(true);
    assert.equal(frame.frameId, 1);
    assert.equal(await manager.unfreeze(), true);
    view.visibleCalls.length = 0;
    assert.equal(await manager.frameReady(1), false);
    assertNotHidden(view);
  });

  await withStudyWebManager(async (manager, view) => {
    const first = await manager.freezeFrame(true);
    const second = await manager.freezeFrame(true);
    assert.equal(first.frameId, 1);
    assert.equal(second.frameId, 2);
    assert.equal(await manager.frameReady(1), false);
    assertNotHidden(view);
    assert.equal(await manager.frameReady(2), true);
    assert.equal(manager.getDebugInfo().frozen, true);
    assert.equal(view.visibleCalls.at(-1), false);
  });

  await withStudyWebManager(async (manager, view) => {
    const crop = await manager.beginCrop(true);
    assert.equal(crop.frameId, 1);
    assertNotHidden(view);
    await manager.endCrop();
    view.visibleCalls.length = 0;
    assert.equal(await manager.frameReady(1), false);
    assertNotHidden(view);
  });
});
