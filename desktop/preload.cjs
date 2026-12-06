const { contextBridge, ipcRenderer } = require('electron');

if (location.href === 'http://127.0.0.1:3000/orb') {
  contextBridge.exposeInMainWorld('projectXOrb', {
    setVisible: (visible) => ipcRenderer.send('orb:visibility', visible),
    getSize: () => ipcRenderer.invoke('orb:size'),
    resize: (size) => ipcRenderer.send('orb:resize', size),
  });
}

if (location.href === 'http://127.0.0.1:3000/approval') {
  contextBridge.exposeInMainWorld('projectXApproval', {
    getQueue: () => ipcRenderer.invoke('approval:queue'),
    onChange: (callback) => {
      const listener = (_event, items) => callback(items);
      ipcRenderer.on('approval:queue', listener);
      return () => ipcRenderer.removeListener('approval:queue', listener);
    },
    resolve: (key, approved, reason) => ipcRenderer.invoke('approval:resolve', key, approved, reason),
  });
}
