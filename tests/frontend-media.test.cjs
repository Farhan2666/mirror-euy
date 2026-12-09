const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

function loadSource(relativePath, overrides = {}) {
  const filename = path.join(__dirname, '..', relativePath);
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
    fileName: filename,
  }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(name => overrides[name] || require(name), module, module.exports);
  return module.exports;
}

const { NativeH264Decoder, inspectH264AccessUnit } = loadSource('src/utils/nativeH264Decoder.ts');
const { canControlSession } = loadSource('src/types/session.ts');
const nal = (...values) => new Uint8Array([0, 0, 0, 1, ...values]);
const join = (...parts) => new Uint8Array(parts.flatMap(part => [...part]));
const sps = nal(0x67, 0x64, 0x00, 0x2a, 0x01);
const pps = nal(0x68, 0x01);
const key = index => join(sps, pps, nal(0x65, index));
const delta = index => nal(0x41, index);
const tick = () => new Promise(resolve => setImmediate(resolve));

function makeDecoder({ deferSupport = false, supported = true, throwDecode = false } = {}) {
  const instances = [];
  const configurations = [];
  const decoded = [];
  const rendered = [];
  const errors = [];
  const supportResolvers = [];
  let resyncs = 0;
  let nativeQueuePeak = 0;
  class Decoder {
    static isConfigSupported(config) {
      configurations.push(config);
      return deferSupport ? new Promise(resolve => supportResolvers.push(resolve)) : Promise.resolve({ supported, config });
    }
    constructor(callbacks) {
      this.callbacks = callbacks;
      this.state = 'unconfigured';
      this.decodeQueueSize = 0;
      this.inflight = [];
      instances.push(this);
    }
    configure(config) { this.state = 'configured'; this.config = config; }
    decode(chunk) {
      if (throwDecode) throw new Error('Native decode failure');
      assert.equal(this.state, 'configured');
      this.decodeQueueSize++;
      nativeQueuePeak = Math.max(nativeQueuePeak, this.decodeQueueSize);
      decoded.push(chunk);
      this.inflight.push(chunk);
    }
    advance() {
      const chunk = this.inflight.shift();
      if (!chunk) return false;
      this.decodeQueueSize--;
      this.callbacks.output({ timestamp: chunk.timestamp, close() {} });
      this.ondequeue?.();
      return true;
    }
    close() { this.state = 'closed'; this.inflight = []; this.decodeQueueSize = 0; }
  }
  class Chunk { constructor(config) { Object.assign(this, config); } }
  const decoder = new NativeH264Decoder({ output: frame => rendered.push(frame), error: message => errors.push(message), resync: () => resyncs++ }, { Decoder, Chunk, now: () => 100 });
  return {
    decoder, instances, configurations, decoded, rendered, errors, supportResolvers,
    get resyncs() { return resyncs; },
    get nativeQueuePeak() { return nativeQueuePeak; },
    drain() { for (let i = 0; i < 1000 && instances.at(-1)?.advance(); i++); },
  };
}

test('Annex-B inspection derives High profile codec and identifies IDR instead of treating every packet as key', () => {
  const result = inspectH264AccessUnit(key(7));
  assert.equal(result.codec, 'avc1.64002a');
  assert.equal(result.key, true);
  assert.equal(result.hasPicture, true);
  assert.equal(inspectH264AccessUnit(delta(1)).key, false);
  assert.equal(inspectH264AccessUnit(sps).hasPicture, false);
  assert.equal(inspectH264AccessUnit(new Uint8Array([0x65, 1, 2])).nals.length, 0);
});

test('key access units keep AUD first and reuse in-band SPS/PPS without duplication', async () => {
  const harness = makeDecoder();
  const accessUnit = join(nal(0x09, 0xf0), sps, pps, nal(0x06, 0x80), nal(0x65, 7));
  harness.decoder.push(accessUnit);
  await tick();
  assert.deepEqual(harness.decoded[0].data, accessUnit);
  assert.deepEqual(inspectH264AccessUnit(harness.decoded[0].data).nals.map(nal => nal[0] & 31), [9, 7, 8, 6, 5]);
  harness.decoder.close();
});

test('cached parameter sets are restored after AUD and before SEI/slices on a reset', async () => {
  const harness = makeDecoder();
  harness.decoder.push(key(0));
  await tick();
  harness.decoder.reset();
  harness.decoder.push(join(nal(0x09, 0xf0), sps, nal(0x06, 0x80), nal(0x65, 1)));
  assert.deepEqual(inspectH264AccessUnit(harness.decoded[1].data).nals.map(nal => nal[0] & 31), [9, 7, 8, 6, 5]);
  harness.decoder.reset();
  harness.decoder.push(join(nal(0x09, 0xf0), nal(0x65, 2)));
  assert.deepEqual(inspectH264AccessUnit(harness.decoded[2].data).nals.map(nal => nal[0] & 31), [9, 7, 8, 5]);
  harness.decoder.reset();
  harness.decoder.push(join(sps, pps, nal(0x09, 0xf0), nal(0x65, 3)));
  assert.deepEqual(inspectH264AccessUnit(harness.decoded[3].data).nals.map(nal => nal[0] & 31), [9, 7, 8, 5]);
  harness.decoder.close();
});

test('a full cached 120-frame GOP survives async codec negotiation and drains in order with native queue <= 6', async () => {
  const harness = makeDecoder({ deferSupport: true });
  harness.decoder.push(key(0));
  for (let i = 1; i < 120; i++) harness.decoder.push(delta(i));
  assert.equal(harness.instances.length, 0);
  assert.equal(harness.resyncs, 0);
  harness.supportResolvers[0]({ supported: true });
  await tick();
  assert.equal(harness.decoded.length, 6);
  harness.drain();
  assert.equal(harness.decoded.length, 120);
  assert.equal(harness.rendered.length, 120);
  assert.equal(harness.nativeQueuePeak, 6);
  assert.equal(harness.decoded[0].type, 'key');
  assert.deepEqual(harness.decoded.map(chunk => inspectH264AccessUnit(chunk.data).nals.at(-1).at(-1)), Array.from({ length: 120 }, (_, i) => i));
  assert.equal(harness.resyncs, 0);
  assert.equal(harness.errors.length, 0);
  harness.decoder.close();
});

test('relay reset waits for IDR without echoing resync or accepting stale delta frames', async () => {
  const harness = makeDecoder();
  harness.decoder.push(key(0));
  await tick();
  harness.drain();
  harness.decoder.reset();
  harness.decoder.push(delta(1));
  assert.equal(harness.decoded.length, 1);
  assert.equal(harness.resyncs, 0);
  harness.decoder.push(nal(0x65, 2));
  harness.drain();
  assert.equal(harness.decoded.length, 2);
  assert.equal(harness.decoded[1].type, 'key');
  assert.equal(inspectH264AccessUnit(harness.decoded[1].data).codec, 'avc1.64002a');
  harness.decoder.close();
});

test('bounded startup overflow requests replay once and recovers from reset + a complete GOP', async () => {
  const harness = makeDecoder({ deferSupport: true });
  harness.decoder.push(key(0));
  for (let i = 1; i < 140; i++) harness.decoder.push(delta(i));
  assert.equal(harness.resyncs, 1);
  harness.decoder.reset();
  harness.decoder.push(key(50));
  for (let i = 51; i < 110; i++) harness.decoder.push(delta(i));
  harness.supportResolvers[0]({ supported: true });
  await tick();
  harness.drain();
  assert.equal(harness.decoded.length, 60);
  assert.equal(harness.decoded[0].type, 'key');
  assert.equal(harness.resyncs, 1);
  harness.decoder.close();
});

test('unsupported native H264 produces an explicit user error and never invokes WASM fallback', async () => {
  const harness = makeDecoder({ supported: false });
  harness.decoder.push(key(0));
  await tick();
  assert.equal(harness.instances.length, 0);
  assert.match(harness.errors[0], /avc1\.64002a.*belum didukung/);
  harness.decoder.push(key(1));
  assert.equal(harness.errors.length, 1);
  harness.decoder.close();
});

test('an old support result cannot configure a decoder after a new SPS or disposal', async () => {
  const harness = makeDecoder({ deferSupport: true });
  harness.decoder.push(key(0));
  harness.decoder.push(join(nal(0x67, 0x4d, 0x00, 0x1f, 0x02), pps, nal(0x65, 1)));
  harness.supportResolvers[0]({ supported: true });
  await tick();
  assert.equal(harness.instances.length, 0);
  harness.supportResolvers[1]({ supported: true });
  await tick();
  assert.equal(harness.instances[0].config.codec, 'avc1.4d001f');
  assert.equal(harness.decoded.length, 1);
  harness.decoder.close();
  harness.decoder.push(key(2));
  assert.equal(harness.instances.length, 1);
});

test('repeated synchronous decode failures stop retrying and report a terminal error', async () => {
  const harness = makeDecoder({ throwDecode: true });
  harness.decoder.push(key(0));
  await tick();
  harness.decoder.reset();
  harness.decoder.push(key(1));
  harness.decoder.reset();
  harness.decoder.push(key(2));
  assert.equal(harness.resyncs, 2);
  assert.equal(harness.errors.length, 1);
  assert.match(harness.errors[0], /tidak dapat didekode/);
  harness.decoder.push(key(3));
  assert.equal(harness.errors.length, 1);
  harness.decoder.close();
});

test('iPhone and WiFi Android sessions cannot send ADB input; selected Android USB serial can', () => {
  const session = { id: 's', deviceName: 'phone', wsUrl: 'ws://127.0.0.1', isDemo: false, connectionType: 'WiFi', platform: 'ios' };
  assert.equal(canControlSession(session), false);
  assert.equal(canControlSession({ ...session, adbSerial: 'unrelated-android' }), false);
  assert.equal(canControlSession({ ...session, platform: 'android' }), false);
  assert.equal(canControlSession({ ...session, platform: 'android', adbSerial: 'not-explicitly-selected-usb' }), false);
  assert.equal(canControlSession({ ...session, platform: 'android', connectionType: 'USB', adbSerial: 'selected-device' }), true);
  assert.equal(canControlSession({ ...session, platform: 'android', adbSerial: 'selected-device', isDemo: true }), false);
});

function makeRecording(saveResults) {
  const states = [];
  const effects = [];
  const refs = [];
  const react = {
    useState(value) { const i = states.length; states.push(value); return [value, next => { states[i] = typeof next === 'function' ? next(states[i]) : next; }]; },
    useRef(value) { const ref = { current: value }; refs.push(ref); return ref; },
    useCallback(fn) { return fn; },
    useEffect(fn) { effects.push(fn); },
  };
  const calls = { stop: 0, videoStop: 0, audioStop: 0, saves: [], created: 0 };
  const videoTrack = { stop: () => calls.videoStop++ };
  const audioTrack = { stop: () => calls.audioStop++ };
  const previousRecorder = global.MediaRecorder;
  const previousWindow = global.window;
  global.MediaRecorder = class {
    static isTypeSupported() { return true; }
    constructor() { calls.created++; this.state = 'inactive'; }
    start() { this.state = 'recording'; }
    stop() {
      calls.stop++; this.state = 'inactive';
      queueMicrotask(() => { this.ondataavailable({ data: new Blob(['recording-data']) }); this.onstop(); });
    }
  };
  global.window = { electronAPI: { saveRecording: async payload => {
    calls.saves.push(payload); return saveResults.shift() || { success: true };
  } } };
  const { useCanvasRecording } = loadSource('src/hooks/useCanvasRecording.ts', { react });
  const recording = useCanvasRecording({ current: { captureStream: () => ({ addTrack() {}, getVideoTracks: () => [videoTrack] }) } }, async () => ({ getAudioTracks: () => [audioTrack] }));
  const cleanups = effects.map(effect => effect()).filter(cleanup => typeof cleanup === 'function');
  return { recording, calls, states, cleanups, restore() { global.MediaRecorder = previousRecorder; global.window = previousWindow; } };
}

test('disconnect finalization waits for final data, saves once and closes only its video track', async () => {
  const harness = makeRecording([{ success: true }]);
  try {
    await harness.recording.toggle();
    const one = harness.recording.finalize();
    const two = harness.recording.finalize();
    assert.equal(one, two);
    assert.equal(await one, true);
    assert.equal(harness.calls.stop, 1);
    assert.equal(harness.calls.videoStop, 1);
    assert.equal(harness.calls.audioStop, 0);
    assert.equal(harness.calls.saves.length, 1);
    assert.equal(Buffer.from(harness.calls.saves[0].buffer).toString(), 'recording-data');
  } finally { harness.restore(); }
});

test('canceled save preserves the recording so disconnect can be canceled and saving retried', async () => {
  const harness = makeRecording([{ success: false, canceled: true }, { success: true }]);
  try {
    await harness.recording.toggle();
    assert.equal(await harness.recording.finalize(), false);
    assert.equal(await harness.recording.finalize(), true);
    assert.equal(harness.calls.stop, 1);
    assert.equal(harness.calls.created, 1);
    assert.equal(harness.calls.saves.length, 2);
    assert.deepEqual(harness.calls.saves[0].buffer, harness.calls.saves[1].buffer);
  } finally { harness.restore(); }
});

test('unexpected component unmount also stops and finalizes a recording', async () => {
  const harness = makeRecording([{ success: true }]);
  try {
    await harness.recording.toggle();
    harness.cleanups.forEach(cleanup => cleanup());
    await tick();
    assert.equal(harness.calls.stop, 1);
    assert.equal(harness.calls.saves.length, 1);
    assert.equal(harness.calls.videoStop, 1);
  } finally { harness.restore(); }
});

test('native close awaits recorder finalization before stopping AirPlay and confirming close', async () => {
  const previousWindow = global.window;
  const events = [];
  let closeRequested;
  let releaseFinalization;
  const effects = [];
  let stateIndex = 0;
  const react = {
    useState(initial) {
      const index = stateIndex++;
      return [index === 0 ? { id: 'ios-test', platform: 'ios', isDemo: false } : initial, () => {}];
    },
    useRef(initial) {
      return { current: initial === null ? { finalizeRecording: () => {
        events.push('finalize');
        return new Promise(resolve => { releaseFinalization = resolve; });
      } } : initial };
    },
    useEffect(effect) { effects.push(effect); },
  };
  global.window = {
    electronAPI: {
      onCloseRequested(handler) { closeRequested = handler; return () => {}; },
      async stopAirplay() { events.push('stop-airplay'); },
      close() { events.push('close'); },
    },
    addEventListener() {}, removeEventListener() {},
  };
  const { App } = loadSource('src/App.tsx', {
    react,
    './pages/ConnectPage': { ConnectPage: () => null },
    './pages/MirrorPage': { MirrorPage: () => null },
    './assets/logo.png': { default: 'logo.png' },
  });
  try {
    App();
    effects.forEach(effect => effect());
    closeRequested();
    assert.deepEqual(events, ['finalize']);
    releaseFinalization(false);
    await tick();
    assert.deepEqual(events, ['finalize']);
    closeRequested();
    releaseFinalization(true);
    await tick();
    assert.deepEqual(events, ['finalize', 'finalize', 'stop-airplay', 'close']);
  } finally { global.window = previousWindow; }
});
