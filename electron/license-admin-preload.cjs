const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('licenseAdmin', {
  getStatus: () => ipcRenderer.invoke('license-admin:get-status'),
  issue: (request) => ipcRenderer.invoke('license-admin:issue', request),
})
