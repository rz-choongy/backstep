import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('backstep', {
  submit: (text: string) => ipcRenderer.send('submit', text),
  undo: (runId?: number, stepId?: number) => ipcRenderer.send('undo', runId, stepId),
  stop: () => ipcRenderer.send('stop'),
  hide: () => ipcRenderer.send('hide'),
  setSettings: (v: Record<string, string>) => ipcRenderer.send('set-settings', v),
  decide: (d: 'allow' | 'deny' | 'allow-rest') => ipcRenderer.send('decide', d),
  demoTyped: () => ipcRenderer.send('demo-typed'),
  ready: () => ipcRenderer.send('ready'),
  on: (channel: 'state' | 'say' | 'status' | 'focus-input' | 'approve' | 'rewind' | 'fx' | 'demo-type', fn: (payload: unknown) => void) => {
    ipcRenderer.on(channel, (_e, payload) => fn(payload));
  },
});
