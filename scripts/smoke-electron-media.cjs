// Exercise the actual Electron H.264 decoder with real encoded Baseline/Main/High
// samples. This verifies runtime codec support, not iPhone/AirPlay compatibility.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function splitAccessUnits(bytes) {
  const boundaries = [];
  for (let i = 0; i + 4 < bytes.length; i++) {
    if (bytes[i] || bytes[i + 1]) continue;
    const prefix = bytes[i + 2] === 1 ? 3 : bytes[i + 2] === 0 && bytes[i + 3] === 1 ? 4 : 0;
    if (prefix && (bytes[i + prefix] & 31) === 9) boundaries.push(i);
    if (prefix) i += prefix - 1;
  }
  if (!boundaries.length) throw new Error('Encoder did not produce H.264 access-unit delimiters');
  boundaries[0] = 0;
  return boundaries.map((start, i) => bytes.subarray(start, boundaries[i + 1] ?? bytes.length).toString('base64'));
}

async function inElectron() {
  const { app, BrowserWindow } = require('electron');
  const payloadPath = process.argv.at(-1);
  let window;
  try {
    const payload = JSON.parse(fs.readFileSync(payloadPath, 'utf8'));
    await app.whenReady();
    window = new BrowserWindow({ show: false, width: 160, height: 160,
      webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    window.webContents.on('console-message', (_event, _level, message) => console.log(`[codec renderer] ${message}`));
    await window.loadFile(path.join(path.dirname(payloadPath), 'index.html'));
    await window.webContents.executeJavaScript(payload.bundle);
    for (const sample of payload.samples) {
      const result = await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
        const sample = ${JSON.stringify(sample)};
        let decoder;
        const trace = { inputs: 0, outputs: 0, queue: 0, waiting: 0, resync: 0, errors: [], support: null };
        class ObservedDecoder {
          static async isConfigSupported(config) {
            const support = await VideoDecoder.isConfigSupported(config);
            trace.support = support;
            return support;
          }
          constructor(callbacks) {
            const native = new VideoDecoder({
              output(frame) { trace.outputs++; callbacks.output(frame); },
              error(error) { trace.errors.push({ name: error.name, message: error.message }); callbacks.error(error); }
            });
            const decode = native.decode.bind(native);
            native.decode = chunk => {
              trace.inputs++;
              try { decode(chunk); trace.queue = native.decodeQueueSize; }
              catch (error) { trace.errors.push({ name: error.name, message: error.message, synchronous: true }); throw error; }
            };
            native.addEventListener('dequeue', () => { trace.queue = native.decodeQueueSize; });
            return native;
          }
        }
        const timeout = setTimeout(() => {
          trace.pending = decoder?.pending.length;
          trace.waitingForKey = decoder?.waitingForKey;
          decoder?.close();
          reject(new Error('No decoded frame for ' + sample.profile + ': ' + JSON.stringify(trace)));
        }, 10000);
        decoder = new MirrorEuyH264.NativeH264Decoder({
          output(frame) {
            const size = {width: frame.displayWidth, height: frame.displayHeight};
            frame.close(); clearTimeout(timeout);
            queueMicrotask(() => decoder.close());
            resolve(size);
          },
          error(message) { clearTimeout(timeout); reject(new Error(message + ': ' + JSON.stringify(trace))); },
          waiting() { trace.waiting++; },
          resync() { trace.resync++; }
        }, { Decoder: ObservedDecoder, Chunk: EncodedVideoChunk, now: () => performance.now() });
        for (const encoded of sample.units) decoder.push(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
      })`);
      if (result.width !== 64 || result.height !== 96) throw new Error(`Unexpected decoded dimensions: ${JSON.stringify(result)}`);
      console.log(`Electron decoded ${sample.profile} H.264: ${result.width}x${result.height}`);
    }
    window.destroy(); app.exit(0);
  } catch (error) {
    console.error(error.stack || error.message);
    window?.destroy(); app.exit(1);
  }
}

function launchSmoke() {
  const { spawnSync } = require('node:child_process');
  const { buildSync } = require('esbuild');
  const ffmpeg = require('ffmpeg-static');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mirroreuy-codec-smoke-'));
  try {
    const samples = ['baseline', 'main', 'high'].map(profile => {
      const options = `aud=1:keyint=30:bframes=0:cabac=${profile === 'baseline' ? 0 : 1}:8x8dct=${profile === 'high' ? 1 : 0}`;
      const encoded = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'testsrc2=size=64x96:rate=10', '-frames:v', '3', '-c:v', 'libx264', '-profile:v', profile,
        '-preset', 'medium', '-tune', 'zerolatency', '-x264-params', options, '-f', 'h264', 'pipe:1'], { timeout: 15000 });
      if (encoded.error || encoded.status !== 0) throw new Error(encoded.error?.message || encoded.stderr.toString());
      return { profile, units: splitAccessUnits(encoded.stdout) };
    });
    const bundle = buildSync({ entryPoints: [path.join(__dirname, '../src/utils/nativeH264Decoder.ts')],
      bundle: true, write: false, format: 'iife', globalName: 'MirrorEuyH264', platform: 'browser' }).outputFiles[0].text;
    const payloadPath = path.join(directory, 'payload.json');
    fs.writeFileSync(payloadPath, JSON.stringify({ bundle, samples }));
    fs.writeFileSync(path.join(directory, 'index.html'), '<!doctype html><html><body>Mirror Euy codec smoke test</body></html>');
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename, payloadPath], { env, stdio: 'inherit', timeout: 45000 });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Electron media smoke failed (${result.status})`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

if (process.versions.electron) void inElectron();
else {
  try { launchSmoke(); } catch (error) { console.error(error.stack || error.message); process.exitCode = 1; }
}
