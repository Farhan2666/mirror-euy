const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/utils/sourceFrameCache.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const loaded = { exports: {} };
new Function('module', 'exports', source)(loaded, loaded.exports);
const { SourceFrameCache } = loaded.exports;

function canvasFactory() {
  const canvases = [];
  let copies = 0;
  return {
    canvases,
    get copies() { return copies; },
    create() {
      const canvas = {
        width: 0, height: 0, pixels: null,
        getContext(type) {
          assert.equal(type, '2d');
          return { drawImage(frame, x, y, width, height) {
            assert.equal(frame.closed, undefined);
            assert.deepEqual([x, y, width, height], [0, 0, canvas.width, canvas.height]);
            canvas.pixels = frame.pixels.slice();
            copies++;
          } };
        },
      };
      canvases.push(canvas);
      return canvas;
    },
  };
}

function persistentCanvas(pixels = [1, 2, 3]) {
  return { width: 720, height: 1600, pixels, getContext() { throw new Error('A WebGL source cannot become a 2D cache'); } };
}

test('Android redraws retain the live WebGL canvas without allocating or copying full frames', () => {
  const factory = canvasFactory();
  const cache = new SourceFrameCache(() => factory.create());
  const android = persistentCanvas();
  for (let frame = 0; frame < 60; frame++) {
    android.pixels = [frame];
    cache.retain(android);
  }
  assert.equal(factory.canvases.length, 0);
  assert.equal(factory.copies, 0);
  assert.equal(cache.current, android);
  assert.deepEqual(cache.current.pixels, [59]);
  android.width = 1600; android.height = 720;
  android.pixels = [60];
  assert.deepEqual([cache.current.width, cache.current.height, ...cache.current.pixels], [1600, 720, 60]);
});

test('temporary VideoFrame/ImageBitmap pixels remain available after their source closes', () => {
  const factory = canvasFactory();
  const cache = new SourceFrameCache(() => factory.create());
  const first = { pixels: [10, 20] };
  cache.copy(first, 64, 96);
  first.closed = true; first.pixels = null;
  assert.deepEqual(cache.current.pixels, [10, 20]);
  const owned = cache.current;
  const second = { pixels: [30, 40] };
  cache.copy(second, 96, 64);
  second.closed = true; second.pixels = null;
  assert.equal(cache.current, owned);
  assert.deepEqual([owned.width, owned.height, ...owned.pixels], [96, 64, 30, 40]);
  assert.equal(factory.canvases.length, 1);
  assert.equal(factory.copies, 2);
});

test('switching between retained Android canvases and temporary frames keeps cache ownership separate', () => {
  const factory = canvasFactory();
  const cache = new SourceFrameCache(() => factory.create());
  const firstAndroid = persistentCanvas([1]);
  cache.retain(firstAndroid);
  cache.copy({ pixels: [2] }, 100, 200);
  const copied = cache.current;
  assert.notEqual(copied, firstAndroid);
  assert.deepEqual(firstAndroid.pixels, [1]);
  const nextAndroid = persistentCanvas([3]);
  cache.retain(nextAndroid);
  assert.equal(cache.current, nextAndroid);
  assert.deepEqual(copied.pixels, [2]);
  cache.copy({ pixels: [4] }, 200, 100);
  assert.equal(cache.current, copied);
  assert.deepEqual(nextAndroid.pixels, [3]);
  assert.equal(factory.canvases.length, 1);
  assert.equal(factory.copies, 2);
});
