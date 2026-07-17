const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vsl', {
  getSources: () => ipcRenderer.invoke('get-sources'),
  saveVideo: (data) => ipcRenderer.invoke('save-video', data),
  chooseSaveFolder: () => ipcRenderer.invoke('choose-save-folder'),
  getVersion: () => ipcRenderer.invoke('get-version'),
  deckOpen: () => ipcRenderer.invoke('deck-open'),
  deckClose: () => ipcRenderer.invoke('deck-close'),
  deckCommand: (cmd) => ipcRenderer.invoke('deck-command', cmd),
  deckResize: (size) => ipcRenderer.invoke('deck-resize', size),
  deckRefresh: () => ipcRenderer.invoke('deck-refresh'),
  onDeckFrame: (cb) => ipcRenderer.on('deck-frame', (_e, dataURL) => cb(dataURL)),
  pptNext: () => ipcRenderer.invoke('ppt-next'),
  pptPrev: () => ipcRenderer.invoke('ppt-prev'),
  pptGoto: (n) => ipcRenderer.invoke('ppt-goto', n),
  pptCheck: () => ipcRenderer.invoke('ppt-check')
});
