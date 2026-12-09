const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

async function startMain() {
  const ipcMain = new EventEmitter();
  ipcMain.handle = () => {};
  const app = new EventEmitter();
  Object.assign(app, {
    isPackaged: true, whenReady: () => Promise.resolve(), getPath: () => '/unused',
    quit() { this.quitCalls = (this.quitCalls || 0) + 1; },
  });
  let window;
  let receiverStops = 0;
  class TestWindow extends EventEmitter {
    constructor() {
      super(); window = this; this.destroyed = false;
      this.webContents = new EventEmitter();
      this.sent = [];
      this.webContents.send = (...args) => this.sent.push(args);
    }
    loadFile() {}
    loadURL() {}
    show() {}
    isDestroyed() { return this.destroyed; }
    close() {
      const event = { prevented: false, preventDefault() { this.prevented = true; } };
      this.emit('close', event);
      if (!event.prevented) { this.destroyed = true; this.emit('closed'); }
      return event;
    }
  }
  const source = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
  vm.runInNewContext(source, {
    require(name) {
      if (name === 'electron') return {
        app, ipcMain, BrowserWindow: TestWindow, powerSaveBlocker: { isStarted: () => false },
      };
      if (name === './airplay-receiver.cjs') return {
        AirplayReceiver: class { async stop() { receiverStops++; } },
      };
      if (name === './android-discovery.cjs') return require('../electron/android-discovery.cjs');
      if (name === 'fs') return { existsSync: () => false };
      return require(name);
    },
    __dirname: path.join(__dirname, '../electron'), process: { env: {}, platform: 'win32', resourcesPath: '/unused' },
    Buffer, setTimeout, clearTimeout,
  });
  await Promise.resolve();
  return { app, ipcMain, window, get receiverStops() { return receiverStops; } };
}

test('OS close waits for the recorder; only the active renderer can confirm', async () => {
  const state = await startMain();
  const sender = state.window.webContents;
  state.ipcMain.emit('window:close-handler-ready', { sender }, true);
  assert.equal(state.window.close().prevented, true);
  assert.equal(state.window.destroyed, false);
  assert.deepEqual(state.window.sent, [['window:close-requested']]);
  assert.equal(state.receiverStops, 0);
  state.ipcMain.emit('window:close', { sender: {} });
  assert.equal(state.window.destroyed, false);
  state.ipcMain.emit('window:close', { sender });
  assert.equal(state.window.destroyed, true);
  assert.equal(state.receiverStops, 1);
});

test('canceling a save keeps the window available for a later close request', async () => {
  const { ipcMain, window } = await startMain();
  ipcMain.emit('window:close-handler-ready', { sender: window.webContents }, true);
  window.close();
  // The renderer cancels by leaving the close request unconfirmed.
  assert.equal(window.destroyed, false);
  window.close();
  assert.equal(window.sent.length, 2);
  assert.equal(window.destroyed, false);
});

test('a crashed or unloaded renderer cannot trap the user in the window', async () => {
  const { ipcMain, window } = await startMain();
  ipcMain.emit('window:close-handler-ready', { sender: window.webContents }, true);
  window.webContents.emit('render-process-gone');
  assert.equal(window.close().prevented, false);
  assert.equal(window.destroyed, true);
});

test('application quit asks the renderer to save before stopping its media receiver', async () => {
  const state = await startMain();
  state.ipcMain.emit('window:close-handler-ready', { sender: state.window.webContents }, true);
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  state.app.emit('before-quit', event);
  assert.equal(event.prevented, true);
  assert.deepEqual(state.window.sent, [['window:close-requested']]);
  assert.equal(state.receiverStops, 0);
});
