const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const dgram = require('node:dgram');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');
const { AirplayReceiver, buildUxplayArgs, runtimeEnvironment, resolveRuntime } = require('../electron/airplay-receiver.cjs');

class FakeNativeProcess extends EventEmitter {
  constructor() {
    super(); this.stdout = new PassThrough(); this.stderr = new PassThrough();
    this.exitCode = null; this.signalCode = null; this.kills = [];
  }
  kill(signal) {
    this.kills.push(signal); this.exitCode = 0;
    queueMicrotask(() => this.emit('exit', 0, signal));
    return true;
  }
}

function setup(t, overrides = {}) {
  const stateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-airplay-test-'));
  const native = new FakeNativeProcess();
  let launch;
  const states = [];
  const receiver = new AirplayReceiver({
    runtime: { bundleDir: stateDirectory, binary: path.join(stateDirectory, 'uxplay.exe'),
      pluginPath: path.join(stateDirectory, 'plugins'), pluginScanner: path.join(stateDirectory, 'scanner.exe') },
    stateDirectory, receiverName: 'Mirror Euy (test)', readySettleMs: 0,
    checkPortFree: async () => {}, probeTcp: async () => true,
    spawn: (binary, args, options) => { launch = { binary, args, options }; return native; },
    onState: state => states.push(state), ...overrides,
  });
  t.after(async () => { await receiver.stop(); fs.rmSync(stateDirectory, { recursive: true, force: true }); });
  return { receiver, native, states, get launch() { return launch; } };
}

function rtp(payload, { pt = 96, sequence = 1, timestamp = 9000, marker = true, ssrc = 7 } = {}) {
  const data = Buffer.alloc(12 + payload.length);
  data[0] = 0x80; data[1] = pt | (marker ? 0x80 : 0);
  data.writeUInt16BE(sequence, 2); data.writeUInt32BE(timestamp, 4); data.writeUInt32BE(ssrc, 8);
  Buffer.from(payload).copy(data, 12);
  return data;
}

function videoPort(launch) { return Number(launch.args[launch.args.indexOf('-vrtp') + 1].match(/port=(\d+)/)[1]); }
function audioPort(launch) { return Number(launch.args[launch.args.indexOf('-artp') + 1].match(/port=(\d+)/)[1]); }

async function sendPackets(port, packets) {
  const socket = dgram.createSocket('udp4');
  try { for (const packet of packets) await new Promise((resolve, reject) => socket.send(packet, port, '127.0.0.1', e => e ? reject(e) : resolve())); }
  finally { socket.close(); }
}

async function connectViewer(t, url) {
  const ws = new WebSocket(url);
  const messages = [];
  ws.on('message', (data, binary) => messages.push(binary ? Buffer.from(data) : JSON.parse(data.toString())));
  await once(ws, 'open');
  t.after(() => ws.terminate());
  return { ws, messages };
}

async function until(predicate, timeout = 1500) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition did not become true');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

const keyPackets = () => [
  rtp([0x67, 0x42, 0xe0, 0x1e, 0x89], { sequence: 1, marker: false }),
  rtp([0x68, 0xce, 0x06], { sequence: 2, marker: false }),
  rtp([0x65, 0x88, 0x84], { sequence: 3 }),
];

test('starts one native receiver, uses loopback media ports and per-session pairing, stops cleanly', async t => {
  const h = setup(t);
  const [first, duplicate] = await Promise.all([h.receiver.start(), h.receiver.start()]);
  assert.equal(first.status, 'ready'); assert.equal(duplicate.wsUrl, first.wsUrl);
  assert.match(first.pairingCode, /^\d{6}$/);
  assert.match(first.wsUrl, /^ws:\/\/127\.0\.0\.1:\d+\/viewer\/[a-f0-9]{48}$/);
  assert.equal(h.launch.options.shell, false);
  assert.equal(h.launch.args[h.launch.args.indexOf('-pw') + 1], first.pairingCode);
  assert.ok(!h.launch.args.includes('-vs')); // -vs 0 would accidentally advertise a 1 FPS receiver.
  const viewer = await connectViewer(t, first.wsUrl);
  await until(() => viewer.messages.length > 0);
  assert.equal(viewer.messages[0].audioSampleRate, 44100);
  const closed = once(viewer.ws, 'close');
  const stopped = await h.receiver.stop();
  await closed;
  assert.equal(stopped.status, 'stopped'); assert.equal(stopped.pairingCode, null);
  assert.equal(h.native.kills.length, 1);
});

test('relays a real local UDP H264 access unit and L16 audio to WebSocket, including late viewer replay', async t => {
  const h = setup(t);
  const state = await h.receiver.start();
  const viewer = await connectViewer(t, state.wsUrl);
  await sendPackets(videoPort(h.launch), keyPackets());
  await until(() => viewer.messages.some(m => Buffer.isBuffer(m) && m[0] === 3));
  const frame = viewer.messages.find(m => Buffer.isBuffer(m) && m[0] === 3);
  assert.deepEqual([...frame], [3, 0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1e, 0x89,
    0, 0, 0, 1, 0x68, 0xce, 0x06, 0, 0, 0, 1, 0x65, 0x88, 0x84]);
  assert.equal(h.receiver.getState().status, 'streaming');
  const audio = rtp([0x12, 0x34, 0xfe, 0xdc], { pt: 97 });
  await sendPackets(audioPort(h.launch), [audio, audio]);
  await until(() => viewer.messages.some(m => Buffer.isBuffer(m) && m[0] === 2));
  assert.deepEqual([...viewer.messages.find(m => Buffer.isBuffer(m) && m[0] === 2)], [2, 0x34, 0x12, 0xdc, 0xfe]);
  const late = await connectViewer(t, state.wsUrl);
  await until(() => late.messages.some(m => Buffer.isBuffer(m) && m[0] === 3));
  assert.deepEqual(late.messages.find(m => Buffer.isBuffer(m)), frame);
  assert.equal(viewer.messages.filter(m => Buffer.isBuffer(m) && m[0] === 2).length, 1);
});

test('rejects wrong viewer token and remote web origins', async t => {
  const h = setup(t);
  const state = await h.receiver.start();
  for (const [url, options] of [[state.wsUrl + 'bad', {}], [state.wsUrl, { origin: 'https://unrelated.example' }]]) {
    const ws = new WebSocket(url, options);
    ws.on('error', () => {});
    const code = await new Promise(resolve => ws.on('unexpected-response', (_request, response) => { response.resume(); resolve(response.statusCode); ws.terminate(); }));
    assert.equal(code, 403);
  }
});

test('native failure after startup closes viewers and reports error rather than claiming ready', async t => {
  const h = setup(t);
  const state = await h.receiver.start();
  const { ws } = await connectViewer(t, state.wsUrl);
  const closed = once(ws, 'close');
  h.native.exitCode = 1; h.native.emit('exit', 1, null);
  await closed;
  await until(() => h.receiver.getState().status === 'error');
  assert.equal(h.receiver.getState().wsUrl, null);
  assert.match(h.receiver.getState().error, /berhenti/);
});

test('stop cancels startup and frees native process without waiting for startup timeout', async t => {
  const h = setup(t, { probeTcp: async () => false, startupTimeoutMs: 10000 });
  const starting = h.receiver.start();
  await until(() => !!h.launch);
  const start = Date.now();
  await h.receiver.stop(); await starting;
  assert.ok(Date.now() - start < 1500);
  assert.equal(h.receiver.getState().status, 'stopped');
  assert.equal(h.native.kills.length, 1);
});

test('occupied native RTSP port fails before spawning receiver', async t => {
  const h = setup(t, { checkPortFree: async () => { throw new Error('EADDRINUSE'); } });
  const state = await h.receiver.start();
  assert.equal(state.status, 'error'); assert.match(state.error, /7101/); assert.equal(h.launch, undefined);
});

test('native stop invalidates cached media and reports waiting for a new iPhone session', async t => {
  const h = setup(t); const state = await h.receiver.start();
  const viewer = await connectViewer(t, state.wsUrl);
  await sendPackets(videoPort(h.launch), keyPackets());
  await until(() => h.receiver.getState().status === 'streaming');
  h.native.stdout.write('raop_rtp_mirror->running is no longer true\n');
  await until(() => viewer.messages.some(m => m.type === 'status' && m.status === 'waiting'));
  assert.equal(h.receiver.getState().status, 'ready');
  const late = await connectViewer(t, state.wsUrl);
  await until(() => late.messages.length > 0);
  assert.equal(late.messages.some(Buffer.isBuffer), false);
});

test('native arguments and environment isolate plugins and ignore user startup configuration', () => {
  const args = buildUxplayArgs({ receiverName: 'Mirror Euy', pairingCode: '123456', basePort: 7100,
    videoPort: 30001, audioPort: 30002, configPath: '/state/empty.rc', keyPath: '/state/key.pem' });
  assert.deepEqual(args.slice(0, 2), ['-rc', '/state/empty.rc']);
  assert.ok(args.includes('config-interval=1 aggregate-mode=none pt=96 ! udpsink host=127.0.0.1 port=30001 sync=false'));
  const env = runtimeEnvironment({ bundleDir: '/runtime', pluginPath: '/plugins', pluginScanner: '/scanner' }, '/state',
    { Path: '/system', GST_PLUGIN_SYSTEM_PATH: '/unrelated', GST_PLUGIN_PATH_1_0: '/unrelated', TEST_FLAG: 'keep' });
  assert.equal(env.Path, undefined); assert.equal(env.GST_PLUGIN_SYSTEM_PATH, undefined);
  assert.equal(env.GST_PLUGIN_PATH_1_0, '/plugins'); assert.equal(env.TEST_FLAG, 'keep');
});

test('missing runtime is reported unavailable instead of returning a simulated iPhone session', () => {
  assert.equal(resolveRuntime({ resourcesPath: '/definitely-missing', platform: 'win32', arch: 'x64' }), null);
});

test('start requested during stop waits until the old native process releases its port', async t => {
  const processes = [];
  const h = setup(t, {
    checkPortFree: async () => {
      if (processes.some(child => child.exitCode === null)) throw new Error('EADDRINUSE');
    },
    spawn: () => {
      const child = new FakeNativeProcess();
      child.kill = signal => {
        child.kills.push(signal);
        setTimeout(() => { child.exitCode = 0; child.emit('exit', 0, signal); }, 30);
        return true;
      };
      processes.push(child);
      return child;
    },
  });
  const original = await h.receiver.start();
  const stopping = h.receiver.stop();
  const starting = h.receiver.start();
  const duplicateStart = h.receiver.start();
  await stopping;
  const [restarted, duplicate] = await Promise.all([starting, duplicateStart]);
  assert.equal(restarted.status, 'ready');
  assert.equal(h.receiver.getState().status, 'ready');
  assert.equal(duplicate.wsUrl, restarted.wsUrl);
  assert.notEqual(restarted.wsUrl, original.wsUrl);
  assert.equal(processes.length, 2);
  assert.equal(processes[0].kills.length, 1);
});

test('native exit during startup never publishes ready and closes the temporary relay', async t => {
  const h = setup(t, { readySettleMs: 500 });
  const starting = h.receiver.start();
  await until(() => !!h.launch);
  h.native.exitCode = 4;
  h.native.emit('exit', 4, null);
  const state = await starting;
  assert.equal(state.status, 'error');
  assert.match(state.error, /berhenti/);
  assert.equal(state.wsUrl, null);
  assert.equal(h.states.some(item => item.status === 'ready'), false);
  assert.equal(h.receiver.run, null);
});

test('viewer resync replays its complete cached GOP without requiring a future IDR', async t => {
  const h = setup(t);
  const state = await h.receiver.start();
  const viewer = await connectViewer(t, state.wsUrl);
  await sendPackets(videoPort(h.launch), [...keyPackets(),
    rtp([0x41, 0x9a], { sequence: 4, timestamp: 12000 })]);
  const videoMessages = () => viewer.messages.filter(item => Buffer.isBuffer(item) && item[0] === 3);
  await until(() => videoMessages().length === 2);
  const cached = videoMessages().map(packet => Buffer.from(packet));
  const beforeResync = viewer.messages.length;
  viewer.ws.send(JSON.stringify({ type: 'resync' }));
  await until(() => videoMessages().length === 4);
  assert.deepEqual(videoMessages().slice(2), cached);
  const replay = viewer.messages.slice(beforeResync);
  assert.equal(replay[0].type, 'reset');
  assert.equal(replay[1].type, 'info');
  await sendPackets(videoPort(h.launch), [rtp([0x41, 0x9b], { sequence: 5, timestamp: 15000 })]);
  await until(() => videoMessages().length === 5);
});

test('resync requests are rate-limited and never replay incomplete or stale caches', async t => {
  const h = setup(t);
  const state = await h.receiver.start();
  const viewer = await connectViewer(t, state.wsUrl);
  await sendPackets(videoPort(h.launch), keyPackets());
  const videoMessages = () => viewer.messages.filter(item => Buffer.isBuffer(item) && item[0] === 3);
  await until(() => videoMessages().length === 1);
  viewer.ws.send(JSON.stringify({ type: 'resync' }));
  await until(() => videoMessages().length === 2);
  for (let i = 0; i < 5; i++) viewer.ws.send(JSON.stringify({ type: 'resync' }));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(videoMessages().length, 2);

  h.receiver.run.gopStarted = Date.now() - 3000;
  const late = await connectViewer(t, state.wsUrl);
  await until(() => late.messages.length > 0);
  late.ws.send(JSON.stringify({ type: 'resync' }));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(late.messages.some(Buffer.isBuffer), false);
});

test('rapid repeated resync requests coalesce into a delayed replay without a future IDR', async t => {
  const h = setup(t);
  const state = await h.receiver.start();
  const viewer = await connectViewer(t, state.wsUrl);
  await sendPackets(videoPort(h.launch), keyPackets());
  const videoMessages = () => viewer.messages.filter(item => Buffer.isBuffer(item) && item[0] === 3);
  await until(() => videoMessages().length === 1);
  viewer.ws.send(JSON.stringify({ type: 'resync' }));
  await until(() => videoMessages().length === 2);
  const firstReplayAt = Date.now();
  for (let i = 0; i < 5; i++) viewer.ws.send(JSON.stringify({ type: 'resync' }));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(videoMessages().length, 2);

  // The renderer has reset twice. It cannot decode more deltas until the
  // suppressed request receives its own complete replay after the cooldown.
  await until(() => videoMessages().length === 3);
  assert.ok(Date.now() - firstReplayAt >= 900, 'replay still respects the one-second cooldown');
  assert.deepEqual(videoMessages()[2], videoMessages()[0]);
  await sendPackets(videoPort(h.launch), [rtp([0x41, 0x9b], { sequence: 4, timestamp: 12000 })]);
  await until(() => videoMessages().length === 4);
  assert.equal(viewer.messages.filter(item => item.type === 'reset').length, 3);
});

test('a live IDR cancels a pending resync replay instead of resetting the recovered viewer again', async t => {
  const h = setup(t);
  const state = await h.receiver.start();
  const viewer = await connectViewer(t, state.wsUrl);
  await sendPackets(videoPort(h.launch), keyPackets());
  const videoMessages = () => viewer.messages.filter(item => Buffer.isBuffer(item) && item[0] === 3);
  await until(() => videoMessages().length === 1);
  viewer.ws.send(JSON.stringify({ type: 'resync' }));
  await until(() => videoMessages().length === 2);
  viewer.ws.send(JSON.stringify({ type: 'resync' }));
  const serverSocket = [...h.receiver.run.wss.clients][0];
  const viewerState = h.receiver.run.viewerStates.get(serverSocket);
  await until(() => !!viewerState.resyncTimer);
  await sendPackets(videoPort(h.launch), [rtp([0x65, 0x99], { sequence: 4, timestamp: 12000 })]);
  await until(() => videoMessages().length === 3);
  assert.equal(viewerState.resyncTimer, null);
  await new Promise(resolve => setTimeout(resolve, 1050));
  assert.equal(videoMessages().length, 3);
});

test('new native sessions and RTP sources cannot advertise the previous codec', async t => {
  const h = setup(t);
  const state = await h.receiver.start();
  const viewer = await connectViewer(t, state.wsUrl);
  await sendPackets(videoPort(h.launch), keyPackets());
  await until(() => viewer.messages.some(item => item.codecString));
  const firstSourceEnd = viewer.messages.length;
  await sendPackets(videoPort(h.launch), [rtp([0x65, 0x88], { ssrc: 99, sequence: 50, timestamp: 100 })]);
  await until(() => viewer.messages.slice(firstSourceEnd).some(item => item.type === 'reset'));
  assert.equal(h.receiver.run.codec, null);
  assert.ok(viewer.messages.slice(firstSourceEnd).some(item => item.type === 'info' && item.codecString === null));

  await sendPackets(videoPort(h.launch), keyPackets());
  await until(() => h.receiver.run.codec !== null);
  h.native.stdout.write('raop_rtp_mirror->running is no longer true\n');
  await until(() => h.receiver.getState().status === 'ready');
  assert.equal(h.receiver.run.codec, null);
});

test('resync cannot append a cached GOP to an already backed-up viewer socket', async t => {
  const h = setup(t);
  const state = await h.receiver.start();
  const viewer = await connectViewer(t, state.wsUrl);
  await sendPackets(videoPort(h.launch), keyPackets());
  const videoMessages = () => viewer.messages.filter(item => Buffer.isBuffer(item) && item[0] === 3);
  await until(() => videoMessages().length === 1);
  const serverSocket = [...h.receiver.run.wss.clients][0];
  // Simulate a renderer that has stopped reading its local socket.
  Object.defineProperty(serverSocket, 'bufferedAmount', { value: 4 * 1024 * 1024, configurable: true });
  viewer.ws.send(JSON.stringify({ type: 'resync' }));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(videoMessages().length, 1);
  assert.equal(h.receiver.run.viewerStates.get(serverSocket).waitingForKeyframe, true);
  delete serverSocket.bufferedAmount;
});

test('packet loss invalidates relay replay until a complete new keyframe arrives', async t => {
  const h = setup(t);
  const state = await h.receiver.start();
  const viewer = await connectViewer(t, state.wsUrl);
  await sendPackets(videoPort(h.launch), keyPackets());
  const videoMessages = () => viewer.messages.filter(item => Buffer.isBuffer(item) && item[0] === 3);
  await until(() => videoMessages().length === 1);
  await sendPackets(videoPort(h.launch), [rtp([0x41, 0x9a], { sequence: 5, timestamp: 12000 })]);
  await until(() => h.receiver.run.gop.length === 0);
  viewer.ws.send(JSON.stringify({ type: 'resync' }));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(videoMessages().length, 1);
  await sendPackets(videoPort(h.launch), [rtp([0x65, 0x88], { sequence: 6, timestamp: 15000 })]);
  await until(() => videoMessages().length === 2);
  assert.equal(h.receiver.run.gop.length, 1);
});
