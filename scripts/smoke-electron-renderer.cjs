// Run real WebGL, screenshot and captureStream checks in the shipped Electron
// version. Timings compare render paths on the CI adapter; they are not phone to
// monitor latency, decoder throughput or a guarantee of FPS on a user's PC.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function checkInBrowser() {
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const pause = delay => new Promise(resolve => setTimeout(resolve, delay));
  const canvas = document.createElement('canvas');
  document.body.appendChild(canvas);
  const reference = document.createElement('canvas');
  const oldRenderer = new OriginalAndroidRenderer.YuvWebGLRenderer(reference);
  const renderer = new CurrentAndroidRenderer.YuvWebGLRenderer(canvas);
  const gl = canvas.getContext('webgl');
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  const adapter = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  const topDownPixels = target => {
    const context = target.getContext('webgl');
    const result = new Uint8Array(target.width * target.height * 4);
    context.readPixels(0, 0, target.width, target.height, context.RGBA, context.UNSIGNED_BYTE, result);
    check(context.getError() === context.NO_ERROR, 'WebGL returned an error while reading the output');
    const flipped = new Uint8Array(result.length);
    const stride = target.width * 4;
    for (let y = 0; y < target.height; y++) flipped.set(result.subarray(y * stride, (y + 1) * stride), (target.height - 1 - y) * stride);
    return flipped;
  };
  const samePixels = (actual, expected, label) => {
    check(actual.length === expected.length, `${label}: wrong pixel count`);
    let maximum = 0;
    for (let i = 0; i < actual.length; i++) maximum = Math.max(maximum, Math.abs(actual[i] - expected[i]));
    check(maximum <= 2, `${label}: pixel difference ${maximum}`);
  };
  const rotatedPixels = (input, width, height, rotation) => {
    const outputWidth = rotation % 180 ? height : width;
    const outputHeight = rotation % 180 ? width : height;
    const output = new Uint8Array(input.length);
    for (let y = 0; y < outputHeight; y++) for (let x = 0; x < outputWidth; x++) {
      const sx = rotation === 90 ? y : rotation === 180 ? width - 1 - x : rotation === 270 ? width - 1 - y : x;
      const sy = rotation === 90 ? height - 1 - x : rotation === 180 ? height - 1 - y : rotation === 270 ? x : y;
      const start = (sy * width + sx) * 4;
      output.set(input.subarray(start, start + 4), (y * outputWidth + x) * 4);
    }
    return output;
  };
  const fixture = (width, height) => {
    const pixels = width * height;
    const bytes = new Uint8Array(pixels * 3 / 2);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      bytes[y * width + x] = [24, 80, 150, 225][(y >= height / 2 ? 2 : 0) + (x >= width / 2 ? 1 : 0)];
    }
    bytes.fill(96, pixels, pixels * 5 / 4);
    bytes.fill(160, pixels * 5 / 4);
    return bytes;
  };
  const width = 64, height = 96;
  const yuv = fixture(width, height);
  oldRenderer.render(yuv, width, height);
  const originalPixels = topDownPixels(reference);
  renderer.render(yuv, width, height);
  samePixels(topDownPixels(canvas), originalPixels, 'Original Android color/orientation');
  // Render a different frame of identical size to validate texSubImage2D pixels.
  const changed = fixture(width, height);
  changed.fill(210, 0, width * height);
  oldRenderer.render(changed, width, height);
  renderer.render(changed, width, height);
  samePixels(topDownPixels(canvas), topDownPixels(reference), 'Same-size YUV plane update');
  oldRenderer.render(yuv, width, height);
  renderer.render(yuv, width, height);
  samePixels(topDownPixels(canvas), originalPixels, 'Restored YUV plane update');
  for (const rotation of [90, 180, 270, 0]) {
    renderer.redraw(rotation);
    check(canvas.width === (rotation % 180 ? height : width), `Wrong width at ${rotation} degrees`);
    check(canvas.height === (rotation % 180 ? width : height), `Wrong height at ${rotation} degrees`);
    samePixels(topDownPixels(canvas), rotatedPixels(originalPixels, width, height, rotation), `Rotation ${rotation}`);
  }

  const overlay = document.createElement('canvas');
  overlay.width = width; overlay.height = height;
  const overlayContext = overlay.getContext('2d');
  overlayContext.fillStyle = '#ff0000';
  overlayContext.fillRect(0, 0, width / 2, height / 2);
  renderer.setOverlay(overlay);
  renderer.redraw(0);
  let withOverlay = topDownPixels(canvas);
  check(withOverlay[0] > 250 && withOverlay[1] < 3 && withOverlay[2] < 3, 'Annotation is missing or vertically flipped');
  const untouched = ((height - 1) * width + width - 1) * 4;
  samePixels(withOverlay.subarray(untouched, untouched + 4), originalPixels.subarray(untouched, untouched + 4), 'Transparent annotation background');
  renderer.render(yuv, width, height);
  withOverlay = topDownPixels(canvas);
  check(withOverlay[0] > 250 && withOverlay[1] < 3, 'Annotation did not survive the next video frame');
  renderer.setOverlay(null); renderer.redraw();
  samePixels(topDownPixels(canvas), originalPixels, 'Cleared annotation');

  const imageSource = document.createElement('canvas');
  imageSource.width = width; imageSource.height = height;
  const imageContext = imageSource.getContext('2d');
  for (let index = 0; index < 4; index++) {
    imageContext.fillStyle = ['#ff0000', '#00ff00', '#0000ff', '#ffffff'][index];
    imageContext.fillRect(index % 2 * width / 2, Math.floor(index / 2) * height / 2, width / 2, height / 2);
  }
  const imagePixels = imageContext.getImageData(0, 0, width, height).data;
  const bitmap = await createImageBitmap(imageSource);
  renderer.renderImage(bitmap, width, height);
  bitmap.close();
  renderer.redraw(0);
  samePixels(topDownPixels(canvas), imagePixels, 'Closed JPEG bitmap remains on the GPU');
  renderer.redraw(90);
  samePixels(topDownPixels(canvas), rotatedPixels(imagePixels, width, height, 90), 'JPEG rotation');
  renderer.render(yuv, width, height, 0);
  samePixels(topDownPixels(canvas), originalPixels, 'H264 resumes after JPEG');
  const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  check(png && png.size > 0, 'Direct WebGL screenshot is empty');
  const screenshot = await createImageBitmap(png);
  check(screenshot.width === width && screenshot.height === height, 'Screenshot dimensions changed');
  imageContext.clearRect(0, 0, width, height); imageContext.drawImage(screenshot, 0, 0);
  screenshot.close();
  samePixels(imageContext.getImageData(0, 0, width, height).data, originalPixels, 'Screenshot pixels');

  const stream = canvas.captureStream(0);
  const track = stream.getVideoTracks()[0];
  check(track && track.readyState === 'live', 'Direct WebGL captureStream is not live');
  const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
  const chunks = [];
  const finished = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Canvas recording did not finish')), 5000);
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    recorder.onstop = () => { clearTimeout(timeout); resolve(); };
    recorder.onerror = event => { clearTimeout(timeout); reject(new Error(String(event.error || 'MediaRecorder failed'))); };
  });
  recorder.start();
  for (let index = 0; index < 8; index++) {
    renderer.render(yuv, width, height, 0);
    track.requestFrame(); await pause(20);
  }
  recorder.stop(); await finished; track.stop();
  const recordingBytes = chunks.reduce((sum, chunk) => sum + chunk.size, 0);
  check(recordingBytes > 0, 'Direct WebGL recording has no media bytes');

  // Flush the source GPU commands for all three paths so timings do not only
  // measure queued JavaScript calls. The copy path includes its drawImage call;
  // browser compositing, decoding, USB/WiFi and capture are outside this test.
  const timings = [];
  const modes = ['original-1.0-direct-webgl', '1.2.1-webgl-to-2d', 'baseline-1.2.2-direct-webgl', 'texture-reuse-direct-webgl'];
  for (const [frameWidth, frameHeight] of [[1280, 720], [1920, 1080]]) {
    const frame = fixture(frameWidth, frameHeight);
    for (const mode of modes) {
      const target = document.createElement('canvas');
      document.body.appendChild(target);
      const Renderer = mode === 'texture-reuse-direct-webgl' ? CurrentAndroidRenderer.YuvWebGLRenderer
        : mode === 'baseline-1.2.2-direct-webgl' ? BaselineAndroidRenderer.YuvWebGLRenderer
        : OriginalAndroidRenderer.YuvWebGLRenderer;
      const draw = new Renderer(target);
      const targetGl = target.getContext('webgl');
      const output = mode === '1.2.1-webgl-to-2d' ? document.createElement('canvas') : null;
      if (output) { output.width = frameWidth; output.height = frameHeight; document.body.appendChild(output); }
      const outputContext = output?.getContext('2d', { alpha: false });
      const samples = [];
      for (let index = 0; index < 70; index++) {
        const started = performance.now();
        draw.render(frame, frameWidth, frameHeight);
        if (outputContext) { outputContext.clearRect(0, 0, frameWidth, frameHeight); outputContext.drawImage(target, 0, 0); }
        targetGl.finish();
        if (index >= 10) samples.push(performance.now() - started);
        if (index % 10 === 9) await pause(0);
      }
      samples.sort((a, b) => a - b);
      timings.push({ mode, width: frameWidth, height: frameHeight, measuredFrames: samples.length,
        meanRenderMs: Number((samples.reduce((sum, value) => sum + value, 0) / samples.length).toFixed(3)),
        p95RenderMs: Number(samples[Math.ceil(samples.length * 0.95) - 1].toFixed(3)) });
      draw.dispose?.(); targetGl.getExtension('WEBGL_lose_context')?.loseContext(); target.remove(); output?.remove();
    }
  }
  renderer.dispose();
  reference.getContext('webgl').getExtension('WEBGL_lose_context')?.loseContext();
  return { adapter, checks: ['original-color-equivalence', 'quarter-turns', 'annotations', 'closed-jpeg-source', 'screenshot', 'canvas-recording'],
    recordingBytes, timings, limitation: 'Render-only CI measurements; not end-to-end latency or physical phone FPS.' };
}

async function inElectron() {
  const { app, BrowserWindow } = require('electron');
  const payloadPath = process.argv.at(-1);
  let window;
  try {
    const payload = JSON.parse(fs.readFileSync(payloadPath, 'utf8'));
    await app.whenReady();
    window = new BrowserWindow({ show: false, width: 1280, height: 720,
      webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    await window.loadFile(path.join(path.dirname(payloadPath), 'index.html'));
    for (const bundle of payload.bundles) await window.webContents.executeJavaScript(bundle);
    const result = await window.webContents.executeJavaScript(`(${checkInBrowser.toString()})()`);
    const report = { electron: process.versions.electron, platform: process.platform, gpuFeatures: app.getGPUFeatureStatus(), ...result };
    fs.mkdirSync(path.dirname(payload.reportPath), { recursive: true });
    fs.writeFileSync(payload.reportPath, JSON.stringify(report, null, 2) + '\n');
    console.log('Android Electron render checks passed:', JSON.stringify(report));
    window.destroy(); app.exit(0);
  } catch (error) {
    console.error(error.stack || error.message);
    window?.destroy(); app.exit(1);
  }
}

function launchSmoke() {
  const { spawnSync } = require('node:child_process');
  const { buildSync } = require('esbuild');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mirroreuy-render-smoke-'));
  try {
    const bundles = [
      ['tests/fixtures/yuv-renderer-1.0.ts', 'OriginalAndroidRenderer'],
      ['tests/fixtures/yuv-renderer-1.2.2.ts', 'BaselineAndroidRenderer'],
      ['src/utils/yuvRenderer.ts', 'CurrentAndroidRenderer'],
    ].map(([file, globalName]) => buildSync({ entryPoints: [path.join(__dirname, '..', file)],
      bundle: true, write: false, format: 'iife', globalName, platform: 'browser' }).outputFiles[0].text);
    const payloadPath = path.join(directory, 'payload.json');
    const reportPath = path.join(__dirname, '../test-results/android-renderer.json');
    fs.writeFileSync(payloadPath, JSON.stringify({ bundles, reportPath }));
    fs.writeFileSync(path.join(directory, 'index.html'), '<!doctype html><html><body>Mirror Euy Android renderer check</body></html>');
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename, payloadPath], { env, stdio: 'inherit', timeout: 180000 });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Electron renderer check failed (${result.status})`);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

if (process.versions.electron) void inElectron();
else {
  try { launchSmoke(); } catch (error) { console.error(error.stack || error.message); process.exitCode = 1; }
}
