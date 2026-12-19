import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const { createWebCapture } = createRequire(import.meta.url)('../electron/webCapture.cjs');

test('web capture preserves pool ownership, debugger isolation and cleanup on failure', async () => {
  let attached = true;
  let native = false;
  let fail = false;
  let detached = 0;
  const wc = {
    isDestroyed: () => false,
    capturePage: async () => ({ isEmpty: () => !native, toDataURL: () => 'native' }),
    debugger: {
      isAttached: () => attached,
      attach() { attached = true; },
      detach() { attached = false; detached++; },
      async sendCommand(name: string, args: unknown) {
        assert.equal(name, 'Page.captureScreenshot');
        assert.deepEqual(args, { format: 'png', captureBeyondViewport: false });
        if (fail) throw new Error('surface unavailable');
        return { data: 'abc' };
      },
    },
  };
  const entry = { key: 'a', view: { webContents: wc } };
  const capture = createWebCapture(new Map([['a', entry]]));
  assert.equal(await capture.captureViewPngDataUrl(entry), null);
  assert.equal(detached, 0);
  attached = false;
  native = true;
  assert.equal(await capture.captureViewPngDataUrl({ ...entry }), null);
  assert.equal(await capture.captureViewPngDataUrl(entry), 'native');
  assert.equal(capture.diagnostics().cdpFallbackCount, 0);
  native = false;
  assert.equal(await capture.captureViewPngDataUrl(entry), 'data:image/png;base64,abc');
  fail = true;
  assert.equal(await capture.captureViewPngDataUrl(entry), null);
  assert.equal(detached, 2);
  assert.equal(capture.diagnostics().ownedDebuggerCount, 0);
});
