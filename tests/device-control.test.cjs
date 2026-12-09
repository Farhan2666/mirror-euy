const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadHandlers() {
  const handlers = new Map();
  const commands = [];
  const source = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
  vm.runInNewContext(source, {
    require(name) {
      if (name === 'electron') return {
        app: { isPackaged: false, whenReady: () => ({ then() {} }), on() {} },
        ipcMain: { on() {}, handle: (name, fn) => handlers.set(name, fn) },
      };
      if (name === './airplay-receiver.cjs') return { AirplayReceiver: class {} };
      if (name === './android-discovery.cjs') return require('../electron/android-discovery.cjs');
      if (name === 'fs') return { existsSync: () => false };
      if (name === 'child_process') return {
        exec() { throw new Error('Controls must not use the shell'); },
        execFile(binary, args, _options, callback) {
          commands.push({ binary, args: Array.from(args) });
          const serial = args[1];
          if (args.at(-1) === 'get-state') callback(null, serial === 'unauthorized' ? 'unauthorized' : 'device\n');
          else if (args.includes('wm')) callback(null, serial === 'phoneB' ? 'Physical size: 720x1600' : 'Physical size: 1080x2400');
          else callback(null, '');
        },
      };
      return require(name);
    },
    __dirname: path.join(__dirname, '../electron'), process: { env: {}, platform: 'win32' },
    Buffer, setTimeout, clearTimeout,
  });
  return { handlers, commands };
}

test('ADB cannot be enabled or controlled without an explicit Android serial', async () => {
  const { handlers, commands } = loadHandlers();
  assert.equal((await handlers.get('control:status')({}, undefined)).ready, false);
  assert.equal((await handlers.get('control:input')({}, { type: 'key', keyCode: 3 })).success, false);
  assert.equal(commands.length, 0);
});

test('ADB status and input target the chosen phone; screen coordinates are cached per phone', async () => {
  const { handlers, commands } = loadHandlers();
  const status = handlers.get('control:status');
  assert.equal((await status({}, 'phoneA')).ready, true);
  assert.equal((await status({}, 'phoneB')).ready, true);
  assert.deepEqual(commands[0].args, ['-s', 'phoneA', 'get-state']);
  assert.deepEqual(commands[2].args, ['-s', 'phoneB', 'get-state']);
  const input = handlers.get('control:input');
  await input({}, { serial: 'phoneA', type: 'tap', nx: 0.5, ny: 0.5, isLandscape: false });
  await input({}, { serial: 'phoneB', type: 'tap', nx: 0.5, ny: 0.5, isLandscape: false });
  assert.deepEqual(commands.at(-2).args, ['-s', 'phoneA', 'shell', 'input', 'tap', '540', '1200']);
  assert.deepEqual(commands.at(-1).args, ['-s', 'phoneB', 'shell', 'input', 'tap', '360', '800']);
  assert.equal((await status({}, 'unauthorized')).ready, false);
});
