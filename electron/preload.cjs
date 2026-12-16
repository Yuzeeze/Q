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
  getRuntimeInfo: () => ipcRenderer.invoke('q:runtime-info'),
  studyWeb: Object.freeze({
    attach: (payload) => ipcRenderer.invoke('q:study-web-attach', payload),
    updateBounds: (bounds) => ipcRenderer.invoke('q:study-web-bounds', bounds),
    hide: (opts) => ipcRenderer.invoke('q:study-web-hide', opts),
    freezeFrame: () => ipcRenderer.invoke('q:study-web-freeze'),
    unfreeze: () => ipcRenderer.invoke('q:study-web-unfreeze'),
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
