'use strict';

// Exercise the native bundle with MSYS2/GStreamer removed from PATH. This is
// deliberately a packaging/protocol smoke test, not an iPhone compatibility test.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const dgram = require('node:dgram');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const audioFixtures = require('./airplay-audio-fixtures.json');

const runtimeRoot = path.resolve(process.argv[2] || path.join(__dirname, '../resources/airplay/win32-x64'));
const fixtureBase64 = 'AAAAAWdCwArZBCbARAAAAwAEAAADACo8SJkgAAAAAWjLg8sgAAABZYiEBLxGKAAKi8cAASjY4AAvrScnJ1111111111114AAAAABQZo4C/hGAAAAAUGaVAL+EYA=';
const children = new Set();
const sockets = new Set();
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function childProcess(executable, args, env, cwd) {
  const child = spawn(executable, args, { env, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  child.output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { child.output = (child.output + data).slice(-131072); });
  child.closed = new Promise(resolve => {
    child.once('error', error => { child.launchError = error; resolve({ error }); });
    child.once('close', (code, signal) => { children.delete(child); resolve({ code, signal }); });
  });
  return child;
}

async function run(executable, args, env, cwd, timeoutMs = 15000) {
  const child = childProcess(executable, args, env, cwd);
  let timer;
  const result = await Promise.race([
    child.closed,
    new Promise(resolve => { timer = setTimeout(() => { child.kill(); resolve({ timeout: true }); }, timeoutMs); }),
  ]);
  clearTimeout(timer);
  if (result.error || result.timeout || result.code !== 0) {
    throw new Error(`Native smoke command failed: ${path.basename(executable)} ${args.join(' ')}\n${result.error || JSON.stringify(result)}\n${child.output}`);
  }
  return child.output;
}

async function udpEndpoint() {
  const socket = dgram.createSocket('udp4');
  sockets.add(socket);
  const packets = [];
  socket.on('message', data => packets.push(Buffer.from(data)));
  socket.bind(0, '127.0.0.1');
  await once(socket, 'listening');
  return { socket, packets, port: socket.address().port };
}

function rtpPayload(packet, payloadType) {
  assert(packet.length >= 12, 'RTP header must be present');
  assert.equal(packet[0] >> 6, 2, 'RTP version');
  assert.equal(packet[1] & 0x7f, payloadType, 'RTP payload type');
  let offset = 12 + (packet[0] & 15) * 4;
  if (packet[0] & 0x10) {
    assert(packet.length >= offset + 4);
    offset += 4 + packet.readUInt16BE(offset + 2) * 4;
  }
  const padding = packet[0] & 0x20 ? packet[packet.length - 1] : 0;
  assert(offset < packet.length - padding, 'RTP packet must carry media');
  return packet.subarray(offset, packet.length - padding);
}

function rtspOptions(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let response = '';
    socket.setTimeout(600);
    const done = (error) => { socket.destroy(); error ? reject(error) : resolve(response); };
    socket.on('connect', () => socket.write('OPTIONS * RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: MirrorEuyNativeSmoke\r\n\r\n'));
    socket.on('data', data => { response += data; if (response.includes('\r\n\r\n')) done(); });
    socket.on('error', done);
    socket.on('timeout', () => done(new Error('RTSP response timed out')));
  });
}

async function availableBasePort() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const base = 20000 + Math.floor(Math.random() * 30000);
    const servers = [net.createServer(), net.createServer()];
    try {
      const results = await Promise.allSettled(servers.map((server, index) => new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(base + index, '127.0.0.1', resolve);
      })));
      if (results.some(result => result.status === 'rejected')) continue;
      return base;
    } catch {
      // Another process occupies this pair; use a new pair.
    } finally {
      for (const server of servers) if (server.listening) await new Promise(resolve => server.close(resolve));
    }
  }
  throw new Error('Could not reserve a local RTSP port pair');
}

async function main() {
  assert.equal(process.platform, 'win32', 'Native bundle smoke test must run on Windows');
  const manifest = JSON.parse(fs.readFileSync(path.join(runtimeRoot, 'manifest.json'), 'utf8'));
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-euy-native-smoke-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PATH|GST.*|GSTREAMER.*)$/i.test(key)));
  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  env.PATH = [path.join(runtimeRoot, 'bin'), path.join(systemRoot, 'System32'), systemRoot].join(path.delimiter);
  env.GST_PLUGIN_PATH_1_0 = path.join(runtimeRoot, manifest.gstreamer.pluginPath);
  env.GST_PLUGIN_SYSTEM_PATH_1_0 = env.GST_PLUGIN_PATH_1_0;
  env.GST_PLUGIN_SCANNER_1_0 = path.join(runtimeRoot, manifest.gstreamer.pluginScanner);
  env.GST_REGISTRY_1_0 = path.join(temporary, 'gstreamer-registry.bin');
  env.GST_DEBUG = '1';
  const engine = path.join(runtimeRoot, manifest.executable);
  const inspect = path.join(runtimeRoot, 'bin/gst-inspect-1.0.exe');
  const launch = path.join(runtimeRoot, 'bin/gst-launch-1.0.exe');
  const config = path.join(temporary, 'empty-uxplayrc');
  fs.writeFileSync(config, '');
  try {
    assert.match(await run(engine, ['-rc', config, '-v'], env, temporary), /UxPlay version/);
    for (const element of ['appsrc', 'queue', 'h264parse', 'rtph264pay', 'rtpL16pay', 'udpsink', 'audioconvert', 'audioresample', 'volume', 'avdec_aac', 'avdec_alac', 'avdec_h264', 'decodebin', 'filesrc', 'fakesink', 'audiotestsrc', 'qtdemux']) {
      await run(inspect, ['--exists', element], env, temporary);
    }
    console.log('Native engine and required GStreamer elements load with a clean PATH.');

    const video = await udpEndpoint();
    const audio = await udpEndpoint();
    const fixture = path.join(temporary, 'synthetic-red-64x64.h264');
    // Three original 64x64 red frames, generated with ffmpeg/libx264 baseline;
    // SEI removed. No external copyrighted media is embedded in this fixture.
    fs.writeFileSync(fixture, Buffer.from(fixtureBase64, 'base64'));
    const fixtureLocation = `location="${fixture.replace(/\\/g, '/')}"`;
    await run(launch, ['-q', 'filesrc', fixtureLocation, '!', 'h264parse', '!', 'avdec_h264', '!', 'fakesink'], env, temporary);
    for (const [codec, fixtureData] of Object.entries(audioFixtures)) {
      const audioFixture = path.join(temporary, fixtureData.filename);
      fs.writeFileSync(audioFixture, Buffer.from(fixtureData.base64, 'base64'));
      const audioLocation = `location="${audioFixture.replace(/\\/g, '/')}"`;
      await run(launch, ['-q', 'filesrc', audioLocation, '!', 'qtdemux', '!', `avdec_${codec}`, '!', 'audioconvert', '!', 'fakesink'], env, temporary);
    }
    console.log('Minimal FFmpeg decodes original H.264, AAC and ALAC fixtures.');
    await run(launch, ['-q', 'filesrc', fixtureLocation, '!', 'h264parse', '!', 'rtph264pay', 'pt=96', 'config-interval=-1', 'aggregate-mode=none', '!', 'udpsink', 'host=127.0.0.1', `port=${video.port}`, 'sync=false'], env, temporary);
    await run(launch, ['-q', 'audiotestsrc', 'num-buffers=4', 'wave=sine', '!', 'audioconvert', '!', 'audioresample', '!', 'audio/x-raw,format=S16BE,rate=44100,channels=2', '!', 'rtpL16pay', 'pt=97', '!', 'udpsink', 'host=127.0.0.1', `port=${audio.port}`, 'sync=false'], env, temporary);
    await delay(100);
    assert(video.packets.length > 0, 'Video RTP reached the loopback socket');
    const videoTypes = video.packets.map(packet => rtpPayload(packet, 96)[0] & 31);
    assert(videoTypes.includes(7) && videoTypes.includes(8) && videoTypes.includes(5), 'RTP contains H.264 SPS, PPS and an IDR frame');
    assert(audio.packets.length > 0, 'Audio RTP reached the loopback socket');
    const audioPayloads = audio.packets.map(packet => rtpPayload(packet, 97));
    assert(audioPayloads.every(payload => payload.length % 4 === 0), 'L16 stereo samples are aligned');
    assert(audioPayloads.some(payload => payload.some(byte => byte !== 0)), 'L16 audio is not empty/silent');
    console.log(`Headless media smoke: ${video.packets.length} H.264 RTP packets and ${audio.packets.length} L16 RTP packets received.`);

    const base = await availableBasePort();
    const child = childProcess(engine, [
      '-rc', config, '-n', 'MirrorEuy-Native-CI', '-nh', '-p', String(base),
      '-s', '1280x720@60', '-fps', '60', '-pw', '123456',
      '-vrtp', `config-interval=1 aggregate-mode=none pt=96 ! udpsink host=127.0.0.1 port=${video.port} sync=false`,
      '-artp', `pt=97 ! udpsink host=127.0.0.1 port=${audio.port} sync=false`,
    ], env, temporary);
    // -p N assigns N to mirroring and N+1 to the RTSP control server.
    const deadline = Date.now() + 15000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.launchError) throw new Error(`Native receiver exited during startup\n${child.output}`);
      try {
        const response = await rtspOptions(base + 1);
        assert.match(response, /^RTSP\/1\.0 200 /);
        ready = true;
        break;
      } catch { await delay(200); }
    }
    assert(ready, `Receiver failed to answer RTSP OPTIONS\n${child.output}`);
    await delay(300);
    assert.equal(child.exitCode, null, `Receiver exited after RTSP startup\n${child.output}`);
    child.kill();
    let stopTimer;
    await Promise.race([child.closed, new Promise((_, reject) => { stopTimer = setTimeout(() => reject(new Error('Native receiver did not stop')), 5000); })]);
    clearTimeout(stopTimer);
    await assert.rejects(rtspOptions(base + 1), 'Receiver RTSP port must close after stop');
    console.log('Bundled UxPlay starts with RTP outputs, answers RTSP, and releases its port after stop.');
    console.log('Native smoke passed. Physical iPhone pairing/video/audio still require device validation.');
  } finally {
    const pendingChildren = [...children];
    for (const child of pendingChildren) child.kill();
    await Promise.all(pendingChildren.map(child => child.closed));
    for (const socket of sockets) socket.close();
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
  }
}

main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
