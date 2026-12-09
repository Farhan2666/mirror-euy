const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // Window controls
  minimize: () => ipcRenderer.send('window:minimize'),
  maximize: () => ipcRenderer.send('window:maximize'),
  close: () => ipcRenderer.send('window:close'),
  onCloseRequested: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('window:close-requested', listener);
    ipcRenderer.send('window:close-handler-ready', true);
    return () => {
      ipcRenderer.removeListener('window:close-requested', listener);
      if (ipcRenderer.listenerCount('window:close-requested') === 0) {
        ipcRenderer.send('window:close-handler-ready', false);
      }
    };
  },
  toggleAlwaysOnTop: (enable) => ipcRenderer.invoke('window:toggle-always-on-top', enable),
  setFullScreen: (enable) => ipcRenderer.invoke('window:set-fullscreen', enable),
  setStreamMode: (payload) => ipcRenderer.invoke('window:set-stream-mode', payload),
  preventSleep: (enable) => ipcRenderer.invoke('system:prevent-sleep', enable),

  // Device & Mirroring
  detectUsbDevices: () => ipcRenderer.invoke('device:detect-usb'),
  detectWifiDevices: () => ipcRenderer.invoke('device:detect-wifi'),
  adbForward: (serial) => ipcRenderer.invoke('device:adb-forward', serial),
  checkControlAdb: (serial) => ipcRenderer.invoke('control:status', serial),
  sendPhoneInput: (payload) => ipcRenderer.invoke('control:input', payload),
  saveRecording: (payload) => ipcRenderer.invoke('recording:save', payload),
  getAirplayStatus: () => ipcRenderer.invoke('airplay:status'),
  startAirplay: () => ipcRenderer.invoke('airplay:start'),
  stopAirplay: () => ipcRenderer.invoke('airplay:stop'),
  onAirplayStatus: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('airplay:status-changed', listener);
    return () => ipcRenderer.removeListener('airplay:status-changed', listener);
  },
});
