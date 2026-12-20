'use strict';

const { assertTrustedIpcSender } = require('./security.cjs');

// Registration precedes shell creation. Resolve the current frame and origin on every call.
function registerStudyWebIpc(ipcMain, studyWebManager, getShellContents, getTrustedOrigin) {
  function handle(channel, handler) {
    ipcMain.handle(channel, (event, ...args) => {
      assertTrustedIpcSender(event, getShellContents(), getTrustedOrigin());
      return handler(...args);
    });
  }

  handle('q:study-web-attach', async (payload) => {
    return studyWebManager.attach(payload);
  });
  handle('q:study-web-bounds', (bounds) => {
    return studyWebManager.updateBounds(bounds);
  });
  handle('q:study-web-hide', async (opts) => {
    return studyWebManager.hide(opts || {});
  });
  handle('q:study-web-frame-ready', (id) => studyWebManager.frameReady(id));
  handle('q:study-web-freeze', async () => {
    return studyWebManager.freezeFrame(true);
  });
  handle('q:study-web-unfreeze', () => {
    return studyWebManager.unfreeze();
  });
  handle('q:study-web-begin-crop', async () => {
    return studyWebManager.beginCrop(true);
  });
  handle('q:study-web-end-crop', async (opts) => {
    return studyWebManager.endCrop(opts || {});
  });
  handle('q:study-web-locate', async (opts) => {
    return studyWebManager.locate(opts || {});
  });
  handle('q:study-web-clean-mode', async (enabled) => {
    return studyWebManager.setCleanMode(Boolean(enabled));
  });
  handle('q:study-web-selection', async () => {
    return studyWebManager.getSelection();
  });
  handle('q:study-web-clear-selection', async () => {
    return studyWebManager.clearSelection();
  });
  handle('q:study-web-sync-anchors', async (key, anchors) => {
    return studyWebManager.syncAnchors(key, anchors);
  });
  handle('q:study-web-navigate', async (action, url) => {
    return studyWebManager.navigate(action, url);
  });
  handle('q:study-web-state', async (key) => {
    return studyWebManager.getState(key);
  });
  handle('q:study-web-release-all', async (opts) => {
    return studyWebManager.releaseAll(opts || {});
  });
}

module.exports = { registerStudyWebIpc };
