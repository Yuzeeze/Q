'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('qDesktop', Object.freeze({
  mode: 'desktop',
  versions: Object.freeze({
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  }),
  openExternal: (url) => ipcRenderer.invoke('q:open-external', url),
  copyText: (text) => ipcRenderer.invoke('q:copy-text', text),
  getRuntimeInfo: () => ipcRenderer.invoke('q:runtime-info'),
  closeWindow: () => ipcRenderer.invoke('q:window-close'),
  studyWeb: Object.freeze({
    attach: (payload) => ipcRenderer.invoke('q:study-web-attach', payload),
    updateBounds: (bounds) => ipcRenderer.invoke('q:study-web-bounds', bounds),
    hide: (opts) => ipcRenderer.invoke('q:study-web-hide', opts),
    frameReady: (id) => ipcRenderer.invoke('q:study-web-frame-ready', id),
    freezeFrame: () => ipcRenderer.invoke('q:study-web-freeze'),
    unfreeze: () => ipcRenderer.invoke('q:study-web-unfreeze'),
    beginCrop: () => ipcRenderer.invoke('q:study-web-begin-crop'),
    endCrop: (opts) => ipcRenderer.invoke('q:study-web-end-crop', opts),
    locate: (opts) => ipcRenderer.invoke('q:study-web-locate', opts),
    setCleanMode: (enabled) => ipcRenderer.invoke('q:study-web-clean-mode', enabled),
    getSelection: () => ipcRenderer.invoke('q:study-web-selection'),
    clearSelection: () => ipcRenderer.invoke('q:study-web-clear-selection'),
    syncAnchors: (key, anchors) => ipcRenderer.invoke('q:study-web-sync-anchors', key, anchors),
    navigate: (action, url) => ipcRenderer.invoke('q:study-web-navigate', action, url),
    getState: (key) => ipcRenderer.invoke('q:study-web-state', key),
    releaseAll: (opts) => ipcRenderer.invoke('q:study-web-release-all', opts),
    onEvent: (listener) => {
      if (typeof listener !== 'function') return () => undefined;
      const wrapped = (_event, payload) => listener(payload);
      ipcRenderer.on('q:study-web-event', wrapped);
      return () => ipcRenderer.removeListener('q:study-web-event', wrapped);
    },
  }),
}));
