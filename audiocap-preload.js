const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('audioApi', {
  send: ab => ipcRenderer.send('audio-loop', ab),
  log: m => ipcRenderer.send('audiocap-log', m)
});
