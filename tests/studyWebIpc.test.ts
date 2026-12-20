import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import type { StudyWebBridge } from '../src/platform/adapter.ts';

const { registerStudyWebIpc } = createRequire(import.meta.url)('../electron/studyWebIpc.cjs');

test('study web preload forwards the explicit operations and rejects foreign frames before dispatch', async () => {
  const operations: Record<Exclude<keyof StudyWebBridge, 'onEvent'>, unknown[]> = {
    attach: [{ key: 'a' }], updateBounds: [{ width: 420 }], hide: [{ pauseVideo: true }],
    frameReady: [42], freezeFrame: [], unfreeze: [], beginCrop: [], endCrop: [{ resumeIfWasPlaying: true }],
    locate: [{ timestampSec: 15 }], setCleanMode: [true], getSelection: [], clearSelection: [],
    syncAnchors: ['a', []], navigate: ['open', 'https://example.org'], getState: ['a'], releaseAll: [{}],
  };
  const origin = 'http://127.0.0.1:5173';
  const mainFrame = { url: origin + '/' };
  let senderFrame = mainFrame;
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const calls: unknown[] = [];
  const manager = Object.fromEntries(Object.keys(operations).map(name => [name, (...args: unknown[]) => {
    calls.push(name);
    return { name, args };
  }]));
  registerStudyWebIpc({ handle: handlers.set.bind(handlers) }, manager, () => ({ mainFrame }), () => origin);
  const ipcRenderer = {
    invoke: async (channel: string, ...args: unknown[]) => handlers.get(channel)!({ senderFrame }, ...args),
  };
  let bridge!: Record<string, (...args: unknown[]) => Promise<unknown>>;
  const contextBridge = {
    exposeInMainWorld(_name: string, desktop: { studyWeb: typeof bridge }) { bridge = desktop.studyWeb; },
  };
  runInNewContext(readFileSync('electron/preload.cjs', 'utf8'), {
    require: () => ({ contextBridge, ipcRenderer }), process: { versions: {} },
  });
  assert.equal(handlers.size, Object.keys(operations).length);
  for (const [name, args] of Object.entries(operations)) {
    senderFrame = mainFrame;
    const expected = name === 'freezeFrame' || name === 'beginCrop' ? [true] : args;
    assert.deepEqual(await bridge[name](...args), { name, args: expected });
    senderFrame = { ...mainFrame };
    await assert.rejects(bridge[name](...args), /sender frame rejected/);
    senderFrame = mainFrame;
    mainFrame.url = 'https://example.org';
    await assert.rejects(bridge[name](...args), /sender origin rejected/);
    mainFrame.url = origin + '/';
  }
  assert.deepEqual(calls, Object.keys(operations));
});
