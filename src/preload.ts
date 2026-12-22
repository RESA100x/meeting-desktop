import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('electronAPI', {
  getData: () => ipcRenderer.invoke('get-data'),
  saveData: (revision: number, data: any) => ipcRenderer.invoke('save-data', { revision, data }),
  saveFile: (filename: string, html: string) => ipcRenderer.invoke('save-file', { filename, html }),
  backupJson: (payload: any) => ipcRenderer.invoke('backup-json', { payload }),
  getVersion: () => ipcRenderer.invoke('get-version'),
  updateCheck: () => ipcRenderer.invoke('update-check'),
  updateDownload: () => ipcRenderer.invoke('update-download'),
  updateInstall: () => ipcRenderer.invoke('update-install'),
  onUpdateProgress: (func: (progress: { percent: number; transferred: number; total: number }) => void) => {
    const handler = (_event: any, progress: any) => func(progress);
    ipcRenderer.on('update-progress', handler);
    return () => ipcRenderer.removeListener('update-progress', handler);
  },
  onUpdateAvailable: (func: (info: { version: string }) => void) => {
    const handler = (_event: any, info: any) => func(info);
    ipcRenderer.on('update-available', handler);
    return () => ipcRenderer.removeListener('update-available', handler);
  },
});
