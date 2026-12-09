const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

function load(relativePath) {
  const module = { exports: {} };
  const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  new Function('require', 'module', 'exports', source)(require, module, module.exports);
  return module.exports;
}

const { AndroidConnection, parseAndroidStatus } = load('src/utils/androidConnection.ts');
const { scanAndroidDevices } = load('src/utils/androidScan.ts');
const status = (fields = {}) => ({
  type: 'status', app: 'mirror-euy', protocolVersion: 2, platform: 'android',
  status: 'streaming', serverStatus: 'ready', videoStatus: 'active', audioStatus: 'active',
  preset: 'game', fps: 60, targetFps: 60, bitrateBps: 5_000_000, clients: 1,
  droppedVideoFrames: 0, droppedAudioPackets: 0, ...fields,
});
const info = { type: 'info', app: 'mirror-euy', protocolVersion: 2, platform: 'android' };
const tick = () => new Promise(resolve => setImmediate(resolve));

class Clock {
  time = 0;
  nextId = 0;
  tasks = new Map();
  now = () => this.time;
  setTimeout = (callback, delay) => { const id = ++this.nextId; this.tasks.set(id, { callback, at: this.time + delay }); return id; };
  clearTimeout = id => this.tasks.delete(id);
  advance(amount) {
    const end = this.time + amount;
    for (let count = 0; count < 1000; count++) {
      const next = [...this.tasks].filter(([, task]) => task.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) { this.time = end; return; }
      this.tasks.delete(next[0]); this.time = next[1].at; next[1].callback();
    }
    throw new Error('Unbounded timer loop');
  }
}

class Socket {
  readyState = 0;
  sent = [];
  closeCount = 0;
  open() { this.readyState = 1; this.onopen?.({}); }
  receive(value) { this.onmessage?.({ data: typeof value === 'object' && !(value instanceof ArrayBuffer) ? JSON.stringify(value) : value }); }
  drop(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
  send(value) { assert.equal(this.readyState, 1); this.sent.push(JSON.parse(value)); }
  close() { this.readyState = 3; this.closeCount++; }
}

function harness(options = {}) {
  const clock = new Clock(), sockets = [], states = [], data = [], statuses = [];
  let opens = 0;
  const connection = new AndroidConnection({
    url: 'ws://192.168.1.12:8888', clock,
    createSocket: () => { const socket = new Socket(); sockets.push(socket); return socket; },
    onState: (state, message) => states.push({ state, message }),
    onData: value => data.push(value), onSenderStatus: value => statuses.push(value),
    onOpen: () => opens++, ...options,
  });
  connection.start();
  return { connection, clock, sockets, states, statuses, data, get state() { return states.at(-1); }, get opens() { return opens; } };
}

test('sender status validates identity, enums and metrics without claiming audio is audible', () => {
  const parsed = parseAndroidStatus(status({ audioStatus: 'permission_denied', audioMessage: '  Izin\u0000 audio belum diberikan  ' }));
  assert.equal(parsed.audioStatus, 'permission_denied');
  assert.equal(parsed.audioMessage, 'Izin audio belum diberikan');
  for (const changed of [{ app: 'other' }, { platform: 'ios' }, { protocolVersion: 1 }, { audioStatus: 'audible' }, { bitrateBps: -1 }, { fps: Infinity }, { droppedVideoFrames: 1.5 }]) {
    assert.equal(parseAndroidStatus(status(changed)), null);
  }
  assert.equal(parseAndroidStatus(null), null);
});

test('a socket and streaming heartbeat do not satisfy the first decoded picture deadline', () => {
  const h = harness();
  assert.equal(h.connection.pictureReceived(), false);
  h.sockets[0].open(); h.sockets[0].receive(status());
  assert.equal(h.state.state, 'waiting');
  for (let i = 0; i < 12; i++) { h.sockets[0].receive(status()); h.clock.advance(1000); }
  assert.equal(h.state.state, 'error');
  assert.match(h.state.message, /gambar belum diterima/);
  assert.equal(h.clock.tasks.size, 0);
  assert.equal(h.connection.pictureReceived(), false);
  assert.equal(h.sockets[0].sent.filter(value => value.type === 'resync').length, 3);
});

test('healthy v2 startup does not reset the IDR already requested by the sender', () => {
  const h = harness(); h.sockets[0].open(); h.sockets[0].receive(info);
  h.clock.advance(2999);
  assert.equal(h.sockets[0].sent.length, 0);
  h.connection.pictureReceived();
  for (let i = 0; i < 10; i++) { h.sockets[0].receive(status()); h.clock.advance(1000); }
  assert.equal(h.sockets[0].sent.length, 0);
  h.connection.stop();
});

test('missing first picture requests recovery after three seconds, not during metadata handshake', () => {
  const h = harness(); h.sockets[0].open(); h.sockets[0].receive(info);
  h.clock.advance(2999); assert.equal(h.sockets[0].sent.length, 0);
  h.clock.advance(1); assert.deepEqual(h.sockets[0].sent, [{ type: 'resync' }]);
  h.connection.pictureReceived(); h.sockets[0].receive(status()); h.clock.advance(5000);
  assert.equal(h.sockets[0].sent.length, 1);
  h.connection.stop();
});

test('first real picture clears its deadline and legacy static screens stay connected', () => {
  const h = harness(); h.sockets[0].open();
  h.sockets[0].receive({ type: 'info', codec: 'h264', device: 'Old Android' });
  assert.equal(h.connection.pictureReceived(), true);
  h.clock.advance(60_000);
  assert.equal(h.sockets.length, 1);
  assert.notEqual(h.state.state, 'error');
  assert.equal(h.sockets[0].sent.length, 0);
  h.connection.stop(); assert.equal(h.clock.tasks.size, 0);
});

test('v2 heartbeat timeout recovers a stalled transport after a previously decoded picture', () => {
  const h = harness(); h.sockets[0].open(); h.sockets[0].receive(info); h.connection.pictureReceived();
  h.clock.advance(11_999); assert.equal(h.sockets.length, 1);
  h.clock.advance(1); assert.equal(h.state.state, 'reconnecting');
  assert.equal(h.sockets[0].closeCount, 1);
  assert.equal(h.connection.pictureReceived(), false);
  h.clock.advance(1000); assert.equal(h.sockets.length, 2);
  h.sockets[1].open(); assert.equal(h.opens, 2);
  h.connection.stop();
});

test('status heartbeats keep a static v2 screen alive while audio permission denial is nonfatal', () => {
  const h = harness(); h.sockets[0].open(); h.connection.pictureReceived();
  for (let i = 0; i < 30; i++) { h.sockets[0].receive(status({ audioStatus: 'permission_denied' })); h.clock.advance(1000); }
  assert.equal(h.sockets.length, 1);
  assert.notEqual(h.state.state, 'error');
  assert.equal(h.statuses.at(-1).audioStatus, 'permission_denied');
  h.connection.stop();
});

test('connection flapping is limited to three delayed retries and old callbacks are detached', () => {
  const h = harness();
  for (const [index, delay] of [1000, 2000, 4000].entries()) {
    const socket = h.sockets[index]; socket.open(); socket.drop();
    assert.equal(socket.onmessage, null);
    assert.equal(h.state.state, 'reconnecting');
    h.clock.advance(delay - 1); assert.equal(h.sockets.length, index + 1);
    h.clock.advance(1); assert.equal(h.sockets.length, index + 2);
  }
  h.sockets[3].open(); h.sockets[3].drop();
  assert.equal(h.state.state, 'error');
  h.clock.advance(60_000); assert.equal(h.sockets.length, 4);
  assert.equal(h.clock.tasks.size, 0);
});

test('a stable decoded stream replenishes the retry budget after ten seconds', () => {
  const h = harness(); h.sockets[0].drop(); h.clock.advance(1000);
  h.sockets[1].open(); h.connection.pictureReceived(); h.clock.advance(10_000);
  h.sockets[1].drop();
  assert.match(h.state.message, /\(1\/3\)/);
  h.clock.advance(1000); assert.equal(h.sockets.length, 3);
  h.connection.stop();
});

test('one initial v2 picture followed by silence cannot replenish the retry budget forever', () => {
  const h = harness();
  for (const [index, delay] of [1000, 2000, 4000].entries()) {
    h.sockets[index].open(); h.sockets[index].receive(info); h.connection.pictureReceived();
    h.clock.advance(12_000);
    assert.match(h.state.message, new RegExp(`\\(${index + 1}/3\\)`));
    h.clock.advance(delay);
  }
  h.sockets[3].open(); h.sockets[3].receive(info); h.connection.pictureReceived(); h.clock.advance(12_000);
  assert.equal(h.state.state, 'error');
  assert.equal(h.clock.tasks.size, 0);
});

test('intentional sender stop and fatal video failure do not retry; audio failure keeps video available', () => {
  for (const state of [status({ status: 'stopped' }), status({ videoStatus: 'error', error: 'Encoder gagal' }), status({ serverStatus: 'error' })]) {
    const h = harness(); h.sockets[0].open(); h.sockets[0].receive(state);
    assert.equal(h.state.state, 'error');
    h.clock.advance(60_000); assert.equal(h.sockets.length, 1);
    assert.equal(h.clock.tasks.size, 0);
  }
  const h = harness(); h.sockets[0].open(); h.sockets[0].receive(status({ audioStatus: 'error' }));
  assert.equal(h.state.state, 'waiting'); h.connection.stop();
});

test('a normal socket close gives a restart instruction without an automatic retry', () => {
  const h = harness(); h.sockets[0].open(); h.sockets[0].drop(1000);
  assert.equal(h.state.state, 'error'); assert.match(h.state.message, /Mulai Mirroring/);
  h.clock.advance(30_000); assert.equal(h.sockets.length, 1);
});

test('a fatal sender close stays terminal even when the final JSON status is lost', () => {
  const h = harness(); h.sockets[0].open(); h.sockets[0].drop(1011);
  assert.equal(h.state.state, 'error'); assert.match(h.state.message, /gangguan/);
  h.clock.advance(30_000); assert.equal(h.sockets.length, 1);
});

test('connection attempts have a deadline even before WebSocket open', () => {
  const h = harness(); h.clock.advance(10_000);
  assert.equal(h.state.state, 'reconnecting');
  assert.equal(h.sockets[0].closeCount, 1);
  h.clock.advance(1000); assert.equal(h.sockets.length, 2);
  h.connection.stop();
});

test('stop cancels a scheduled retry and a pending USB preparation cannot reopen it', async () => {
  const h = harness(); h.sockets[0].drop(); h.connection.stop(); h.clock.advance(30_000);
  assert.equal(h.sockets.length, 1); assert.equal(h.clock.tasks.size, 0);
  let resolve;
  const pending = harness({ prepare: () => new Promise(done => { resolve = done; }) });
  assert.equal(pending.sockets.length, 0);
  pending.connection.stop(); resolve(); await tick();
  assert.equal(pending.sockets.length, 0); assert.equal(pending.clock.tasks.size, 0);
});

test('USB forwarding is refreshed on each retry; late preparation from a timed-out attempt is ignored', async () => {
  const resolvers = [];
  const h = harness({ prepare: () => new Promise(resolve => resolvers.push(resolve)) });
  h.clock.advance(11_000); assert.equal(resolvers.length, 2);
  resolvers[0](); await tick(); assert.equal(h.sockets.length, 0);
  resolvers[1](); await tick(); assert.equal(h.sockets.length, 1);
  h.sockets[0].drop(); h.clock.advance(2000); assert.equal(resolvers.length, 3);
  h.connection.stop(); resolvers[2](); await tick(); assert.equal(h.sockets.length, 1);
});

test('resync requests are rate limited and binary media still reaches the decoder', () => {
  const h = harness(); h.sockets[0].open(); h.sockets[0].receive(info);
  for (let i = 0; i < 100; i++) h.connection.requestResync();
  assert.equal(h.sockets[0].sent.length, 1);
  h.clock.advance(1000); h.connection.requestResync(); assert.equal(h.sockets[0].sent.length, 2);
  const video = new Uint8Array([3, 0, 0, 0, 1, 0x65]).buffer;
  h.sockets[0].receive(video); assert.equal(h.data.at(-1), video);
  h.connection.stop();
});

test('USB and WiFi scans settle independently, including synchronous bridge errors', async () => {
  const wifi = { localIps: ['192.168.1.4'], devices: [{ name: 'Android WiFi' }] };
  const first = await scanAndroidDevices({ detectUsbDevices: () => { throw new Error('ADB unavailable'); }, detectWifiDevices: async () => wifi });
  assert.equal(first.usb.status, 'rejected'); assert.deepEqual(first.wifi.value, wifi);
  const usb = { hasAdb: true, devices: [{ name: 'Android USB' }] };
  const second = await scanAndroidDevices({ detectUsbDevices: async () => usb, detectWifiDevices: async () => { throw new Error('Network error'); } });
  assert.deepEqual(second.usb.value, usb); assert.equal(second.wifi.status, 'rejected');
  const browser = await scanAndroidDevices();
  assert.equal(browser.usb.value.hasAdb, false); assert.deepEqual(browser.wifi.value.devices, []);
});
