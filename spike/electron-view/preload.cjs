'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('spikeApi', {
  setBounds: (rect) => ipcRenderer.invoke('spike:set-bounds', rect),
  loadUrl: (url) => ipcRenderer.invoke('spike:load-url', url),
  switchCourse: (courseId, mode, defaultUrl) => ipcRenderer.invoke('spike:switch-course', { courseId, mode, defaultUrl }),
  setFocusCss: (enabled) => ipcRenderer.invoke('spike:set-focus-css', enabled),
  setOverlayMode: (mode, open) => ipcRenderer.invoke('spike:set-overlay', { mode, open }),
  captureWeb: () => ipcRenderer.invoke('spike:capture-web'),
  getMetrics: () => ipcRenderer.invoke('spike:get-metrics'),
  onShortcut: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('spike:shortcut', listener);
    return () => ipcRenderer.removeListener('spike:shortcut', listener);
  },
  onNavInfo: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('spike:nav-info', listener);
    return () => ipcRenderer.removeListener('spike:nav-info', listener);
  },
});
