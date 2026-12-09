export type AndroidAudioStatus = 'stopped' | 'starting' | 'active' | 'permission_denied' | 'unsupported' | 'error';

export interface AndroidSenderStatus {
  status: 'stopped' | 'starting' | 'ready' | 'streaming' | 'error';
  serverStatus: 'stopped' | 'starting' | 'ready' | 'error';
  videoStatus: 'stopped' | 'starting' | 'active' | 'error';
  audioStatus: AndroidAudioStatus;
  audioMessage: string | null;
  error: string | null;
  preset: 'game' | 'balanced';
  fps: number;
  targetFps: number;
  bitrateBps: number;
  clients: number;
  droppedVideoFrames: number;
  droppedAudioPackets: number;
}

function cleanText(value: unknown): string | null {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 240) || null : null;
}

function isV2(value: Record<string, unknown>): boolean {
  return value.app === 'mirror-euy' && value.platform === 'android' && value.protocolVersion === 2;
}

/** Status is advisory; only an actually decoded picture makes the PC preview live. */
export function parseAndroidStatus(value: unknown): AndroidSenderStatus | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if (data.type !== 'status' || !isV2(data)) return null;
  const choices: Record<string, readonly string[]> = {
    status: ['stopped', 'starting', 'ready', 'streaming', 'error'],
    serverStatus: ['stopped', 'starting', 'ready', 'error'],
    videoStatus: ['stopped', 'starting', 'active', 'error'],
    audioStatus: ['stopped', 'starting', 'active', 'permission_denied', 'unsupported', 'error'],
    preset: ['game', 'balanced'],
  };
  for (const [key, allowed] of Object.entries(choices)) {
    if (typeof data[key] !== 'string' || !allowed.includes(data[key] as string)) return null;
  }
  for (const [key, maximum] of Object.entries({ fps: 240, targetFps: 240, bitrateBps: 100_000_000, clients: 1000, droppedVideoFrames: Number.MAX_SAFE_INTEGER, droppedAudioPackets: Number.MAX_SAFE_INTEGER })) {
    if (!Number.isSafeInteger(data[key]) || (data[key] as number) < 0 || (data[key] as number) > maximum) return null;
  }
  return {
    status: data.status as AndroidSenderStatus['status'],
    serverStatus: data.serverStatus as AndroidSenderStatus['serverStatus'],
    videoStatus: data.videoStatus as AndroidSenderStatus['videoStatus'],
    audioStatus: data.audioStatus as AndroidAudioStatus,
    preset: data.preset as 'game' | 'balanced',
    audioMessage: cleanText(data.audioMessage), error: cleanText(data.error),
    fps: data.fps as number, targetFps: data.targetFps as number,
    bitrateBps: data.bitrateBps as number, clients: data.clients as number,
    droppedVideoFrames: data.droppedVideoFrames as number,
    droppedAudioPackets: data.droppedAudioPackets as number,
  };
}

interface Clock {
  now(): number;
  setTimeout(callback: () => void, delay: number): unknown;
  clearTimeout(id: unknown): void;
}

interface ConnectionOptions {
  url: string;
  prepare?: () => Promise<void>;
  onState: (state: 'connecting' | 'waiting' | 'reconnecting' | 'error', message: string) => void;
  onOpen?: () => void;
  onData: (data: string | ArrayBuffer) => void;
  onSenderStatus: (status: AndroidSenderStatus) => void;
  createSocket?: (url: string) => WebSocket;
  clock?: Clock;
}

const RETRY_DELAYS = [1000, 2000, 4000];
const CONNECT_TIMEOUT = 10_000;
const FIRST_PICTURE_TIMEOUT = 12_000;
const HEARTBEAT_TIMEOUT = 12_000;

/** Android-only transport. AirPlay owns its separate receiver lifecycle. */
export class AndroidConnection {
  private readonly clock: Clock;
  private socket: WebSocket | null = null;
  private timer: unknown;
  private retryTimer: unknown;
  private generation = 0;
  private running = false;
  private opened = false;
  private version2 = false;
  private firstPicture = false;
  private firstPictureAt = 0;
  private openedAt = 0;
  private lastActivityAt = 0;
  private lastResyncAt = -Infinity;
  private attempts = 0;

  constructor(private readonly options: ConnectionOptions) {
    this.clock = options.clock || {
      now: () => performance.now(),
      setTimeout: (callback, delay) => setTimeout(callback, delay),
      clearTimeout: id => clearTimeout(id as ReturnType<typeof setTimeout>),
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.attempts = 0;
    void this.connect();
  }

  stop(): void {
    this.running = false;
    this.generation++;
    this.clearSocket();
    this.clock.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  pictureReceived(): boolean {
    if (!this.running || !this.opened || this.socket?.readyState !== 1) return false;
    if (!this.firstPicture) this.firstPictureAt = this.clock.now();
    this.firstPicture = true;
    return true;
  }

  requestResync(): void {
    if (!this.version2 || this.socket?.readyState !== 1 || this.clock.now() - this.lastResyncAt < 1000) return;
    this.lastResyncAt = this.clock.now();
    try { this.socket.send(JSON.stringify({ type: 'resync' })); }
    catch { this.lost('Koneksi Android terputus.'); }
  }

  private clearSocket(): void {
    this.clock.clearTimeout(this.timer);
    this.timer = undefined;
    this.opened = false;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try { socket.close(); } catch { /* The socket may still be establishing a connection. */ }
    }
  }

  private fail(message: string): void {
    this.stop();
    this.options.onState('error', message);
  }

  private lost(message: string): void {
    if (!this.running) return;
    this.generation++;
    this.clearSocket();
    if (this.attempts >= RETRY_DELAYS.length) {
      this.fail(`${message} Periksa WiFi/kabel dan tombol Mulai Mirroring di HP, lalu pilih Hubungkan Lagi.`);
      return;
    }
    const delay = RETRY_DELAYS[this.attempts++];
    this.options.onState('reconnecting', `${message} Mencoba lagi dalam ${delay / 1000} detik (${this.attempts}/${RETRY_DELAYS.length})...`);
    this.retryTimer = this.clock.setTimeout(() => { this.retryTimer = undefined; void this.connect(); }, delay);
  }

  private async connect(): Promise<void> {
    if (!this.running) return;
    const generation = ++this.generation;
    const current = () => this.running && this.generation === generation;
    const startedAt = this.clock.now();
    this.opened = this.version2 = this.firstPicture = false;
    this.lastResyncAt = -Infinity;
    this.options.onState(this.attempts ? 'reconnecting' : 'connecting', this.attempts ? 'Menyambungkan kembali ke Android...' : 'Menghubungkan ke Android...');
    const watch = () => {
      if (!current()) return;
      const now = this.clock.now();
      if (!this.opened && now - startedAt >= CONNECT_TIMEOUT) { this.lost('Android belum merespons.'); return; }
      if (this.opened && !this.firstPicture && now - this.openedAt >= FIRST_PICTURE_TIMEOUT) {
        this.fail('Terhubung ke Android, tetapi gambar belum diterima. Pastikan izin perekaman layar sudah diberikan; hentikan lalu mulai mirroring di HP jika perlu.');
        return;
      }
      // Old senders have no heartbeat; a static screen is not evidence of a lost connection.
      if (this.opened && this.version2 && now - this.lastActivityAt >= HEARTBEAT_TIMEOUT) { this.lost('Pengirim Android tidak merespons.'); return; }
      if (this.opened && !this.firstPicture && now - this.openedAt >= 3000 && now - this.lastResyncAt >= 3000) this.requestResync();
      if (!current()) return;
      // Opening a socket alone must never reset the retry budget during a flap.
      if (this.firstPicture && now - this.firstPictureAt >= 10_000 && (!this.version2 || now - this.lastActivityAt <= 2000)) this.attempts = 0;
      this.timer = this.clock.setTimeout(watch, 1000);
    };
    this.timer = this.clock.setTimeout(watch, 1000);
    try {
      if (this.options.prepare) await this.options.prepare();
      if (!current()) return;
      const socket = (this.options.createSocket || (url => new WebSocket(url)))(this.options.url);
      this.socket = socket;
      socket.binaryType = 'arraybuffer';
      socket.onopen = () => {
        if (!current()) return;
        this.opened = true;
        this.openedAt = this.lastActivityAt = this.clock.now();
        this.options.onState('waiting', 'Terhubung. Menunggu gambar dari Android...');
        this.options.onOpen?.();
      };
      socket.onmessage = event => {
        if (!current()) return;
        this.lastActivityAt = this.clock.now();
        if (typeof event.data === 'string') {
          try {
            const data = JSON.parse(event.data);
            if (data && typeof data === 'object' && isV2(data) && (data.type === 'info' || data.type === 'status')) {
              // The sender already requests an IDR when this viewer opens.
              // Resetting it here can discard its following deltas while the
              // sender's keyframe limiter prevents another immediate IDR.
              this.version2 = true;
              const status = parseAndroidStatus(data);
              if (status) {
                this.options.onSenderStatus(status);
                if (status.status === 'error' || status.serverStatus === 'error' || status.videoStatus === 'error') {
                  this.fail(status.error || 'Pengirim Android gagal memulai video. Buka aplikasi HP untuk melihat penyebabnya.');
                  return;
                }
                if (status.status === 'stopped') { this.fail('Mirroring dihentikan di Android. Tekan Mulai Mirroring di HP untuk menyambung lagi.'); return; }
              }
            }
          } catch { /* An unknown message cannot invalidate independently framed media. */ }
        }
        if (current() && (typeof event.data === 'string' || event.data instanceof ArrayBuffer)) this.options.onData(event.data);
      };
      socket.onerror = () => { if (current()) this.lost('Koneksi Android gagal.'); };
      socket.onclose = event => {
        if (!current()) return;
        if (event.code === 1000 || event.code === 1001) this.fail('Mirroring berhenti di Android. Tekan Mulai Mirroring di HP, lalu pilih Hubungkan Lagi.');
        else if (event.code === 1011) this.fail('Pengirim Android mengalami gangguan. Periksa pesan di aplikasi HP, lalu mulai mirroring kembali.');
        else this.lost('Koneksi Android terputus.');
      };
    } catch (error) {
      if (current()) this.lost(cleanText(error instanceof Error ? error.message : null) || 'Koneksi Android gagal disiapkan.');
    }
  }
}
