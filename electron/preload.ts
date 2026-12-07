import { contextBridge, ipcRenderer } from 'electron';

export interface ElectronVbtApi {
  loadConfig: () => Promise<unknown>;
  saveConfig: (config: unknown) => Promise<void>;
  setAlwaysOnTop: (value: boolean) => Promise<boolean>;
  setBarPosition: (position: 'top' | 'bottom') => Promise<'top' | 'bottom'>;
  setBarThickness: (thickness: number) => Promise<number>;
  getDisplays: () => Promise<unknown>;
  setBarDisplay: (displayId: number | null) => Promise<number | null>;
  onDisplaysChanged: (callback: (displays: unknown) => void) => () => void;
  startTimerDrag: () => void;
  moveTimerDrag: () => void;
  endTimerDrag: () => void;
  resetTimerPosition: () => Promise<void>;
  notify: (payload: { title: string; body: string }) => Promise<void>;
  flashFrame: (flag: boolean) => Promise<void>;
  minimizeToTray: () => Promise<void>;
  closeApp: () => Promise<void>;
  showContextMenu: () => Promise<void>;
  onTrayCommand: (callback: (command: string) => void) => () => void;
  broadcastState: (payload: unknown) => void;
  getLatestState: () => Promise<unknown>;
  onStateSync: (callback: (payload: unknown) => void) => () => void;
  sendOverlayAction: (action: string) => Promise<void>;
  openControlWindow: () => Promise<void>;
  hideControlWindow: () => Promise<void>;
  onControlVisibilityChanged: (callback: (visible: boolean) => void) => () => void;
}

const api: ElectronVbtApi = {
  loadConfig: () => ipcRenderer.invoke('vbt:load-config'),
  saveConfig: (config) => ipcRenderer.invoke('vbt:save-config', config),
  setAlwaysOnTop: (value) => ipcRenderer.invoke('vbt:set-always-on-top', value),
  setBarPosition: (position) => ipcRenderer.invoke('vbt:set-bar-position', position),
  setBarThickness: (thickness) => ipcRenderer.invoke('vbt:set-bar-thickness', thickness),
  getDisplays: () => ipcRenderer.invoke('vbt:get-displays'),
  setBarDisplay: (displayId) => ipcRenderer.invoke('vbt:set-bar-display', displayId),
  onDisplaysChanged: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, displays: unknown) => {
      callback(displays);
    };
    ipcRenderer.on('vbt:displays-changed', handler);
    return () => ipcRenderer.removeListener('vbt:displays-changed', handler);
  },
  startTimerDrag: () => ipcRenderer.send('vbt:timer-drag-start'),
  moveTimerDrag: () => ipcRenderer.send('vbt:timer-drag-move'),
  endTimerDrag: () => ipcRenderer.send('vbt:timer-drag-end'),
  resetTimerPosition: () => ipcRenderer.invoke('vbt:reset-timer-position'),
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
  broadcastState: (payload) => ipcRenderer.send('vbt:broadcast-state', payload),
  getLatestState: () => ipcRenderer.invoke('vbt:get-latest-state'),
  onStateSync: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => {
      callback(payload);
    };
    ipcRenderer.on('vbt:state-sync', handler);
    return () => ipcRenderer.removeListener('vbt:state-sync', handler);
  },
  sendOverlayAction: (action) => ipcRenderer.invoke('vbt:overlay-action', action),
  openControlWindow: () => ipcRenderer.invoke('vbt:open-control-window'),
  hideControlWindow: () => ipcRenderer.invoke('vbt:hide-control-window'),
  onControlVisibilityChanged: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, visible: boolean) => {
      callback(Boolean(visible));
    };
    ipcRenderer.on('vbt:control-visibility', handler);
    return () => ipcRenderer.removeListener('vbt:control-visibility', handler);
  },
};

contextBridge.exposeInMainWorld('vbtDesktop', api);
