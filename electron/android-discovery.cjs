'use strict';

const WebSocket = require('ws');

/** A TCP listener alone does not identify a Mirror Euy sender. */
function parseAndroidInfo(message) {
  let info;
  try { info = JSON.parse(String(message)); } catch { return null; }
  if (!info || info.type !== 'info' || info.codec !== 'h264') return null;
  if (info.app !== undefined && info.app !== 'mirror-euy') return null;
  if (info.platform !== undefined && info.platform !== 'android') return null;
  if (![info.width, info.height].every(value => Number.isInteger(value) && value >= 16 && value <= 8192)) return null;
  if (typeof info.device !== 'string' || !info.device.trim()) return null;
  const name = info.device.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 100);
  if (!name) return null;
  return { name,
    protocolVersion: info.protocolVersion === 2 ? 2 : 1 };
}

function identifyAndroidReceiver(host, port = 8888, { timeoutMs = 900 } = {}) {
  return new Promise(resolve => {
    let socket;
    let settled = false;
    let timer;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.terminate();
      resolve(result);
    };
    try {
      socket = new WebSocket(`ws://${host}:${port}`, {
        handshakeTimeout: timeoutMs, maxPayload: 16 * 1024, perMessageDeflate: false,
      });
      timer = setTimeout(() => finish(null), timeoutMs);
      socket.on('message', (data, binary) => {
        if (binary) return;
        finish(parseAndroidInfo(data));
      });
      socket.on('error', () => finish(null));
      socket.on('close', () => finish(null));
    } catch { finish(null); }
  });
}

module.exports = { parseAndroidInfo, identifyAndroidReceiver };
