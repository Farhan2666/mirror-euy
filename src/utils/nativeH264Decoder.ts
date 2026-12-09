export interface H264AccessUnit {
  nals: Uint8Array[];
  key: boolean;
  hasPicture: boolean;
  sps?: Uint8Array;
  pps?: Uint8Array;
  codec?: string;
}

/** The relay supplies Annex-B access units, not AVCC length-prefixed samples. */
export function inspectH264AccessUnit(bytes: Uint8Array): H264AccessUnit {
  const starts: Array<{ prefix: number; payload: number }> = [];
  for (let i = 0; i + 2 < bytes.length;) {
    if (bytes[i] === 0 && bytes[i + 1] === 0) {
      const length = bytes[i + 2] === 1 ? 3 : bytes[i + 2] === 0 && bytes[i + 3] === 1 ? 4 : 0;
      if (length) {
        starts.push({ prefix: i, payload: i + length });
        i += length;
        continue;
      }
    }
    i++;
  }
  const nals = starts.map((start, i) => bytes.subarray(start.payload, starts[i + 1]?.prefix ?? bytes.length)).filter(nal => nal.length > 0);
  const sps = nals.find(nal => (nal[0] & 31) === 7);
  const pps = nals.find(nal => (nal[0] & 31) === 8);
  return {
    nals,
    key: nals.some(nal => (nal[0] & 31) === 5),
    hasPicture: nals.some(nal => (nal[0] & 31) >= 1 && (nal[0] & 31) <= 5),
    sps,
    pps,
    codec: sps && sps.length >= 4 ? `avc1.${Array.from(sps.subarray(1, 4), b => b.toString(16).padStart(2, '0')).join('')}` : undefined,
  };
}

function sameBytes(a: Uint8Array | null, b: Uint8Array): boolean {
  return !!a && a.length === b.length && a.every((value, index) => value === b[index]);
}

function withParameterSets(accessUnit: H264AccessUnit, sps: Uint8Array, pps: Uint8Array | null): Uint8Array {
  const nals = [...accessUnit.nals];
  // H.264 7.4.1.2.3 requires an AUD, when present, to be the first NAL.
  // Reuse in-band parameter sets; blindly prepending the cache puts them before
  // the AUD and turns an otherwise valid access unit into a malformed one.
  const delimiterIndex = nals.findIndex(nal => (nal[0] & 31) === 9);
  if (delimiterIndex > 0) nals.unshift(...nals.splice(delimiterIndex, 1));
  const parameterStart = (nals[0]?.[0] & 31) === 9 ? 1 : 0;
  if (!accessUnit.sps) nals.splice(parameterStart, 0, sps);
  if (!accessUnit.pps && pps) {
    // Keep a cached PPS after any SPS (and its optional extension), before the
    // SEI/slice data that may reference it.
    let index = parameterStart;
    while (index < nals.length && [7, 13].includes(nals[index][0] & 31)) index++;
    nals.splice(index, 0, pps);
  }
  const output = new Uint8Array(nals.reduce((length, nal) => length + 4 + nal.length, 0));
  let offset = 0;
  for (const nal of nals) {
    output.set([0, 0, 0, 1], offset);
    offset += 4;
    output.set(nal, offset);
    offset += nal.length;
  }
  return output;
}

interface DecoderRuntime {
  Decoder: typeof VideoDecoder | undefined;
  Chunk: typeof EncodedVideoChunk | undefined;
  now: () => number;
}

interface DecoderCallbacks {
  output: (frame: VideoFrame) => void;
  error: (message: string) => void;
  waiting?: () => void;
  resync?: () => void;
}

/** Native decoding handles the Main/High profiles that an AirPlay sender can use. */
export class NativeH264Decoder {
  private readonly runtime: DecoderRuntime;
  private decoder: VideoDecoder | null = null;
  private config: VideoDecoderConfig | null = null;
  private sps: Uint8Array | null = null;
  private pps: Uint8Array | null = null;
  private pending: Array<{ bytes: Uint8Array; key: boolean }> = [];
  private pendingBytes = 0;
  private configuring = false;
  private waitingForKey = true;
  private disposed = false;
  private failed = false;
  private generation = 0;
  private timestamp = 0;
  private consecutiveErrors = 0;
  private readonly maxQueue = 6;
  // A newly connected viewer receives a complete cached GOP before live frames.
  // Preserve its first IDR while checking native codec support, then drain in order.
  private readonly maxPendingFrames = 128;
  private readonly maxPendingBytes = 5 * 1024 * 1024;

  constructor(private readonly callbacks: DecoderCallbacks, runtime?: DecoderRuntime) {
    this.runtime = runtime ?? {
      Decoder: typeof VideoDecoder === 'undefined' ? undefined : VideoDecoder,
      Chunk: typeof EncodedVideoChunk === 'undefined' ? undefined : EncodedVideoChunk,
      now: () => performance.now(),
    };
    if (!this.runtime.Decoder || !this.runtime.Chunk) {
      this.fail('Decoder video iPhone tidak tersedia. Gunakan aplikasi Mirror Euy desktop versi terbaru.');
    }
  }

  push(bytes: Uint8Array): void {
    if (this.disposed || this.failed) return;
    const accessUnit = inspectH264AccessUnit(bytes);
    if (!accessUnit.nals.length) return;

    if (accessUnit.pps) this.pps = new Uint8Array(accessUnit.pps);
    if (accessUnit.sps && accessUnit.codec && !sameBytes(this.sps, accessUnit.sps)) {
      this.sps = new Uint8Array(accessUnit.sps);
      this.configure(accessUnit.codec);
    }
    if (!accessUnit.hasPicture || !this.sps || !this.config) return;

    if (this.waitingForKey && !accessUnit.key) return;
    if (accessUnit.key) this.waitingForKey = false;
    const frame = {
      bytes: accessUnit.key ? withParameterSets(accessUnit, this.sps, this.pps) : new Uint8Array(bytes),
      key: accessUnit.key,
    };

    if (this.pending.length >= this.maxPendingFrames || this.pendingBytes + frame.bytes.length > this.maxPendingBytes) {
      this.resynchronize();
      return;
    }
    this.pending.push(frame);
    this.pendingBytes += frame.bytes.length;
    this.pump();
  }

  private configure(codec: string): void {
    const generation = ++this.generation;
    if (this.decoder?.state !== 'closed') this.decoder?.close();
    this.decoder = null;
    this.pending = [];
    this.pendingBytes = 0;
    this.waitingForKey = true;
    this.configuring = true;
    this.config = { codec, optimizeForLatency: true };
    const Decoder = this.runtime.Decoder!;
    void Decoder.isConfigSupported(this.config).then(support => {
      if (this.disposed || generation !== this.generation) return;
      if (!support.supported) {
        this.fail(`Format video iPhone (${codec}) belum didukung di PC ini. Perbarui Mirror Euy atau driver grafis, lalu sambungkan ulang.`);
        return;
      }
      this.createDecoder();
      this.configuring = false;
      this.pump();
    }).catch(error => {
      if (!this.disposed && generation === this.generation) {
        this.fail(`Decoder video iPhone gagal disiapkan: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  private createDecoder(): void {
    const Decoder = this.runtime.Decoder!;
    const generation = this.generation;
    let instance: VideoDecoder;
    instance = new Decoder({
      output: frame => {
        if (this.disposed || generation !== this.generation || this.decoder !== instance) {
          frame.close();
          return;
        }
        this.consecutiveErrors = 0;
        this.callbacks.output(frame);
      },
      error: () => {
        if (!this.disposed && generation === this.generation && this.decoder === instance) {
          this.decodeFailed();
        }
      },
    });
    this.decoder = instance;
    instance.ondequeue = () => {
      if (this.decoder === instance && !this.disposed) this.pump();
    };
    instance.configure(this.config!);
  }

  private pump(): void {
    if (this.configuring || this.disposed || this.failed || this.decoder?.state !== 'configured') return;
    while (this.pending.length && this.decoder?.state === 'configured' && this.decoder.decodeQueueSize < this.maxQueue) {
      const frame = this.pending.shift()!;
      this.pendingBytes -= frame.bytes.length;
      this.decode(frame);
    }
  }

  private decode(frame: { bytes: Uint8Array; key: boolean }): void {
    if (!this.decoder || this.decoder.state !== 'configured' || this.failed) return;
    if (this.waitingForKey && !frame.key) return;
    try {
      this.timestamp = Math.max(this.timestamp + 1, Math.round(this.runtime.now() * 1000));
      const Chunk = this.runtime.Chunk!;
      this.decoder.decode(new Chunk({
        type: frame.key ? 'key' : 'delta',
        timestamp: this.timestamp,
        data: new Uint8Array(frame.bytes),
      }));
    } catch {
      this.decodeFailed();
    }
  }

  private decodeFailed(): void {
    this.consecutiveErrors++;
    if (this.consecutiveErrors >= 3) {
      this.fail('Video iPhone tidak dapat didekode di PC ini. Perbarui Mirror Euy atau driver grafis, lalu sambungkan ulang.');
    } else {
      this.resynchronize();
    }
  }

  private resynchronize(notifyRelay = true): void {
    if (this.disposed || this.failed) return;
    this.waitingForKey = true;
    this.pending = [];
    this.pendingBytes = 0;
    try {
      if (this.decoder?.state !== 'closed') this.decoder?.close();
      this.decoder = null;
      if (this.config && !this.configuring) this.createDecoder();
      this.callbacks.waiting?.();
      if (notifyRelay) this.callbacks.resync?.();
    } catch (error) {
      this.fail(`Decoder iPhone terhenti: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  reset(): void {
    this.resynchronize(false);
  }

  private fail(message: string): void {
    this.failed = true;
    this.configuring = false;
    this.pending = [];
    this.pendingBytes = 0;
    if (this.decoder?.state !== 'closed') this.decoder?.close();
    this.decoder = null;
    this.callbacks.error(message);
  }

  close(): void {
    this.disposed = true;
    ++this.generation;
    this.pending = [];
    this.pendingBytes = 0;
    if (this.decoder?.state !== 'closed') this.decoder?.close();
    this.decoder = null;
  }
}
