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
}));
