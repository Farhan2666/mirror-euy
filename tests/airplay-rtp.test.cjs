'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRtpPacket, H264Depacketizer, decodeL16Packet } = require('../electron/airplay-rtp.cjs');

const SPS = Buffer.from([0x67, 0x42, 0xe0, 0x1f, 0x80]);
const PPS = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
const IDR = Buffer.from([0x65, 0x88, 0x84, 0x21]);
const DELTA = Buffer.from([0x41, 0x9a, 0x22]);

function rtp(payload, options = {}) {
  const { sequence = 1, timestamp = 90000, ssrc = 1234, marker = true,
    payloadType = 96, csrc = [], extension = null, padding = 0 } = options;
  const body = Buffer.from(payload);
  const extensionBytes = extension ? 4 + extension.length : 0;
  const header = Buffer.alloc(12 + csrc.length * 4 + extensionBytes);
  header[0] = 0x80 | csrc.length | (extension ? 0x10 : 0) | (padding ? 0x20 : 0);
  header[1] = payloadType | (marker ? 0x80 : 0);
  header.writeUInt16BE(sequence, 2);
  header.writeUInt32BE(timestamp, 4);
  header.writeUInt32BE(ssrc, 8);
  csrc.forEach((id, index) => header.writeUInt32BE(id, 12 + index * 4));
  if (extension) {
    const offset = 12 + csrc.length * 4;
    header.writeUInt16BE(0xbede, offset);
    header.writeUInt16BE(extension.length / 4, offset + 2);
    extension.copy(header, offset + 4);
  }
  const tail = Buffer.alloc(padding);
  if (padding) tail[padding - 1] = padding;
  return Buffer.concat([header, body, tail]);
}

function stap(...nals) {
  const chunks = [Buffer.from([0x78])];
  for (const nal of nals) {
    const size = Buffer.alloc(2);
    size.writeUInt16BE(nal.length);
    chunks.push(size, nal);
  }
  return Buffer.concat(chunks);
}

function fu(nalHeader, bytes, { start = false, end = false, reserved = false } = {}) {
  return Buffer.from([(nalHeader & 0xe0) | 28,
    (start ? 0x80 : 0) | (end ? 0x40 : 0) | (reserved ? 0x20 : 0) | (nalHeader & 0x1f), ...bytes]);
}

function annex(...nals) {
  return Buffer.concat(nals.flatMap((nal) => [Buffer.from([0, 0, 0, 1]), nal]));
}

function receiver(options = {}) {
  const frames = [];
  const discontinuities = [];
  const depacketizer = new H264Depacketizer({
    ...options,
    onFrame: (frame) => frames.push(frame),
    onDiscontinuity: (event) => discontinuities.push(event),
  });
  return { depacketizer, frames, discontinuities };
}

test('RTP v2 fields retain unsigned timestamps and payload types', () => {
  const packet = parseRtpPacket(rtp(IDR, { sequence: 65535, timestamp: 0xf1234567,
    ssrc: 0xfedcba98, payloadType: 127 }));
  assert.deepEqual(packet, { marker: true, payloadType: 127, sequence: 65535,
    timestamp: 0xf1234567, ssrc: 0xfedcba98, payload: IDR });
});

test('RTP skips CSRCs, extension words and padding without changing payload', () => {
  const bytes = rtp(IDR, { csrc: [42, 99], extension: Buffer.from('12345678'), padding: 4 });
  assert.deepEqual(parseRtpPacket(bytes).payload, IDR);
  const wrapper = Buffer.concat([Buffer.alloc(7), bytes, Buffer.alloc(9)]);
  const view = new Uint8Array(wrapper.buffer, wrapper.byteOffset + 7, bytes.length);
  assert.deepEqual(parseRtpPacket(view).payload, IDR);
  assert.deepEqual(parseRtpPacket(rtp(IDR, { extension: Buffer.alloc(0) })).payload, IDR);
});

test('RTP rejects truncated headers, invalid version, extensions, padding and empty payloads', () => {
  const version = rtp(IDR); version[0] = 0x40;
  const csrc = rtp(IDR); csrc[0] = 0x8f;
  const missingExtension = rtp([1]); missingExtension[0] |= 0x10;
  const excessiveExtension = rtp([0, 0, 0xff, 0xff, 0x65]); excessiveExtension[0] |= 0x10;
  const zeroPadding = rtp([0x65, 1, 0]); zeroPadding[0] |= 0x20;
  const excessivePadding = rtp([0x65, 1, 20]); excessivePadding[0] |= 0x20;
  const onlyPadding = rtp([], { padding: 4 });
  for (const bytes of [null, 'RTP', [], new ArrayBuffer(12), Buffer.alloc(0), Buffer.alloc(11),
    version, csrc, missingExtension, excessiveExtension, zeroPadding, excessivePadding, onlyPadding, rtp([])]) {
    assert.equal(parseRtpPacket(bytes), null);
  }
});

test('H.264 begins with a complete IDR then delivers delta access units', () => {
  const { depacketizer, frames } = receiver();
  depacketizer.push(rtp(DELTA, { sequence: 1, timestamp: 1 }));
  assert.equal(frames.length, 0);
  depacketizer.push(rtp(IDR, { sequence: 2, timestamp: 2 }));
  depacketizer.push(rtp(DELTA, { sequence: 3, timestamp: 3 }));
  assert.deepEqual(frames, [
    { data: annex(IDR), timestamp: 2, keyframe: true, codec: null },
    { data: annex(DELTA), timestamp: 3, keyframe: false, codec: null },
  ]);
  assert.equal(depacketizer.bufferedBytes, 0);
  assert.equal(depacketizer.waitingForKeyframe, false);
});

test('SPS/PPS are cached, identify avc1, and are included in later IDRs', () => {
  const { depacketizer, frames } = receiver();
  depacketizer.push(rtp(SPS, { sequence: 1, timestamp: 1 }));
  depacketizer.push(rtp(PPS, { sequence: 2, timestamp: 1 }));
  assert.equal(frames.length, 0);
  depacketizer.push(rtp(IDR, { sequence: 3, timestamp: 1 }));
  assert.deepEqual(frames[0], { data: annex(SPS, PPS, IDR), timestamp: 1,
    keyframe: true, codec: 'avc1.42E01F' });
  depacketizer.push(rtp(DELTA, { sequence: 4, timestamp: 2 }));
  assert.deepEqual(frames[1].data, annex(DELTA));
});

test('multiple NAL packets with one timestamp and final marker form one access unit', () => {
  const { depacketizer, frames } = receiver();
  const secondSlice = Buffer.from([0x65, 0x42]);
  [SPS, PPS, IDR, secondSlice].forEach((nal, index) => {
    depacketizer.push(rtp(nal, { sequence: index + 1, marker: index === 3 }));
    assert.equal(frames.length, index === 3 ? 1 : 0);
  });
  assert.deepEqual(frames[0].data, annex(SPS, PPS, IDR, secondSlice));
  // A later duplicate/extra packet cannot emit the same access unit twice.
  depacketizer.push(rtp(IDR, { sequence: 5 }));
  assert.equal(frames.length, 1);
});

test('STAP-A handles parameter sets and IDR in their original order', () => {
  const { depacketizer, frames } = receiver();
  depacketizer.push(rtp(stap(SPS, PPS, IDR)));
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].data, annex(SPS, PPS, IDR));
  assert.equal(frames[0].codec, 'avc1.42E01F');
});

test('cached parameter sets follow the leading AUD and do not duplicate sets already in the access unit', () => {
  const { depacketizer, frames } = receiver();
  const aud = Buffer.from([0x09, 0xf0]);
  const sei = Buffer.from([0x06, 0x80]);
  depacketizer.push(rtp(stap(SPS, PPS, IDR), { sequence: 1, timestamp: 1 }));
  depacketizer.push(rtp(stap(aud, sei, IDR), { sequence: 2, timestamp: 2 }));
  assert.deepEqual(frames[1].data, annex(aud, SPS, PPS, sei, IDR));
  depacketizer.push(rtp(stap(aud, SPS, PPS, IDR), { sequence: 3, timestamp: 3 }));
  assert.deepEqual(frames[2].data, annex(aud, SPS, PPS, IDR));
  depacketizer.push(rtp(stap(aud, SPS, IDR), { sequence: 4, timestamp: 4 }));
  assert.deepEqual(frames[3].data, annex(aud, SPS, PPS, IDR));
  const spsExtension = Buffer.from([0x6d, 0x80]);
  depacketizer.push(rtp(stap(aud, SPS, spsExtension, sei, IDR), { sequence: 5, timestamp: 5 }));
  assert.deepEqual(frames[4].data, annex(aud, SPS, spsExtension, PPS, sei, IDR));
});

test('STAP-A validation is atomic and rejects nested, zero-length and truncated units', () => {
  const malformed = [
    Buffer.from([0x78]),
    Buffer.from([0x78, 0]),
    Buffer.from([0x78, 0, 0]),
    Buffer.from([0x78, 0, 5, 0x65, 1]),
    stap(Buffer.from([0x78, 1])),
    Buffer.concat([stap(SPS), Buffer.from([0, 9, 0x68])]),
  ];
  for (const payload of malformed) {
    const { depacketizer, frames, discontinuities } = receiver();
    assert.equal(depacketizer.push(rtp(payload, { sequence: 1, timestamp: 1 })), false);
    depacketizer.push(rtp(IDR, { sequence: 2, timestamp: 2 }));
    assert.equal(frames.length, 1);
    assert.equal(frames[0].codec, null);
    assert.deepEqual(frames[0].data, annex(IDR));
    assert.equal(discontinuities.length, 1);
  }
});

test('FU-A only delivers after a complete contiguous NAL and final access-unit marker', () => {
  const { depacketizer, frames } = receiver();
  depacketizer.push(rtp(fu(0x65, [0x88], { start: true }), { sequence: 1, marker: false }));
  depacketizer.push(rtp(fu(0x65, [0x84]), { sequence: 2, marker: false }));
  assert.equal(frames.length, 0);
  depacketizer.push(rtp(fu(0x65, [0x21], { end: true }), { sequence: 3, marker: false }));
  assert.equal(frames.length, 0);
  const sei = Buffer.from([0x06, 0x80]);
  depacketizer.push(rtp(sei, { sequence: 4 }));
  assert.deepEqual(frames[0].data, annex(IDR, sei));
});

test('FU-A permits empty fragment payloads and ignores the reserved bit per RFC 6184', () => {
  const { depacketizer, frames } = receiver();
  depacketizer.push(rtp(fu(0x65, [], { start: true }), { sequence: 1, marker: false }));
  depacketizer.push(rtp(fu(0x65, [0x88, 0x84, 0x21], { reserved: true }), { sequence: 2, marker: false }));
  depacketizer.push(rtp(fu(0x65, [], { end: true }), { sequence: 3 }));
  assert.deepEqual(frames[0].data, annex(IDR));
});

test('FU-A rejects orphan, mismatched, double-start and premature-marker fragments', () => {
  const cases = [
    [rtp(fu(0x65, [1], { end: true }))],
    [rtp(fu(0x65, [1], { start: true, end: true }))],
    [rtp(fu(0x65, [1], { start: true }))],
    [rtp(fu(0x65, [1], { start: true }), { sequence: 1, marker: false }),
      rtp(fu(0x45, [2], { end: true }), { sequence: 2 })],
    [rtp(fu(0x65, [1], { start: true }), { sequence: 1, marker: false }),
      rtp(fu(0x65, [2], { start: true }), { sequence: 2, marker: false })],
    [rtp(fu(0x65, [1], { start: true }), { sequence: 1, marker: false }),
      rtp(IDR, { sequence: 2 })],
    [rtp(Buffer.from([0x7c]))],
    [rtp(fu(0x78, [1], { start: true }), { marker: false })],
  ];
  for (const packets of cases) {
    const { depacketizer, frames } = receiver();
    packets.forEach((packet) => depacketizer.push(packet));
    assert.equal(frames.length, 0);
    assert.equal(depacketizer.bufferedBytes, 0);
    assert.equal(depacketizer.waitingForKeyframe, true);
  }
});

test('RTP sequence and timestamp wrap do not interrupt a valid stream', () => {
  const { depacketizer, frames, discontinuities } = receiver();
  depacketizer.push(rtp(fu(0x65, [0x88], { start: true }), { sequence: 65534, timestamp: 0xffffffff, marker: false }));
  depacketizer.push(rtp(fu(0x65, [0x84]), { sequence: 65535, timestamp: 0xffffffff, marker: false }));
  depacketizer.push(rtp(fu(0x65, [0x21], { end: true }), { sequence: 0, timestamp: 0xffffffff }));
  depacketizer.push(rtp(DELTA, { sequence: 1, timestamp: 0 }));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].timestamp, 0xffffffff);
  assert.equal(frames[1].timestamp, 0);
  assert.equal(discontinuities.length, 0);
});

test('duplicates and late packets do not corrupt a pending fragment', () => {
  const { depacketizer, frames, discontinuities } = receiver();
  const start = rtp(fu(0x65, [0x88], { start: true }), { sequence: 10, marker: false });
  depacketizer.push(start);
  assert.equal(depacketizer.push(start), false);
  assert.equal(depacketizer.push(rtp(DELTA, { sequence: 9, timestamp: 3 })), false);
  depacketizer.push(rtp(fu(0x65, [0x84, 0x21], { end: true }), { sequence: 11 }));
  assert.deepEqual(frames[0].data, annex(IDR));
  assert.equal(discontinuities.length, 0);
});

test('loss discards damaged fragments and subsequent deltas until a fresh complete IDR', () => {
  const { depacketizer, frames, discontinuities } = receiver();
  depacketizer.push(rtp(stap(SPS, PPS, IDR), { sequence: 1, timestamp: 1 }));
  depacketizer.push(rtp(fu(0x41, [1], { start: true }), { sequence: 2, timestamp: 2, marker: false }));
  depacketizer.push(rtp(fu(0x41, [3], { end: true }), { sequence: 4, timestamp: 2 }));
  depacketizer.push(rtp(DELTA, { sequence: 5, timestamp: 3 }));
  assert.equal(frames.length, 1);
  assert.equal(depacketizer.waitingForKeyframe, true);
  depacketizer.push(rtp(IDR, { sequence: 6, timestamp: 4 }));
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[1].data, annex(SPS, PPS, IDR));
  assert.equal(discontinuities[0].reason, 'packet-loss');
});

test('loss within a multi-slice IDR never emits only the remaining slices', () => {
  const { depacketizer, frames } = receiver();
  depacketizer.push(rtp(IDR, { sequence: 1, timestamp: 1, marker: false }));
  depacketizer.push(rtp(IDR, { sequence: 3, timestamp: 1 }));
  depacketizer.push(rtp(IDR, { sequence: 4, timestamp: 1 }));
  assert.equal(frames.length, 0);
  depacketizer.push(rtp(IDR, { sequence: 5, timestamp: 2 }));
  assert.equal(frames.length, 1);
});

test('a missing marker or unfinished FU is discarded at a timestamp boundary', () => {
  for (const partial of [IDR, fu(0x65, [0x88], { start: true })]) {
    const { depacketizer, frames, discontinuities } = receiver();
    depacketizer.push(rtp(partial, { sequence: 1, timestamp: 1, marker: false }));
    depacketizer.push(rtp(IDR, { sequence: 2, timestamp: 2 }));
    assert.equal(frames.length, 1);
    assert.equal(frames[0].timestamp, 2);
    assert.equal(discontinuities[0].reason, 'missing-marker');
  }
});

test('SSRC changes and explicit reset clear parameter caches and require a new IDR', () => {
  const { depacketizer, frames, discontinuities } = receiver();
  depacketizer.push(rtp(stap(SPS, PPS, IDR), { ssrc: 0, sequence: 1, timestamp: 1 }));
  depacketizer.push(rtp(DELTA, { ssrc: 99, sequence: 400, timestamp: 2 }));
  depacketizer.push(rtp(IDR, { ssrc: 99, sequence: 401, timestamp: 3 }));
  assert.equal(frames.length, 2);
  assert.equal(frames[1].codec, null);
  assert.deepEqual(frames[1].data, annex(IDR));
  assert.equal(discontinuities[0].reason, 'ssrc-changed');
  assert.equal(discontinuities[0].previousSsrc, 0);
  depacketizer.reset();
  depacketizer.push(rtp(DELTA, { sequence: 1, timestamp: 1 }));
  assert.equal(frames.length, 2);
  assert.equal(depacketizer.waitingForKeyframe, true);
});

test('frame byte limit releases oversized fragmented access units and allows recovery', () => {
  const { depacketizer, frames, discontinuities } = receiver({ maxFrameBytes: 32 });
  depacketizer.push(rtp(fu(0x65, Buffer.alloc(20), { start: true }), { sequence: 1, timestamp: 1, marker: false }));
  assert.equal(depacketizer.bufferedBytes, 25);
  depacketizer.push(rtp(fu(0x65, Buffer.alloc(20)), { sequence: 2, timestamp: 1, marker: false }));
  assert.equal(depacketizer.bufferedBytes, 0);
  depacketizer.push(rtp(fu(0x65, [1], { end: true }), { sequence: 3, timestamp: 1 }));
  assert.equal(frames.length, 0);
  depacketizer.push(rtp(IDR, { sequence: 4, timestamp: 2 }));
  assert.equal(frames.length, 1);
  assert.equal(discontinuities[0].reason, 'frame-limit');
});

test('NAL and packet count limits bound overhead even for tiny or empty fragments', () => {
  const manyNals = receiver({ maxNalUnits: 2 });
  const aud = Buffer.from([0x09, 0xf0]);
  for (let sequence = 1; sequence <= 3; sequence++) {
    manyNals.depacketizer.push(rtp(aud, { sequence, marker: false }));
  }
  assert.equal(manyNals.depacketizer.bufferedBytes, 0);
  assert.equal(manyNals.discontinuities[0].reason, 'frame-limit');

  const manyPackets = receiver({ maxPacketsPerFrame: 3 });
  for (let sequence = 1; sequence <= 4; sequence++) {
    manyPackets.depacketizer.push(rtp(fu(0x65, [], { start: sequence === 1 }), { sequence, marker: false }));
  }
  assert.equal(manyPackets.depacketizer.bufferedBytes, 0);
  assert.equal(manyPackets.discontinuities[0].reason, 'packet-limit');
});

test('cached parameter sets and final prefixed frames obey their size limits', () => {
  const limitedParameters = receiver({ maxParameterSetBytes: 4 });
  limitedParameters.depacketizer.push(rtp(SPS, { sequence: 1, timestamp: 1 }));
  limitedParameters.depacketizer.push(rtp(IDR, { sequence: 2, timestamp: 2 }));
  assert.equal(limitedParameters.frames[0].codec, null);

  const limitedFrame = receiver({ maxFrameBytes: 20 });
  limitedFrame.depacketizer.push(rtp(SPS, { sequence: 1, timestamp: 1 }));
  limitedFrame.depacketizer.push(rtp(PPS, { sequence: 2, timestamp: 2 }));
  limitedFrame.depacketizer.push(rtp(IDR, { sequence: 3, timestamp: 3 }));
  assert.equal(limitedFrame.frames.length, 0);
  assert.equal(limitedFrame.depacketizer.bufferedBytes, 0);
  assert.equal(limitedFrame.discontinuities[0].reason, 'frame-limit');
});

test('stored NALs and parameter sets own their bytes independently of received buffers', () => {
  const { depacketizer, frames } = receiver();
  const parameters = rtp(stap(SPS, PPS), { sequence: 1, timestamp: 1 });
  depacketizer.push(parameters);
  parameters.fill(0);
  const slice = rtp(IDR, { sequence: 2, timestamp: 2, marker: false });
  depacketizer.push(slice);
  slice.fill(0);
  depacketizer.push(rtp(Buffer.from([0x06, 0x80]), { sequence: 3, timestamp: 2 }));
  assert.deepEqual(frames[0].data, annex(SPS, PPS, IDR, Buffer.from([0x06, 0x80])));
});

test('unexpected payload types do not consume the video sequence space', () => {
  const { depacketizer, frames, discontinuities } = receiver();
  depacketizer.push(rtp(IDR, { sequence: 1, timestamp: 1 }));
  assert.equal(depacketizer.push(rtp(IDR, { sequence: 100, payloadType: 97 })), false);
  depacketizer.push(rtp(DELTA, { sequence: 2, timestamp: 2 }));
  assert.equal(frames.length, 2);
  assert.equal(discontinuities.length, 0);
});

test('malformed payloads never produce a frame and cannot retain stale fragments', () => {
  for (const payload of [[0x80, 1], [0x65], [0x67, 1, 2], [0x68], [0x60], [0x79, 1, 2]]) {
    const { depacketizer, frames } = receiver();
    assert.equal(depacketizer.push(rtp(payload)), false);
    assert.equal(frames.length, 0);
    assert.equal(depacketizer.bufferedBytes, 0);
  }
  const { depacketizer, frames } = receiver();
  depacketizer.push(rtp(fu(0x65, [1], { start: true }), { sequence: 1, marker: false }));
  depacketizer.push(Buffer.alloc(7));
  depacketizer.push(rtp(fu(0x65, [2], { end: true }), { sequence: 2 }));
  assert.equal(frames.length, 0);
  assert.equal(depacketizer.bufferedBytes, 0);
});

test('L16 converts signed stereo network-endian PCM without changing the source packet', () => {
  const payload = Buffer.from([0x00, 0x01, 0x80, 0x00, 0x7f, 0xff, 0xff, 0xff]);
  const bytes = rtp(payload, { payloadType: 97, timestamp: 0xffffffff, sequence: 65535,
    ssrc: 77, csrc: [9], extension: Buffer.alloc(4), padding: 4 });
  const original = Buffer.from(bytes);
  const result = decodeL16Packet(bytes);
  assert.deepEqual([0, 2, 4, 6].map((offset) => result.data.readInt16LE(offset)), [1, -32768, 32767, -1]);
  assert.equal(result.timestamp, 0xffffffff);
  assert.equal(result.sequence, 65535);
  assert.equal(result.ssrc, 77);
  assert.deepEqual(bytes, original);
  assert.deepEqual(decodeL16Packet(rtp([0, 2], { payloadType: 10 }), { payloadType: 10, channels: 1 }).data,
    Buffer.from([2, 0]));
});

test('L16 rejects unexpected payloads, incomplete sample frames and invalid channel counts', () => {
  assert.equal(decodeL16Packet(rtp([0, 1, 0, 2])), null);
  assert.equal(decodeL16Packet(rtp([0, 1, 0], { payloadType: 97 })), null);
  assert.equal(decodeL16Packet(rtp([0, 1], { payloadType: 97 })), null);
  assert.equal(decodeL16Packet(Buffer.alloc(10)), null);
  for (const channels of [0, -1, 1.5, 33, '2']) {
    assert.equal(decodeL16Packet(rtp([0, 1, 0, 2], { payloadType: 97 }), { channels }), null);
  }
});

test('invalid configuration fails early instead of disabling memory bounds', () => {
  assert.throws(() => new H264Depacketizer(), TypeError);
  for (const options of [{ maxFrameBytes: 0 }, { maxNalUnits: -1 }, { maxPacketsPerFrame: Infinity },
    { maxParameterSetBytes: 1.5 }, { payloadType: 128 }]) {
    assert.throws(() => new H264Depacketizer({ onFrame() {}, ...options }), RangeError);
  }
});

test('deterministic malformed datagrams do not throw or exceed configured buffered bytes', () => {
  const { depacketizer } = receiver({ maxFrameBytes: 128, maxNalUnits: 8, maxPacketsPerFrame: 8 });
  let state = 0x12345678;
  const next = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0; };
  for (let i = 0; i < 500; i++) {
    const bytes = Buffer.alloc(next() % 180);
    for (let j = 0; j < bytes.length; j++) bytes[j] = next() & 0xff;
    assert.doesNotThrow(() => depacketizer.push(bytes));
    assert.ok(depacketizer.bufferedBytes <= 128);
  }
});
