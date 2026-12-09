const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const compiled = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/utils/yuvRenderer.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const loaded = { exports: {} };
new Function('module', 'exports', compiled)(loaded, loaded.exports);
const { YuvWebGLRenderer } = loaded.exports;

function fixture() {
  let id = 0;
  const draws = [];
  const uploads = [];
  const deleted = [];
  const uniforms = new Map();
  const bindings = new Map();
  let program, unit, blend = false;
  const gl = {
    createShader: () => ({ id: ++id }), createProgram: () => ({ id: ++id }),
    createBuffer: () => ({ id: ++id }), createTexture: () => ({ id: ++id }),
    getShaderParameter: () => true, getProgramParameter: () => true,
    getAttribLocation: (_program, name) => name === 'a_position' ? 0 : 1,
    getUniformLocation: (program, name) => `${program.id}/${name}`,
    useProgram(value) { program = value; },
    activeTexture(value) { unit = value; },
    bindTexture(_target, value) { bindings.set(unit, value); },
    texImage2D(...args) { uploads.push({ unit, args, kind: 'allocate' }); },
    texSubImage2D(...args) { uploads.push({ unit, args, kind: 'update' }); },
    uniform1i(location, value) { uniforms.set(location, value); },
    uniformMatrix2fv(location, transpose, value) { assert.equal(transpose, false); uniforms.set(location, Array.from(value)); },
    enable(value) { if (value === gl.BLEND) blend = true; },
    disable(value) { if (value === gl.BLEND) blend = false; },
    drawArrays() {
      draws.push({ program, blend, matrix: uniforms.get(`${program.id}/u_rotation`), image: uniforms.get(`${program.id}/image_tex`), bindings: new Map(bindings) });
    },
  };
  for (const name of ['shaderSource', 'compileShader', 'attachShader', 'linkProgram', 'deleteShader', 'bindBuffer', 'bufferData', 'enableVertexAttribArray', 'vertexAttribPointer', 'texParameteri', 'pixelStorei', 'viewport', 'blendFunc']) gl[name] = () => {};
  for (const name of ['deleteProgram', 'deleteBuffer', 'deleteTexture']) gl[name] = object => deleted.push(object.id);
  for (const [index, name] of ['VERTEX_SHADER', 'FRAGMENT_SHADER', 'COMPILE_STATUS', 'LINK_STATUS', 'ARRAY_BUFFER', 'STATIC_DRAW', 'FLOAT', 'TEXTURE_2D', 'TEXTURE_MAG_FILTER', 'TEXTURE_MIN_FILTER', 'LINEAR', 'TEXTURE_WRAP_S', 'TEXTURE_WRAP_T', 'CLAMP_TO_EDGE', 'UNPACK_ALIGNMENT', 'LUMINANCE', 'UNSIGNED_BYTE', 'RGBA', 'BLEND', 'SRC_ALPHA', 'ONE_MINUS_SRC_ALPHA', 'TRIANGLE_STRIP'].entries()) gl[name] = index + 1;
  gl.TEXTURE0 = 100; gl.TEXTURE1 = 101; gl.TEXTURE2 = 102;
  const canvas = { width: 0, height: 0, getContext(type, options) {
    assert.equal(type, 'webgl', 'the video canvas must never be converted to a 2D compositor');
    assert.equal(options.preserveDrawingBuffer, true, 'screenshots and captureStream must retain the displayed pixels');
    return gl;
  } };
  return { gl, canvas, renderer: new YuvWebGLRenderer(canvas), draws, uploads, deleted };
}

const yuv = () => new Uint8Array(8 * 4 * 3 / 2).fill(128);

test('60 frames reuse YUV textures while uploading every plane per picture', () => {
  const h = fixture();
  for (let i = 0; i < 60; i++) h.renderer.render(yuv(), 8, 4);
  assert.equal(h.draws.length, 60);
  assert.equal(h.uploads.length, 180);
  const allocations = h.uploads.filter(x => x.kind === 'allocate');
  const updates = h.uploads.filter(x => x.kind === 'update');
  assert.equal(allocations.length, 3, 'allocate once per plane, not per frame');
  assert.equal(updates.length, 177, 'update every plane on every subsequent frame');
  assert.ok(allocations.every(x => x.args[2] === h.gl.LUMINANCE));
  assert.ok(updates.every(x => x.args[6] === h.gl.LUMINANCE));
  assert.deepEqual(allocations.map(x => [x.args[3], x.args[4], x.args.at(-1).length]), [[8, 4, 32], [4, 2, 8], [4, 2, 8]]);
  assert.ok(h.draws.every(draw => !draw.blend));
  assert.deepEqual([h.canvas.width, h.canvas.height], [8, 4]);
});

test('resolution changes reallocate planes; a JPEG interlude does not', () => {
  const h = fixture();
  h.renderer.render(yuv(), 8, 4);
  h.renderer.render(new Uint8Array(16 * 8 * 3 / 2), 16, 8);
  h.renderer.render(new Uint8Array(16 * 8 * 3 / 2).fill(64), 16, 8);
  const allocations = () => h.uploads.filter(x => x.kind === 'allocate' && x.args[2] === h.gl.LUMINANCE);
  const updates = () => h.uploads.filter(x => x.kind === 'update');
  assert.equal(allocations().length, 6);
  assert.equal(updates().length, 3);
  h.renderer.renderImage({ width: 16, height: 8 }, 16, 8);
  h.renderer.render(new Uint8Array(16 * 8 * 3 / 2).fill(128), 16, 8);
  assert.equal(allocations().length, 6);
  assert.equal(updates().length, 6);
  h.renderer.render(yuv(), 8, 4);
  assert.equal(allocations().length, 9);
});

test('quarter-turn redraws use retained GPU textures and preserve the same capture canvas', () => {
  const h = fixture();
  h.renderer.render(yuv(), 8, 4);
  const canvas = h.canvas;
  for (const [turn, size, matrix] of [
    [90, [4, 8], [0, -1, 1, 0]],
    [180, [8, 4], [-1, 0, 0, -1]],
    [270, [4, 8], [0, 1, -1, 0]],
    [0, [8, 4], [1, 0, 0, 1]],
  ]) {
    h.renderer.redraw(turn);
    assert.equal(h.canvas, canvas);
    assert.deepEqual([canvas.width, canvas.height], size);
    assert.deepEqual(h.draws.at(-1).matrix, matrix);
  }
  assert.equal(h.uploads.length, 3, 'rotation must not upload or copy the last video frame');
});

test('unchanged annotations stay in one GPU texture and are removed without touching video pixels', () => {
  const h = fixture();
  h.renderer.render(yuv(), 8, 4);
  const overlay = { width: 8, height: 4 };
  h.renderer.setOverlay(overlay);
  for (let frame = 0; frame < 60; frame++) h.renderer.render(yuv(), 8, 4);
  const rgbaUploads = h.uploads.filter(({ args }) => args[2] === h.gl.RGBA);
  assert.equal(rgbaUploads.length, 1, 'the overlay is uploaded once, not copied on each video frame');
  assert.equal(rgbaUploads[0].args.at(-1), overlay);
  assert.equal(h.draws.length, 1 + 60 * 2);
  assert.equal(h.draws.at(-1).blend, true);
  assert.equal(h.draws.at(-1).image, 4);
  assert.deepEqual(h.draws.at(-1).matrix, [1, 0, 0, 1]);
  const uploads = h.uploads.length;
  h.renderer.setOverlay(null);
  h.renderer.redraw();
  assert.equal(h.draws.at(-1).blend, false);
  assert.equal(h.uploads.length, uploads);
});

test('JPEG and H264 can switch on the same WebGL canvas without losing the redraw source', () => {
  const h = fixture();
  h.renderer.render(yuv(), 8, 4);
  const jpeg = { width: 6, height: 10 };
  h.renderer.renderImage(jpeg, 6, 10, 90);
  assert.deepEqual([h.canvas.width, h.canvas.height], [10, 6]);
  assert.equal(h.draws.at(-1).image, 3);
  assert.equal(h.uploads.at(-1).args.at(-1), jpeg);
  const uploaded = h.uploads.length;
  h.renderer.redraw(180);
  assert.equal(h.uploads.length, uploaded);
  assert.deepEqual([h.canvas.width, h.canvas.height], [6, 10]);
  h.renderer.render(yuv(), 8, 4, 0);
  assert.equal(h.draws.at(-1).program, h.draws[0].program);
  assert.deepEqual([h.canvas.width, h.canvas.height], [8, 4]);
});

test('GPU resources are disposed once and truncated I420 frames never reach GL', () => {
  const h = fixture();
  assert.throws(() => h.renderer.render(new Uint8Array(4), 8, 4), /tidak lengkap/);
  assert.equal(h.uploads.length, 0);
  h.renderer.render(yuv(), 8, 4);
  h.renderer.setOverlay({ width: 8, height: 4 });
  h.renderer.renderImage({ width: 8, height: 4 }, 8, 4);
  h.renderer.dispose();
  const deleted = h.deleted.slice();
  assert.equal(new Set(deleted).size, deleted.length);
  const draws = h.draws.length;
  h.renderer.dispose();
  h.renderer.render(yuv(), 8, 4);
  h.renderer.redraw();
  assert.deepEqual(h.deleted, deleted);
  assert.equal(h.draws.length, draws);
});
