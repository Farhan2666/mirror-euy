const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { WebSocketServer } = require('ws');
const { parseAndroidInfo, identifyAndroidReceiver } = require('../electron/android-discovery.cjs');

const info = { type: 'info', codec: 'h264', width: 720, height: 1600, device: 'Test Android' };

test('discovery recognizes legacy and v2 senders but rejects unrelated port services', () => {
  assert.deepEqual(parseAndroidInfo(JSON.stringify(info)), { name: 'Test Android', protocolVersion: 1 });
  assert.equal(parseAndroidInfo(JSON.stringify({ ...info, app: 'mirror-euy', platform: 'android', protocolVersion: 2 })).protocolVersion, 2);
  for (const data of [{ ...info, app: 'another-app' }, { ...info, platform: 'ios' },
    { ...info, width: -1 }, { ...info, height: 1e20 }, { type: 'welcome' }, null]) {
    assert.equal(parseAndroidInfo(JSON.stringify(data)), null);
  }
  assert.equal(parseAndroidInfo('not json'), null);
});

test('real WebSocket discovery reads identity and closes its temporary viewer connection', async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { for (const socket of server.clients) socket.terminate(); server.close(resolve); }));
  let close;
  server.on('connection', socket => {
    close = once(socket, 'close');
    socket.send(JSON.stringify(info));
  });
  const result = await identifyAndroidReceiver('127.0.0.1', server.address().port);
  assert.equal(result.name, 'Test Android');
  await close;
  assert.equal(server.clients.size, 0);
});

test('a listening WebSocket that never identifies itself is not a ready Android device', async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { for (const socket of server.clients) socket.terminate(); server.close(resolve); }));
  assert.equal(await identifyAndroidReceiver('127.0.0.1', server.address().port, { timeoutMs: 100 }), null);
});
