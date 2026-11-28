'use strict';
// Pont entre la fenêtre (sans Node) et le processus principal, qui détient le jeton poste.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lps', {
  config: () => ipcRenderer.invoke('config'),
  connecter: (mode) => ipcRenderer.invoke('connecter', mode),
  etat: () => ipcRenderer.invoke('etat'),
  activite: () => ipcRenderer.invoke('activite'),
  insi: (patient) => ipcRenderer.invoke('insi', patient),
  dmp: (p) => ipcRenderer.invoke('dmp', p),
  deverrouiller: () => ipcRenderer.invoke('deverrouiller'),
  quitter: () => ipcRenderer.invoke('quitter'),
  surJournal: (fn) => ipcRenderer.on('journal', (_e, msg) => fn(msg)),
});
