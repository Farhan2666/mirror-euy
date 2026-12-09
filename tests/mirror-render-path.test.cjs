const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

function mountAndroid() {
  const filename = path.join(__dirname, '../src/pages/MirrorPage.tsx');
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8').replaceAll('import.meta.url', JSON.stringify('file:///mirror-test/')),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX }, fileName: filename }).outputText;
  const effects = [];
  const states = [];
  const renderers = [];
  const workers = [];
  const connections = [];
  const events = new Map();
  let createdCanvases = 0;
  const react = {
    forwardRef: fn => fn,
    useRef: initial => ({ current: initial }),
    useState(initial) { const index = states.length; states.push(initial); return [initial, value => { states[index] = typeof value === 'function' ? value(states[index]) : value; }]; },
    useCallback: fn => fn,
    useEffect: fn => effects.push(fn),
    useImperativeHandle() {},
  };
  class Renderer {
    constructor(canvas) { this.canvas = canvas; this.frames = []; this.overlays = []; this.redraws = []; this.images = []; this.disposed = false; renderers.push(this); }
    render(yuv, width, height, rotation) { this.frames.push({ yuv, width, height, rotation }); this.canvas.width = rotation % 180 ? height : width; this.canvas.height = rotation % 180 ? width : height; }
    renderImage(source, width, height, rotation) { this.images.push({ source, width, height, rotation }); }
    setOverlay(source) { this.overlays.push(source); }
    redraw(rotation) { this.redraws.push(rotation); }
    dispose() { this.disposed = true; }
  }
  class Connection {
    constructor(options) { this.options = options; this.pictures = 0; this.resyncs = 0; connections.push(this); }
    start() { this.options.onState('connecting', 'connecting'); this.options.onOpen(); this.options.onState('waiting', 'waiting'); }
    stop() {}
    pictureReceived() { this.pictures++; return true; }
    requestResync() { this.resyncs++; }
  }
  const overrides = {
    react,
    '../utils/yuvRenderer': { YuvWebGLRenderer: Renderer },
    '../utils/androidConnection': { AndroidConnection: Connection },
    '../utils/sourceFrameCache': { SourceFrameCache: class { constructor() { throw new Error('Android must not create a 2D frame cache'); } } },
    '../utils/nativeH264Decoder': {},
    '../types/session': { canControlSession: () => false },
    '../hooks/useCanvasRecording': { useCanvasRecording: canvasRef => {
      assert.ok(canvasRef);
      return { finalize: async () => true, toggle: async () => {}, seconds: 0 };
    } },
  };
  const globalKeys = ['window', 'document', 'Worker', 'ResizeObserver', 'setInterval', 'clearInterval', 'createImageBitmap'];
  const previous = new Map(globalKeys.map(key => [key, global[key]]));
  global.window = { electronAPI: { setStreamMode() {} }, addEventListener() {}, removeEventListener() {} };
  global.document = { createElement(type) { if (type === 'canvas') createdCanvases++; throw new Error(`Unexpected offscreen ${type}`); } };
  global.Worker = class { constructor() { this.messages = []; workers.push(this); } postMessage(message) { this.messages.push(message); } terminate() {} };
  global.ResizeObserver = class { observe() {} disconnect() {} };
  global.setInterval = () => 1;
  global.clearInterval = () => {};
  const bitmap = { width: 8, height: 4, closed: false, close() { this.closed = true; } };
  global.createImageBitmap = async () => bitmap;
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(name => overrides[name] || require(name), loaded, loaded.exports);
  const tree = loaded.exports.MirrorPage({
    session: { id: 'android', platform: 'android', isDemo: false, connectionType: 'WiFi', wsUrl: 'ws://test', deviceName: 'test' },
    isFullScreen: false, isStreamMode: false, onSetStreamMode() {}, onToggleFullScreen() {}, onDisconnect: async () => {},
  }, null);
  const elements = [];
  const walk = element => {
    if (!element || typeof element !== 'object') return;
    elements.push(element);
    for (const child of [element.props?.children].flat(Infinity)) walk(child);
  };
  walk(tree);
  const display = { width: 0, height: 0, addEventListener(type, listener) { events.set(type, listener); }, removeEventListener(type) { events.delete(type); } };
  for (const element of elements) {
    if (element.type === 'canvas') element.ref.current = display;
    else if (element.ref) element.ref.current = { clientWidth: 800, clientHeight: 600 };
  }
  const cleanups = effects.map(effect => effect()).filter(value => typeof value === 'function');
  workers[0].onmessage({ data: { type: 'decoderReady' } });
  return {
    display, renderers, workers, connections, elements, events, bitmap,
    get createdCanvases() { return createdCanvases; },
    frame() { workers[0].onmessage({ data: { type: 'pictureReady', width: 8, height: 4, data: new Uint8Array(48).buffer } }); },
    restore() { for (const cleanup of cleanups.reverse()) cleanup(); for (const [key, value] of previous) { if (value === undefined) delete global[key]; else global[key] = value; } },
  };
}

const textOf = element => [element?.props?.children].flat(Infinity).map(child => typeof child === 'string' ? child : '').join('');

test('MirrorPage sends every Android picture straight to its displayed and recorded canvas', () => {
  const h = mountAndroid();
  try {
    for (let i = 0; i < 60; i++) h.frame();
    assert.equal(h.renderers.length, 1);
    assert.equal(h.renderers[0].canvas, h.display);
    assert.equal(h.renderers[0].frames.length, 60);
    assert.equal(h.connections[0].pictures, 60);
    assert.equal(h.createdCanvases, 0, 'ordinary Android playback must not create an offscreen video canvas');
    assert.deepEqual(h.renderers[0].overlays, [null]);
    const rotate = h.elements.find(element => element.type === 'button' && textOf(element).includes('Putar Tampilan'));
    assert.ok(rotate);
    rotate.props.onClick();
    assert.deepEqual(h.renderers[0].redraws, [90]);
    h.frame();
    assert.equal(h.renderers[0].frames.at(-1).rotation, 90);
    assert.equal(h.createdCanvases, 0);
  } finally { h.restore(); }
});

test('legacy JPEG uses the same WebGL target and releases its temporary bitmap', async () => {
  const h = mountAndroid();
  try {
    h.frame();
    h.connections[0].options.onData(new Uint8Array([0x01, 1, 2]).buffer);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.renderers.length, 1);
    assert.equal(h.renderers[0].images[0].source, h.bitmap);
    assert.equal(h.bitmap.closed, true);
    assert.equal(h.createdCanvases, 0);
  } finally { h.restore(); }
});

test('WebGL loss pauses rendering and a restored context requests a fresh picture on the same canvas', () => {
  const h = mountAndroid();
  try {
    h.frame();
    let prevented = false;
    h.events.get('webglcontextlost')({ preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(h.renderers[0].disposed, true);
    h.frame();
    assert.equal(h.renderers.length, 1);
    assert.equal(h.renderers[0].frames.length, 1);
    h.events.get('webglcontextrestored')();
    assert.equal(h.connections[0].resyncs, 1);
    h.frame();
    assert.equal(h.renderers.length, 2);
    assert.equal(h.renderers[1].canvas, h.display);
    assert.equal(h.renderers[1].frames.length, 1);
  } finally { h.restore(); }
});
