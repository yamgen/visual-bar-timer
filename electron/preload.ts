import { contextBridge, ipcRenderer } from 'electron';

export interface ElectronVbtApi {
  loadConfig: () => Promise<unknown>;
  saveConfig: (config: unknown) => Promise<void>;
  setAlwaysOnTop: (value: boolean) => Promise<boolean>;
  notify: (payload: { title: string; body: string }) => Promise<void>;
  flashFrame: (flag: boolean) => Promise<void>;
  minimizeToTray: () => Promise<void>;
  closeApp: () => Promise<void>;
  showContextMenu: () => Promise<void>;
  onTrayCommand: (callback: (command: string) => void) => () => void;
}

const api: ElectronVbtApi = {
  loadConfig: () => ipcRenderer.invoke('vbt:load-config'),
  saveConfig: (config) => ipcRenderer.invoke('vbt:save-config', config),
  setAlwaysOnTop: (value) => ipcRenderer.invoke('vbt:set-always-on-top', value),
  notify: (payload) => ipcRenderer.invoke('vbt:notify', payload),
  flashFrame: (flag) => ipcRenderer.invoke('vbt:flash-frame', flag),
  minimizeToTray: () => ipcRenderer.invoke('vbt:minimize-to-tray'),
  closeApp: () => ipcRenderer.invoke('vbt:close-app'),
  showContextMenu: () => ipcRenderer.invoke('vbt:show-context-menu'),
  onTrayCommand: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, command: string) => {
      callback(command);
    };
    ipcRenderer.on('vbt:tray-command', handler);
    return () => ipcRenderer.removeListener('vbt:tray-command', handler);
  },
};

contextBridge.exposeInMainWorld('vbtDesktop', api);
