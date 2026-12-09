const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { WebSocketServer, WebSocket } = require('ws');
const { H264Depacketizer, decodeL16Packet } = require('./airplay-rtp.cjs');

const MAX_GOP_BYTES = 4 * 1024 * 1024;
const MAX_VIEWER_BACKLOG = 4 * 1024 * 1024;
const MIN_RESYNC_INTERVAL_MS = 1000;
const CANCELLED = 'AIRPLAY_START_CANCELLED';

function resolveRuntime({ resourcesPath, platform = process.platform, arch = process.arch }) {
  const bundleDir = path.join(resourcesPath, 'airplay', `${platform}-${arch}`);
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, 'manifest.json'), 'utf8'));
    if (manifest.schemaVersion !== 1 || manifest.executable !== 'bin/uxplay.exe' || platform !== 'win32') return null;
    const binary = path.join(bundleDir, manifest.executable);
    const pluginPath = path.join(bundleDir, 'lib', 'gstreamer-1.0');
    const pluginScanner = path.join(bundleDir, 'libexec', 'gstreamer-1.0', 'gst-plugin-scanner.exe');
    if (![binary, pluginPath, pluginScanner].every(p => fs.existsSync(p))) return null;
    return { bundleDir, binary, pluginPath, pluginScanner };
  } catch {
    return null;
  }
}

function buildUxplayArgs({ receiverName, pairingCode, basePort, videoPort, audioPort, configPath, keyPath }) {
  return [
    '-rc', configPath, '-n', receiverName, '-nh', '-pw', pairingCode,
    '-key', keyPath, '-p', String(basePort), '-s', '1280x720@60', '-vsync', 'no',
    '-vrtp', `config-interval=1 aggregate-mode=none pt=96 ! udpsink host=127.0.0.1 port=${videoPort} sync=false`,
    '-artp', `pt=97 ! udpsink host=127.0.0.1 port=${audioPort} sync=false`,
  ];
}

function runtimeEnvironment(runtime, stateDirectory, inherited = process.env) {
  const env = { ...inherited };
  for (const name of Object.keys(env)) {
    if (name.startsWith('GST_') || name.toLowerCase() === 'path') delete env[name];
  }
  const oldPath = Object.entries(inherited).find(([name]) => name.toLowerCase() === 'path')?.[1] || '';
  env.PATH = `${path.join(runtime.bundleDir, 'bin')}${path.delimiter}${oldPath}`;
  env.GST_PLUGIN_SYSTEM_PATH_1_0 = runtime.pluginPath;
  env.GST_PLUGIN_PATH_1_0 = runtime.pluginPath;
  env.GST_PLUGIN_SCANNER_1_0 = runtime.pluginScanner;
  env.GST_REGISTRY_1_0 = path.join(stateDirectory, 'gstreamer-registry.bin');
  return env;
}

function bindUdp(socket) {
  return new Promise((resolve, reject) => {
    const onError = error => reject(error);
    socket.once('error', onError);
    socket.bind(0, '127.0.0.1', () => { socket.off('error', onError); resolve(socket.address().port); });
  });
}

function probeTcp(port) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const finish = value => { if (!settled) { settled = true; socket.destroy(); resolve(value); } };
    socket.setTimeout(250, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function checkPortFree(port) {
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => server.close(resolve));
  });
}

function sleep(ms, signal) {
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    if (signal.aborted) done(); else signal.addEventListener('abort', done, { once: true });
  });
}

class AirplayReceiver {
  constructor(options = {}) {
    this.options = options;
    this.runtime = options.runtime || resolveRuntime(options);
    this.basePort = options.basePort || 7100;
    this.stateDirectory = options.stateDirectory;
    this.onState = options.onState || (() => {});
    this.spawn = options.spawn || spawn;
    this.probeTcp = options.probeTcp || probeTcp;
    this.checkPortFree = options.checkPortFree || checkPortFree;
    this.run = null;
    this.startTask = null;
    this.stopTask = null;
    this.state = {
      available: !!this.runtime,
      status: 'stopped',
      receiverName: String(options.receiverName || 'Mirror Euy').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 80),
      pairingCode: null,
      wsUrl: null,
      deviceName: null,
      error: null,
    };
  }

  getState() { return { ...this.state }; }

  update(patch) {
    this.state = { ...this.state, ...patch };
    this.onState(this.getState());
  }

  start() {
    // The previous native process must release its listening ports before a
    // replacement starts. Concurrent callers share the replacement startTask.
    if (this.stopTask) return this.stopTask.then(() => this.start());
    if (this.startTask) return this.startTask;
    if (this.run && !this.run.abort.signal.aborted) return Promise.resolve(this.getState());
    if (!this.runtime) {
      this.update({ status: 'error', error: 'Penerima iPhone belum tersedia. Gunakan installer Windows Mirror Euy yang menyertakan dukungan iPhone.' });
      return Promise.resolve(this.getState());
    }
    const run = {
      abort: new AbortController(), child: null, video: null, audio: null, server: null, wss: null,
      gop: [], gopBytes: 0, gopStarted: 0, codec: null, lastAudio: null, stopTask: null,
      viewerStates: new WeakMap(), fatalError: null,
    };
    this.run = run;
    this.update({ status: 'starting', error: null, deviceName: null, wsUrl: null, pairingCode: String(crypto.randomInt(100000, 1000000)) });
    this.startTask = this.initialize(run).then(() => this.getState()).catch(async error => {
      await this.closeResources(run);
      if (this.run === run) {
        this.run = null;
        this.update({ status: error.message === CANCELLED && !run.fatalError ? 'stopped' : 'error',
          wsUrl: null, pairingCode: null, deviceName: null,
          error: run.fatalError || (error.message === CANCELLED ? null : error.message) });
      }
      return this.getState();
    }).finally(() => { this.startTask = null; });
    return this.startTask;
  }

  assertActive(run) {
    if (this.run !== run || run.abort.signal.aborted) throw new Error(CANCELLED);
  }

  async initialize(run) {
    fs.mkdirSync(this.stateDirectory, { recursive: true });
    const configPath = path.join(this.stateDirectory, 'managed.uxplayrc');
    fs.writeFileSync(configPath, '# Managed by Mirror Euy. Arguments are supplied by the application.\n');
    try { await this.checkPortFree(this.basePort + 1); } catch {
      throw new Error(`Port penerima iPhone ${this.basePort + 1} sedang digunakan. Tutup penerima AirPlay lain lalu coba lagi.`);
    }
    this.assertActive(run);

    run.video = dgram.createSocket('udp4');
    run.audio = dgram.createSocket('udp4');
    run.server = http.createServer((_request, response) => { response.writeHead(404); response.end(); });
    run.wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
    const token = crypto.randomBytes(24).toString('hex');
    const viewerPath = `/viewer/${token}`;
    run.server.on('upgrade', (request, socket, head) => {
      const origin = request.headers.origin;
      const allowedOrigin = !origin || origin === 'null' || origin === 'file://' || /^http:\/\/(localhost|127\.0\.0\.1):5173$/.test(origin);
      if (request.url !== viewerPath || !allowedOrigin || run.wss.clients.size >= 2 || run.abort.signal.aborted) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
      }
      run.wss.handleUpgrade(request, socket, head, ws => run.wss.emit('connection', ws, request));
    });
    run.wss.on('connection', ws => this.addViewer(run, ws));
    const failed = () => this.fail(run, 'Penerima iPhone kehilangan koneksi internal. Hentikan penerima lalu coba lagi.');
    run.video.on('error', failed); run.audio.on('error', failed); run.server.on('error', failed);
    const bound = await Promise.allSettled([
      bindUdp(run.video), bindUdp(run.audio),
      new Promise((resolve, reject) => {
        run.server.once('error', reject);
        run.server.listen(0, '127.0.0.1', () => resolve(run.server.address().port));
      }),
    ]);
    for (const result of bound) if (result.status === 'rejected') throw new Error('Tidak dapat membuka penerima media lokal. Coba mulai ulang aplikasi.');
    this.assertActive(run);
    // A keyframe arrives as a burst of RTP fragments. Small OS defaults can
    // drop its tail before Node drains the socket, even on loopback.
    try { run.video.setRecvBufferSize(4 * 1024 * 1024); } catch { /* OS may cap its receive buffer. */ }
    try { run.audio.setRecvBufferSize(512 * 1024); } catch { /* Keep the available OS buffer. */ }
    const [videoPort, audioPort, viewerPort] = bound.map(result => result.value);
    run.wsUrl = `ws://127.0.0.1:${viewerPort}${viewerPath}`;

    run.depacketizer = new H264Depacketizer({
      onFrame: frame => this.onVideo(run, frame),
      onDiscontinuity: event => {
        this.resetViewers(run);
        if (event.reason === 'ssrc-changed') {
          run.codec = null;
          run.lastAudio = null;
          for (const ws of run.wss.clients) if (ws.readyState === WebSocket.OPEN) ws.send(this.info(run));
        }
      },
    });
    run.video.on('message', (packet, remote) => {
      if (remote.address === '127.0.0.1' && !run.abort.signal.aborted) run.depacketizer.push(packet);
    });
    run.audio.on('message', (packet, remote) => {
      if (remote.address !== '127.0.0.1' || run.abort.signal.aborted) return;
      const frame = decodeL16Packet(packet);
      if (!frame) return;
      if (run.lastAudio?.ssrc === frame.ssrc) {
        const advance = (frame.sequence - run.lastAudio.sequence + 65536) % 65536;
        if (advance === 0 || advance >= 32768) return;
      }
      run.lastAudio = { sequence: frame.sequence, ssrc: frame.ssrc };
      const message = Buffer.concat([Buffer.from([0x02]), frame.data]);
      for (const ws of run.wss.clients) {
        if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 256 * 1024) ws.send(message, { binary: true });
      }
    });

    const args = buildUxplayArgs({ receiverName: this.state.receiverName, pairingCode: this.state.pairingCode,
      basePort: this.basePort, videoPort, audioPort, configPath, keyPath: path.join(this.stateDirectory, 'receiver.pem') });
    run.child = this.spawn(this.runtime.binary, args, {
      cwd: this.stateDirectory, env: runtimeEnvironment(this.runtime, this.stateDirectory),
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: false,
    });
    for (const stream of [run.child.stdout, run.child.stderr]) {
      let pending = '';
      stream?.setEncoding('utf8');
      stream?.on('data', chunk => {
        pending = (pending + chunk).slice(-8192);
        const lines = pending.split(/\r?\n/); pending = lines.pop();
        for (const line of lines) this.onNativeLine(run, line);
      });
    }
    run.child.on('error', () => this.fail(run, 'Penerima iPhone tidak dapat dijalankan. Instal ulang Mirror Euy dengan komponen iPhone lengkap.'));
    run.child.on('exit', (code, signal) => {
      if (!run.abort.signal.aborted) this.fail(run, `Penerima iPhone berhenti (${signal || code || 'keluar'}). Coba mulai lagi dan periksa izin jaringan Windows.`);
    });

    const deadline = Date.now() + (this.options.startupTimeoutMs || 20000);
    let ready = false;
    while (Date.now() < deadline) {
      this.assertActive(run);
      if (await this.probeTcp(this.basePort + 1)) { ready = true; break; }
      await sleep(100, run.abort.signal);
    }
    this.assertActive(run);
    if (!ready) throw new Error('Penerima iPhone belum siap. Periksa izin jaringan Windows atau aplikasi lain yang memakai port AirPlay.');
    // Let startup failures after the RTSP listener (GStreamer/mDNS) reach the process exit handler.
    await sleep(this.options.readySettleMs ?? 400, run.abort.signal);
    this.assertActive(run);
    this.update({ status: this.state.status === 'streaming' ? 'streaming' : 'ready', wsUrl: run.wsUrl });
  }

  info(run) {
    return JSON.stringify({ type: 'info', platform: 'ios', codec: 'h264', codecString: run.codec,
      audioSampleRate: 44100, audioChannels: 2, device: this.state.deviceName || 'iPhone / iPad' });
  }

  addViewer(run, ws) {
    const viewer = { waitingForKeyframe: true, lastResyncAt: -Infinity, resyncTimer: null };
    run.viewerStates.set(ws, viewer);
    ws.on('error', () => {});
    ws.on('close', () => this.clearViewerResync(viewer));
    ws.on('message', data => {
      try {
        if (JSON.parse(data.toString()).type === 'resync') {
          this.requestViewerResync(run, ws, viewer);
        } else ws.close(1008, 'Viewer is read-only');
      } catch { ws.close(1008, 'Invalid viewer message'); }
    });
    ws.send(this.info(run));
    this.replayCachedGop(run, ws, viewer);
  }

  clearViewerResync(viewer) {
    if (!viewer?.resyncTimer) return;
    clearTimeout(viewer.resyncTimer);
    viewer.resyncTimer = null;
  }

  requestViewerResync(run, ws, viewer) {
    if (this.run !== run || run.abort.signal.aborted || ws.readyState !== WebSocket.OPEN) return;
    viewer.waitingForKeyframe = true;
    if (viewer.resyncTimer) return;
    const now = Date.now();
    const delay = MIN_RESYNC_INTERVAL_MS - (now - viewer.lastResyncAt);
    if (delay > 0) {
      // The renderer has already discarded its reference frames. Silently
      // dropping a request here can leave it waiting forever on a static
      // screen, so coalesce repeated requests into one later replay.
      viewer.resyncTimer = setTimeout(() => {
        viewer.resyncTimer = null;
        if (viewer.waitingForKeyframe) this.requestViewerResync(run, ws, viewer);
      }, delay);
      viewer.resyncTimer.unref?.();
      return;
    }
    viewer.lastResyncAt = now;
    this.replayCachedGop(run, ws, viewer, true);
  }

  replayCachedGop(run, ws, viewer, reset = false) {
    if (run.abort.signal.aborted || ws.readyState !== WebSocket.OPEN || !run.gop.length
      || run.gop.length > 120 || run.gopBytes > MAX_GOP_BYTES || Date.now() - run.gopStarted > 2000
      || ws.bufferedAmount + run.gopBytes > MAX_VIEWER_BACKLOG) return false;
    // Replay every dependent frame from the cached IDR, never an arbitrary
    // tail. The renderer drains this bounded catch-up queue in decode order.
    if (reset) {
      ws.send(JSON.stringify({ type: 'reset' }));
      ws.send(this.info(run));
    }
    for (const packet of run.gop) ws.send(packet, { binary: true });
    viewer.waitingForKeyframe = false;
    this.clearViewerResync(viewer);
    return true;
  }

  resetViewers(run) {
    run.gop = []; run.gopBytes = 0;
    for (const ws of run.wss?.clients || []) {
      const viewer = run.viewerStates.get(ws);
      this.clearViewerResync(viewer);
      viewer.waitingForKeyframe = true;
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'reset' }));
    }
  }

  onVideo(run, frame) {
    if (this.run !== run || run.abort.signal.aborted) return;
    if (frame.codec && run.codec !== frame.codec) {
      run.codec = frame.codec;
      for (const ws of run.wss.clients) if (ws.readyState === WebSocket.OPEN) ws.send(this.info(run));
    }
    if (this.state.status !== 'streaming') {
      this.update({ status: 'streaming', wsUrl: run.wsUrl, deviceName: this.state.deviceName || 'iPhone / iPad' });
    }
    const packet = Buffer.concat([Buffer.from([0x03]), frame.data]);
    if (frame.keyframe) { run.gop = []; run.gopBytes = 0; run.gopStarted = Date.now(); }
    if (frame.keyframe || run.gop.length) {
      run.gopBytes += packet.length;
      if (run.gopBytes <= MAX_GOP_BYTES && run.gop.length < 120 && Date.now() - run.gopStarted <= 2000) run.gop.push(packet);
      else { run.gop = []; run.gopBytes = 0; }
    }
    for (const ws of run.wss.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const viewer = run.viewerStates.get(ws);
      if (ws.bufferedAmount > MAX_VIEWER_BACKLOG) { viewer.waitingForKeyframe = true; continue; }
      if (viewer.waitingForKeyframe) {
        if (!frame.keyframe || ws.bufferedAmount > 64 * 1024) continue;
        ws.send(JSON.stringify({ type: 'reset' }));
        viewer.waitingForKeyframe = false;
        this.clearViewerResync(viewer);
      }
      ws.send(packet, { binary: true });
    }
  }

  onNativeLine(run, line) {
    if (this.run !== run || run.abort.signal.aborted) return;
    const client = line.match(/connection request from (.+?) \([^\r\n]*\) with deviceID/);
    if (client) {
      this.update({ deviceName: client[1].replace(/[\x00-\x1f\x7f]/g, '').slice(0, 80) });
      for (const ws of run.wss.clients) if (ws.readyState === WebSocket.OPEN) ws.send(this.info(run));
    }
    if (line.includes('raop_rtp_mirror->running is no longer true') || line.includes('lost connection with client')) {
      run.depacketizer.reset(); run.lastAudio = null; run.codec = null; this.resetViewers(run);
      this.update({ status: 'ready', deviceName: null });
      for (const ws of run.wss.clients) if (ws.readyState === WebSocket.OPEN) {
        ws.send(this.info(run));
        ws.send(JSON.stringify({ type: 'status', status: 'waiting', message: 'Mirroring iPhone berhenti. Pilih Mirror Euy lagi dari Screen Mirroring.' }));
      }
    }
  }

  fail(run, message) {
    if (this.run !== run || run.abort.signal.aborted) return;
    run.fatalError = message; run.abort.abort();
    if (!this.startTask) {
      void this.closeResources(run).then(() => {
        if (this.run === run) { this.run = null; this.update({ status: 'error', error: message, wsUrl: null, pairingCode: null, deviceName: null }); }
      });
    }
  }

  async closeResources(run) {
    if (run.stopTask) return run.stopTask;
    run.abort.abort();
    run.stopTask = (async () => {
      for (const ws of run.wss?.clients || []) {
        this.clearViewerResync(run.viewerStates.get(ws));
        ws.terminate();
      }
      run.wss?.close();
      if (run.server?.listening) await new Promise(resolve => run.server.close(resolve));
      for (const socket of [run.video, run.audio]) { try { socket?.close(); } catch {} }
      if (run.child && run.child.exitCode == null && run.child.signalCode == null) {
        await new Promise(resolve => {
          let finished = false;
          const done = () => { if (!finished) { finished = true; clearTimeout(timer); resolve(); } };
          const timer = setTimeout(() => { try { run.child.kill('SIGKILL'); } catch {} done(); }, 1200);
          run.child.once('exit', done);
          try { if (!run.child.kill('SIGTERM')) done(); } catch { done(); }
        });
      }
      run.depacketizer?.reset(); run.gop = []; run.gopBytes = 0;
    })();
    return run.stopTask;
  }

  stop() {
    if (this.stopTask) return this.stopTask;
    const run = this.run;
    const starting = this.startTask;
    run?.abort.abort();
    // Defer the body so stopTask exists before callbacks can request a restart.
    this.stopTask = Promise.resolve().then(async () => {
      if (run) {
        if (starting) await starting;
        await this.closeResources(run);
        if (this.run === run) this.run = null;
      }
      this.update({ status: 'stopped', error: null, wsUrl: null, pairingCode: null, deviceName: null });
      return this.getState();
    }).finally(() => { this.stopTask = null; });
    return this.stopTask;
  }
}

module.exports = { AirplayReceiver, resolveRuntime, buildUxplayArgs, runtimeEnvironment };
