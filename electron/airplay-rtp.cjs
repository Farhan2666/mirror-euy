'use strict';

// UxPlay's local RTP output uses RFC 3550, RFC 6184 non-interleaved H.264,
// and RFC 3551 L16 audio. Keep this parser independent of Electron and sockets.
const ANNEX_B_START_CODE = Buffer.from([0, 0, 0, 1]);
const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;

/** Return an RTP packet view, or null for an invalid/empty packet. */
function parseRtpPacket(input) {
  if (!(input instanceof Uint8Array)) return null;
  const packet = Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (packet.length < 12 || packet[0] >>> 6 !== 2) return null;

  const hasPadding = (packet[0] & 0x20) !== 0;
  const hasExtension = (packet[0] & 0x10) !== 0;
  const csrcCount = packet[0] & 0x0f;
  let offset = 12 + csrcCount * 4;
  if (offset > packet.length) return null;

  if (hasExtension) {
    if (offset + 4 > packet.length) return null;
    // The extension length counts 32-bit words, excluding its 4-byte header.
    const extensionWords = packet.readUInt16BE(offset + 2);
    offset += 4 + extensionWords * 4;
    if (offset > packet.length) return null;
  }

  let payloadEnd = packet.length;
  if (hasPadding) {
    const paddingLength = packet[packet.length - 1];
    if (paddingLength === 0 || paddingLength > packet.length - offset) return null;
    payloadEnd -= paddingLength;
  }
  if (payloadEnd <= offset) return null;

  return {
    marker: (packet[1] & 0x80) !== 0,
    payloadType: packet[1] & 0x7f,
    sequence: packet.readUInt16BE(2),
    timestamp: packet.readUInt32BE(4),
    ssrc: packet.readUInt32BE(8),
    payload: packet.subarray(offset, payloadEnd),
  };
}

function positiveInteger(value, fallback, name) {
  const result = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(result) || result < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return result;
}

function validNal(nal, maxParameterSetBytes) {
  if (!nal.length || (nal[0] & 0x80) !== 0) return false;
  const type = nal[0] & 0x1f;
  if (type < 1 || type > 23) return false;
  // Validate framing and the fields we read, rather than claiming to validate
  // the entire H.264 bitstream. A slice must contain more than its NAL header.
  if (type <= 5 && nal.length < 2) return false;
  if (type === 7 && (nal.length < 4 || nal.length > maxParameterSetBytes)) return false;
  if (type === 8 && (nal.length < 2 || nal.length > maxParameterSetBytes)) return false;
  return true;
}

/**
 * Bounded, in-order H.264 depacketizer for the local UxPlay UDP stream.
 *
 * onFrame({ data, timestamp, keyframe, codec }) receives one complete Annex-B
 * access unit. timestamp is the unsigned, wrapping 90 kHz RTP timestamp;
 * codec is an avc1 profile/compatibility/level string, or null before an SPS.
 * onDiscontinuity({ reason, ssrc, timestamp, sequence }) lets the consumer
 * reset its decoder. There is no reorder buffer: late/duplicate packets are
 * ignored, and loss discards the affected timestamp and waits for another IDR.
 */
class H264Depacketizer {
  constructor(options = {}) {
    if (typeof options.onFrame !== 'function') throw new TypeError('onFrame is required');
    this.onFrame = options.onFrame;
    this.onDiscontinuity = typeof options.onDiscontinuity === 'function'
      ? options.onDiscontinuity : () => {};
    this.payloadType = options.payloadType === undefined ? 96 : options.payloadType;
    if (!Number.isInteger(this.payloadType) || this.payloadType < 0 || this.payloadType > 127) {
      throw new RangeError('payloadType must be an RTP payload type');
    }
    this.maxFrameBytes = positiveInteger(options.maxFrameBytes, DEFAULT_MAX_FRAME_BYTES, 'maxFrameBytes');
    this.maxNalUnits = positiveInteger(options.maxNalUnits, 1024, 'maxNalUnits');
    this.maxPacketsPerFrame = positiveInteger(options.maxPacketsPerFrame, 8192, 'maxPacketsPerFrame');
    this.maxParameterSetBytes = positiveInteger(
      options.maxParameterSetBytes, Math.min(64 * 1024, this.maxFrameBytes), 'maxParameterSetBytes',
    );
    this.reset();
  }

  reset() {
    this._ssrc = null;
    this._expectedSequence = null;
    this._frame = null;
    this._fragment = null;
    this._blockedTimestamp = null;
    this._completedTimestamp = null;
    this._waitingForKeyframe = true;
    this._sps = null;
    this._pps = null;
    this._codec = null;
  }

  get bufferedBytes() {
    return (this._frame?.bytes || 0) + (this._fragment ? this._fragment.bytes + 4 : 0);
  }

  get waitingForKeyframe() {
    return this._waitingForKeyframe;
  }

  _discardAccessUnit() {
    this._frame = null;
    this._fragment = null;
  }

  _invalidate(reason, packet, blockedTimestamp = packet?.timestamp ?? this._frame?.timestamp ?? null) {
    this._discardAccessUnit();
    this._waitingForKeyframe = true;
    this._blockedTimestamp = blockedTimestamp;
    this.onDiscontinuity({
      reason,
      ssrc: this._ssrc,
      timestamp: packet?.timestamp ?? blockedTimestamp,
      sequence: packet?.sequence ?? null,
    });
  }

  _appendNal(nal, alreadyOwned = false) {
    const frame = this._frame;
    const type = nal[0] & 0x1f;
    const owned = alreadyOwned ? nal : Buffer.from(nal);
    frame.nals.push(owned);
    frame.bytes += owned.length + 4;
    if (type >= 1 && type <= 5) frame.hasVcl = true;
    if (type === 5) frame.keyframe = true;
    if (type === 7) {
      this._sps = Buffer.from(owned);
      this._codec = `avc1.${owned.subarray(1, 4).toString('hex').toUpperCase()}`;
      frame.hasSps = true;
    } else if (type === 8) {
      this._pps = Buffer.from(owned);
      frame.hasPps = true;
    }
  }

  _consumePayload(packet) {
    const payload = packet.payload;
    const type = payload[0] & 0x1f;
    const frame = this._frame;
    if ((payload[0] & 0x80) !== 0) {
      this._invalidate('invalid-nal', packet);
      return false;
    }

    if (type >= 1 && type <= 23 || type === 24) {
      if (this._fragment) {
        this._invalidate('unfinished-fragment', packet);
        return false;
      }
      const nals = [];
      if (type === 24) {
        // Validate the complete STAP-A before accepting any of its NAL units.
        let offset = 1;
        while (offset < payload.length) {
          if (offset + 2 > payload.length) {
            this._invalidate('invalid-stap-a', packet);
            return false;
          }
          const size = payload.readUInt16BE(offset);
          offset += 2;
          if (size === 0 || offset + size > payload.length || nals.length >= this.maxNalUnits) {
            this._invalidate('invalid-stap-a', packet);
            return false;
          }
          nals.push(payload.subarray(offset, offset + size));
          offset += size;
        }
      } else {
        nals.push(payload);
      }
      if (nals.length === 0 || nals.some((nal) => !validNal(nal, this.maxParameterSetBytes))) {
        this._invalidate('invalid-nal', packet);
        return false;
      }
      const additionalBytes = nals.reduce((sum, nal) => sum + nal.length + 4, 0);
      if (frame.bytes + additionalBytes > this.maxFrameBytes || frame.nals.length + nals.length > this.maxNalUnits) {
        this._invalidate('frame-limit', packet);
        return false;
      }
      for (const nal of nals) this._appendNal(nal);
      return true;
    }

    if (type !== 28 || payload.length < 2) {
      this._invalidate('unsupported-or-invalid-payload', packet);
      return false;
    }

    const fuHeader = payload[1];
    const start = (fuHeader & 0x80) !== 0;
    const end = (fuHeader & 0x40) !== 0;
    const nalType = fuHeader & 0x1f;
    const nalHeader = (payload[0] & 0xe0) | nalType;
    // RFC 6184 permits empty FU payloads and requires receivers to ignore R.
    if (start && end || nalType < 1 || nalType > 23 || packet.marker && !end) {
      this._invalidate('invalid-fu-a', packet);
      return false;
    }
    if (start) {
      if (this._fragment) {
        this._invalidate('unfinished-fragment', packet);
        return false;
      }
      this._fragment = { header: nalHeader, bytes: 1, chunks: [Buffer.from([nalHeader])] };
    } else if (!this._fragment || this._fragment.header !== nalHeader) {
      this._invalidate('orphan-or-mismatched-fragment', packet);
      return false;
    }

    const fragment = this._fragment;
    const fragmentPayload = payload.subarray(2);
    const newSize = fragment.bytes + fragmentPayload.length;
    if (frame.bytes + newSize + 4 > this.maxFrameBytes || frame.nals.length + 1 > this.maxNalUnits
      || (nalType === 7 || nalType === 8) && newSize > this.maxParameterSetBytes) {
      this._invalidate('frame-limit', packet);
      return false;
    }
    // Empty fragments don't allocate another chunk or grow retained memory.
    if (fragmentPayload.length) fragment.chunks.push(Buffer.from(fragmentPayload));
    fragment.bytes = newSize;
    if (end) {
      const nal = Buffer.concat(fragment.chunks, fragment.bytes);
      this._fragment = null;
      if (!validNal(nal, this.maxParameterSetBytes)) {
        this._invalidate('invalid-nal', packet);
        return false;
      }
      this._appendNal(nal, true);
    }
    return true;
  }

  _finishFrame(packet) {
    const frame = this._frame;
    if (this._fragment) {
      this._invalidate('unfinished-fragment', packet);
      return;
    }
    this._discardAccessUnit();
    // Parameter-set-only packets initialize the cache, not a decoder frame.
    if (!frame.hasVcl) return;
    this._completedTimestamp = frame.timestamp;
    if (this._waitingForKeyframe && !frame.keyframe) return;

    const prefix = [];
    if (frame.keyframe) {
      if (!frame.hasSps && this._sps) prefix.push(this._sps);
      if (!frame.hasPps && this._pps) prefix.push(this._pps);
    }
    const bytes = frame.bytes + prefix.reduce((sum, nal) => sum + nal.length + 4, 0);
    if (bytes > this.maxFrameBytes) {
      this._invalidate('frame-limit', packet);
      return;
    }
    const chunks = [];
    // H.264 7.4.1.2.3 requires an AUD, when present, to remain the first
    // NAL of its access unit. Cached parameter sets belong after that AUD.
    const insertion = (frame.nals[0][0] & 0x1f) === 9 ? 1 : 0;
    const nals = [...frame.nals];
    for (const nal of prefix) {
      let index = insertion;
      // A missing PPS follows existing SPS and SPS extension NALs.
      if ((nal[0] & 0x1f) === 8) {
        while (index < nals.length && [7, 13].includes(nals[index][0] & 0x1f)) index++;
      }
      nals.splice(index, 0, nal);
    }
    for (const nal of nals) chunks.push(ANNEX_B_START_CODE, nal);
    this._waitingForKeyframe = false;
    this.onFrame({
      data: Buffer.concat(chunks, bytes),
      timestamp: frame.timestamp,
      keyframe: frame.keyframe,
      codec: this._codec,
    });
  }

  push(input) {
    const packet = parseRtpPacket(input);
    if (!packet) {
      this._invalidate('invalid-rtp', null);
      return false;
    }
    if (packet.payloadType !== this.payloadType) return false;

    if (this._ssrc !== packet.ssrc) {
      const previousSsrc = this._ssrc;
      this.reset();
      this._ssrc = packet.ssrc;
      if (previousSsrc !== null) {
        this.onDiscontinuity({ reason: 'ssrc-changed', ssrc: packet.ssrc, previousSsrc,
          timestamp: packet.timestamp, sequence: packet.sequence });
      }
    }

    if (this._expectedSequence !== null) {
      const distance = (packet.sequence - this._expectedSequence) & 0xffff;
      // A half-range modular comparison handles 65535 -> 0 without confusing
      // a duplicate or late packet with forward loss.
      if (distance >= 0x8000) return false;
      if (distance !== 0) this._invalidate('packet-loss', packet);
    }
    this._expectedSequence = (packet.sequence + 1) & 0xffff;

    if (this._blockedTimestamp !== null) {
      if (packet.timestamp === this._blockedTimestamp) return false;
      this._blockedTimestamp = null;
    }
    if (packet.timestamp === this._completedTimestamp) return false;
    if (this._frame && this._frame.timestamp !== packet.timestamp) {
      if (this._frame.hasVcl || this._fragment) {
        // Without a marker, the previous AU cannot be proved complete. The
        // new timestamp may recover immediately if it is a complete IDR.
        this._invalidate('missing-marker', packet, null);
      } else {
        this._discardAccessUnit();
      }
    }
    if (!this._frame) {
      this._frame = { timestamp: packet.timestamp, nals: [], bytes: 0, packets: 0,
        hasVcl: false, keyframe: false, hasSps: false, hasPps: false };
    }
    this._frame.packets++;
    if (this._frame.packets > this.maxPacketsPerFrame) {
      this._invalidate('packet-limit', packet);
      return false;
    }
    if (!this._consumePayload(packet)) return false;
    if (packet.marker) this._finishFrame(packet);
    return true;
  }
}

/** Convert RTP L16 network byte order to interleaved PCM16 little endian. */
function decodeL16Packet(input, options = {}) {
  const payloadType = options.payloadType === undefined ? 97 : options.payloadType;
  const channels = options.channels === undefined ? 2 : options.channels;
  if (!Number.isInteger(channels) || channels < 1 || channels > 32) return null;
  const packet = parseRtpPacket(input);
  if (!packet || packet.payloadType !== payloadType || packet.payload.length % (channels * 2) !== 0) return null;
  const data = Buffer.allocUnsafe(packet.payload.length);
  for (let i = 0; i < data.length; i += 2) {
    data[i] = packet.payload[i + 1];
    data[i + 1] = packet.payload[i];
  }
  return { data, timestamp: packet.timestamp, sequence: packet.sequence, ssrc: packet.ssrc };
}

module.exports = { parseRtpPacket, H264Depacketizer, decodeL16Packet };
