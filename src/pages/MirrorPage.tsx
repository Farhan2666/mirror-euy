import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import {
  Apple, ArrowLeft, Camera, Circle, Home, Layers, Loader2, Maximize2,
  MousePointerClick, Move, PenTool, Power, RefreshCw, RotateCw, Save,
  Square, Trash2, Tv2, Usb, Volume2, VolumeX, Wifi, X,
} from 'lucide-react';
import { canControlSession, type MirrorSession } from '../types/session';
import { NativeH264Decoder } from '../utils/nativeH264Decoder';
import { YuvWebGLRenderer } from '../utils/yuvRenderer';
import { useCanvasRecording } from '../hooks/useCanvasRecording';
import { AndroidConnection, type AndroidSenderStatus } from '../utils/androidConnection';
import { SourceFrameCache } from '../utils/sourceFrameCache';

export interface MirrorPageHandle { finalizeRecording(): Promise<boolean>; }
interface MirrorPageProps {
  session: MirrorSession;
  isFullScreen: boolean;
  isStreamMode: boolean;
  onSetStreamMode(enable: boolean): void;
  onToggleFullScreen(): void;
  onDisconnect(): Promise<void>;
}
type Point = { x: number; y: number };
type StreamStatus = 'connecting' | 'waiting' | 'live' | 'error';

function paintAnnotations(context: CanvasRenderingContext2D, width: number, height: number, strokes: Point[][]): void {
  context.strokeStyle = '#2dd4bf';
  context.lineWidth = Math.max(3, width / 220);
  context.lineCap = 'round';
  context.lineJoin = 'round';
  for (const stroke of strokes) {
    if (stroke.length < 2) continue;
    context.beginPath();
    context.moveTo(stroke[0].x * width, stroke[0].y * height);
    for (const point of stroke.slice(1)) context.lineTo(point.x * width, point.y * height);
    context.stroke();
  }
}

export const MirrorPage = forwardRef<MirrorPageHandle, MirrorPageProps>(function MirrorPage({
  session, isFullScreen, isStreamMode, onSetStreamMode, onToggleFullScreen, onDisconnect,
}, ref) {
  const [status, setStatus] = useState<StreamStatus>(session.isDemo ? 'live' : 'connecting');
  const [statusText, setStatusText] = useState('Menghubungkan ke perangkat...');
  const [deviceName, setDeviceName] = useState(session.deviceName);
  const [sourceUrl, setSourceUrl] = useState(session.wsUrl);
  const [retry, setRetry] = useState(0);
  const [fps, setFps] = useState(0);
  const [androidPipelineFps, setAndroidPipelineFps] = useState({ received: 0, decoded: 0 });
  const [senderStatus, setSenderStatus] = useState<AndroidSenderStatus | null>(null);
  const [isMuted, setIsMuted] = useState(false);
  const [audioUnlocked, setAudioUnlocked] = useState(false);
  const [isAnnotating, setIsAnnotating] = useState(false);
  const [isControlEnabled, setIsControlEnabled] = useState(true);
  const [adbReady, setAdbReady] = useState(false);
  const [rotation, setRotation] = useState(0);
  const [canvasSize, setCanvasSize] = useState({ width: 540, height: 1170 });
  const [boxSize, setBoxSize] = useState({ width: 800, height: 600 });
  const [hoverControls, setHoverControls] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [inputError, setInputError] = useState('');
  const [tapRipple, setTapRipple] = useState<Point | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sourceFrameCacheRef = useRef<SourceFrameCache | null>(null);
  const androidRendererRef = useRef<YuvWebGLRenderer | null>(null);
  const androidContextLostRef = useRef(false);
  const androidResyncRef = useRef<(() => void) | null>(null);
  const annotationCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const annotationsDirtyRef = useRef(false);
  const directAndroidCanvas = session.platform === 'android' && !session.isDemo;
  const androidPictureRef = useRef<(() => boolean) | null>(null);
  const dimensionsRef = useRef({ width: 540, height: 1170 });
  const sourceDimensionsRef = useRef({ width: 540, height: 1170 });
  const rotationRef = useRef(0);
  rotationRef.current = rotation;
  const strokesRef = useRef<Point[][]>([]);
  const activeStrokeRef = useRef<Point[] | null>(null);
  const dragRef = useRef<{ x: number; y: number; nx: number; ny: number; time: number } | null>(null);
  const lastWheelRef = useRef(0);
  const frameStatsRef = useRef({ count: 0, start: performance.now() });
  const androidPipelineCountsRef = useRef({ received: 0, decoded: 0 });
  const audioCtxRef = useRef<AudioContext | null>(null);
  const audioDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const monitorGainRef = useRef<GainNode | null>(null);
  const nextAudioTimeRef = useRef(0);
  const audioSourcesRef = useRef(new Set<AudioBufferSourceNode>());
  const audioFormatRef = useRef({ sampleRate: session.platform === 'ios' ? 44100 : 48000, channels: 2 });
  const mutedRef = useRef(false);
  mutedRef.current = isMuted;

  const getAudioGraph = useCallback(() => {
    if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
      const context = new AudioContext({ latencyHint: 'interactive', sampleRate: audioFormatRef.current.sampleRate });
      audioCtxRef.current = context;
      audioDestRef.current = context.createMediaStreamDestination();
      monitorGainRef.current = context.createGain();
      monitorGainRef.current.gain.value = mutedRef.current ? 0 : 1;
      monitorGainRef.current.connect(context.destination);
      nextAudioTimeRef.current = context.currentTime;
    }
    return { context: audioCtxRef.current, destination: audioDestRef.current!, monitor: monitorGainRef.current! };
  }, []);
  const unlockAudio = useCallback(async () => {
    try {
      const { context } = getAudioGraph();
      if (context.state === 'suspended') await context.resume();
      setAudioUnlocked(context.state === 'running');
    } catch { setInputError('Suara belum bisa diaktifkan. Coba klik layar kembali.'); }
  }, [getAudioGraph]);
  const getRecordingAudio = useCallback(async () => {
    const { context, destination } = getAudioGraph();
    if (context.state === 'suspended') await context.resume();
    setAudioUnlocked(context.state === 'running');
    return destination.stream;
  }, [getAudioGraph]);
  const recording = useCanvasRecording(canvasRef, getRecordingAudio);
  useImperativeHandle(ref, () => ({ finalizeRecording: recording.finalize }), [recording.finalize]);
  useEffect(() => { if (monitorGainRef.current) monitorGainRef.current.gain.value = isMuted ? 0 : 1; }, [isMuted]);

  const playPcmAudio = useCallback((bytes: Uint8Array) => {
    try {
      const { context, destination, monitor } = getAudioGraph();
      if (context.state !== 'running') return;
      const { sampleRate, channels } = audioFormatRef.current;
      const frames = Math.floor(bytes.byteLength / (2 * channels));
      if (!frames) return;
      const buffer = context.createBuffer(channels, frames, sampleRate);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let channel = 0; channel < channels; channel++) {
        const output = buffer.getChannelData(channel);
        for (let i = 0; i < frames; i++) output[i] = view.getInt16((i * channels + channel) * 2, true) / 32768;
      }
      const now = context.currentTime;
      if (nextAudioTimeRef.current - now > 0.25) {
        for (const source of audioSourcesRef.current) { try { source.stop(); } catch {} }
        audioSourcesRef.current.clear();
        nextAudioTimeRef.current = now;
      }
      if (nextAudioTimeRef.current < now) nextAudioTimeRef.current = now + 0.02;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(monitor);
      source.connect(destination);
      audioSourcesRef.current.add(source);
      source.onended = () => { source.disconnect(); audioSourcesRef.current.delete(source); };
      source.start(nextAudioTimeRef.current);
      nextAudioTimeRef.current += buffer.duration;
    } catch { /* A disconnect can close the audio context while its last packet arrives. */ }
  }, [getAudioGraph]);

  const clearPendingAudio = useCallback(() => {
    for (const source of audioSourcesRef.current) { try { source.stop(); } catch {} }
    audioSourcesRef.current.clear();
    nextAudioTimeRef.current = audioCtxRef.current?.currentTime ?? 0;
  }, []);

  const prepareDimensions = useCallback((sourceWidth: number, sourceHeight: number) => {
    sourceDimensionsRef.current = { width: sourceWidth, height: sourceHeight };
    const turn = rotationRef.current;
    const width = turn % 180 ? sourceHeight : sourceWidth;
    const height = turn % 180 ? sourceWidth : sourceHeight;
    if (dimensionsRef.current.width !== width || dimensionsRef.current.height !== height) {
      dimensionsRef.current = { width, height };
      setCanvasSize({ width, height });
      strokesRef.current = [];
      annotationsDirtyRef.current = true;
    }
    return { width, height, turn };
  }, []);

  const getAndroidRenderer = useCallback(() => {
    if (!androidRendererRef.current) {
      if (!canvasRef.current) throw new Error('Canvas video tidak tersedia.');
      // The displayed/recorded canvas is the WebGL target, just as in 1.0.
      androidRendererRef.current = new YuvWebGLRenderer(canvasRef.current);
      annotationsDirtyRef.current = true;
    }
    return androidRendererRef.current;
  }, []);

  const updateAndroidAnnotations = useCallback((renderer: YuvWebGLRenderer, width: number, height: number) => {
    if (!annotationsDirtyRef.current) return;
    if (strokesRef.current.length === 0) renderer.setOverlay(null);
    else {
      const canvas = annotationCanvasRef.current ??= document.createElement('canvas');
      if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Canvas coretan tidak tersedia.');
      context.clearRect(0, 0, width, height);
      paintAnnotations(context, width, height, strokesRef.current);
      renderer.setOverlay(canvas);
    }
    annotationsDirtyRef.current = false;
  }, []);

  const drawAndroidFrame = useCallback((yuv: Uint8Array, sourceWidth: number, sourceHeight: number) => {
    if (androidContextLostRef.current || !canvasRef.current || sourceWidth <= 0 || sourceHeight <= 0 || sourceWidth > 8192 || sourceHeight > 8192) return;
    if (androidPictureRef.current && !androidPictureRef.current()) return;
    const { width, height, turn } = prepareDimensions(sourceWidth, sourceHeight);
    const renderer = getAndroidRenderer();
    updateAndroidAnnotations(renderer, width, height);
    renderer.render(yuv, sourceWidth, sourceHeight, turn);
    frameStatsRef.current.count++;
    setStatus('live');
  }, [prepareDimensions, getAndroidRenderer, updateAndroidAnnotations]);

  const drawFrame = useCallback((source: CanvasImageSource, sourceWidth: number, sourceHeight: number, receivedFrame = true) => {
    const canvas = canvasRef.current;
    if ((directAndroidCanvas && androidContextLostRef.current) || !canvas || sourceWidth <= 0 || sourceHeight <= 0 || sourceWidth > 8192 || sourceHeight > 8192) return;
    if (receivedFrame && androidPictureRef.current && !androidPictureRef.current()) return;
    const { width, height, turn } = prepareDimensions(sourceWidth, sourceHeight);
    if (directAndroidCanvas) {
      // Legacy JPEG frames cannot request a 2D context on a WebGL canvas.
      const renderer = getAndroidRenderer();
      updateAndroidAnnotations(renderer, width, height);
      renderer.renderImage(source as TexImageSource, sourceWidth, sourceHeight, turn);
    } else {
      if (receivedFrame) (sourceFrameCacheRef.current ??= new SourceFrameCache()).copy(source, sourceWidth, sourceHeight);
      if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
      const context = canvas.getContext('2d', { alpha: false });
      if (!context) throw new Error('Canvas video tidak tersedia.');
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.clearRect(0, 0, width, height);
      context.translate(width / 2, height / 2);
      context.rotate(turn * Math.PI / 180);
      context.drawImage(source, -sourceWidth / 2, -sourceHeight / 2, sourceWidth, sourceHeight);
      context.setTransform(1, 0, 0, 1, 0, 0);
      paintAnnotations(context, width, height, strokesRef.current);
    }
    if (receivedFrame) {
      frameStatsRef.current.count++;
      setStatus('live');
    }
  }, [directAndroidCanvas, prepareDimensions, getAndroidRenderer, updateAndroidAnnotations]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!directAndroidCanvas || !canvas) return;
    const lost = (event: Event) => {
      event.preventDefault();
      androidContextLostRef.current = true;
      androidRendererRef.current?.dispose();
      androidRendererRef.current = null;
      setStatus('waiting'); setStatusText('Menunggu pemulihan tampilan Android...');
    };
    const restored = () => {
      androidContextLostRef.current = false;
      annotationsDirtyRef.current = true;
      androidResyncRef.current?.();
    };
    canvas.addEventListener('webglcontextlost', lost);
    canvas.addEventListener('webglcontextrestored', restored);
    return () => {
      canvas.removeEventListener('webglcontextlost', lost);
      canvas.removeEventListener('webglcontextrestored', restored);
      androidContextLostRef.current = false;
      androidRendererRef.current?.dispose();
      androidRendererRef.current = null;
    };
  }, [directAndroidCanvas]);

  useEffect(() => {
    const timer = setInterval(() => {
      const now = performance.now();
      const stats = frameStatsRef.current;
      setFps(Math.round(stats.count * 1000 / Math.max(1, now - stats.start)));
      frameStatsRef.current = { count: 0, start: now };
      if (directAndroidCanvas) {
        const counts = androidPipelineCountsRef.current;
        setAndroidPipelineFps({ received: counts.received, decoded: counts.decoded });
        androidPipelineCountsRef.current = { received: 0, decoded: 0 };
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [directAndroidCanvas]);

  const redrawLastFrame = useCallback(() => {
    const renderer = androidRendererRef.current;
    if (directAndroidCanvas && renderer) {
      const { width, height, turn } = prepareDimensions(sourceDimensionsRef.current.width, sourceDimensionsRef.current.height);
      updateAndroidAnnotations(renderer, width, height);
      renderer.redraw(turn);
      return;
    }
    const frame = sourceFrameCacheRef.current?.current;
    if (frame) drawFrame(frame, frame.width, frame.height, false);
  }, [directAndroidCanvas, prepareDimensions, updateAndroidAnnotations, drawFrame]);

  useEffect(() => {
    if (session.isDemo) return;
    let disposed = false;
    let fatalDecoderError = false;
    let nativeDecoder: NativeH264Decoder | null = null;
    let worker: Worker | null = null;
    let workerReady = false;
    let queuedNals: Uint8Array[] = [];
    let startupOverflow = false;
    let jpegBusy = false;
    let pendingJpeg: Uint8Array | null = null;
    let mediaGeneration = 0;
    let socket: WebSocket | null = null;
    let androidConnection: AndroidConnection | null = null;
    setStatus('connecting');
    setSenderStatus(null);
    setStatusText(session.platform === 'ios' ? 'Menunggu gambar dari iPhone...' : 'Menghubungkan ke Android...');
    setFps(0);
    frameStatsRef.current = { count: 0, start: performance.now() };
    const fail = (message: string) => {
      if (disposed) return;
      fatalDecoderError = true;
      androidConnection?.stop();
      clearPendingAudio();
      setStatus('error'); setStatusText(message); setFps(0);
    };
    const sendToWorker = (nal: Uint8Array) => {
      const copy = new Uint8Array(nal);
      worker?.postMessage({ type: 'decode', renderStateId: 1, data: copy.buffer, offset: 0, length: copy.length }, [copy.buffer]);
    };
    const decodeJpeg = async (bytes: Uint8Array): Promise<void> => {
      const generation = mediaGeneration;
      jpegBusy = true;
      try {
        const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }));
        try { if (!disposed && !fatalDecoderError && generation === mediaGeneration) drawFrame(bitmap, bitmap.width, bitmap.height); }
        finally { bitmap.close(); }
      } catch { /* Keep the last complete frame while waiting for the next JPEG. */ }
      finally {
        if (generation !== mediaGeneration) return;
        jpegBusy = false;
        if (pendingJpeg && !disposed) { const next = pendingJpeg; pendingJpeg = null; void decodeJpeg(next); }
      }
    };
    const stopAndroidWorker = () => {
      if (worker) { worker.onmessage = worker.onerror = null; worker.terminate(); worker = null; }
      workerReady = false;
      queuedNals = [];
      startupOverflow = false;
    };
    const startAndroidWorker = () => {
      stopAndroidWorker();
      try {
        worker = new Worker(new URL('../workers/h264.worker.ts', import.meta.url), { type: 'module' });
        worker.onerror = () => fail('Decoder Android gagal dimuat. Coba sambungkan kembali.');
        worker.onmessage = event => {
          if (disposed || fatalDecoderError) return;
          const message = event.data;
          if (message.type === 'decoderReady') {
            workerReady = true;
            for (const nal of queuedNals) sendToWorker(nal);
            queuedNals = [];
            if (startupOverflow) androidConnection?.requestResync();
            startupOverflow = false;
          } else if (message.type === 'pictureReady') {
            androidPipelineCountsRef.current.decoded++;
            try {
              drawAndroidFrame(new Uint8Array(message.data), message.width, message.height);
            } catch (error) { fail(error instanceof Error ? error.message : 'Gagal menampilkan video Android.'); }
          }
        };
      } catch (error) { fail(error instanceof Error ? error.message : 'Decoder Android gagal disiapkan.'); }
    };
    const receiveData = (data: string | ArrayBuffer) => {
      if (disposed || fatalDecoderError) return;
      if (typeof data === 'string') {
        try {
          const info = JSON.parse(data);
          if (info.type === 'info') {
            if (typeof info.device === 'string' && info.device.trim()) setDeviceName(info.device.slice(0, 120));
            if ([8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000].includes(info.audioSampleRate)) audioFormatRef.current.sampleRate = info.audioSampleRate;
            if (info.audioChannels === 1 || info.audioChannels === 2) audioFormatRef.current.channels = info.audioChannels;
          } else if (info.type === 'reset') nativeDecoder?.reset();
          else if (session.platform === 'ios' && info.type === 'status' && info.status === 'waiting') {
            nativeDecoder?.reset();
            clearPendingAudio();
            setStatus('waiting');
            setStatusText(typeof info.message === 'string' ? info.message : 'Pilih Mirror Euy lagi dari Pencerminan Layar iPhone.');
            setFps(0);
          }
        } catch { /* Unknown metadata must not interrupt independently framed media. */ }
        return;
      }
      const packet = new Uint8Array(data);
      if (packet.length < 2) return;
      if (packet[0] === 0x02) playPcmAudio(packet.subarray(1));
      else if (packet[0] === 0x03) {
        if (session.platform === 'android') androidPipelineCountsRef.current.received++;
        if (nativeDecoder) nativeDecoder.push(packet.subarray(1));
        else if (workerReady) sendToWorker(packet.subarray(1));
        else if (queuedNals.length < 30) queuedNals.push(new Uint8Array(packet.subarray(1)));
        // Retain the bootstrap SPS/PPS and IDR for older senders without resync.
        else startupOverflow = true;
      } else if (packet[0] === 0x01) {
        if (jpegBusy) pendingJpeg = packet.subarray(1);
        else void decodeJpeg(packet.subarray(1));
      }
    };
    try {
      if (session.platform === 'ios') {
        nativeDecoder = new NativeH264Decoder({
          output: frame => {
            try { if (!disposed) drawFrame(frame, frame.displayWidth, frame.displayHeight); }
            catch (error) { fail(error instanceof Error ? error.message : 'Gagal menampilkan video iPhone.'); }
            finally { frame.close(); }
          },
          error: fail,
          waiting: () => { if (!disposed && !fatalDecoderError) { setStatus('waiting'); setStatusText('Menyelaraskan gambar iPhone...'); } },
          resync: () => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'resync' })); },
        });
        socket = new WebSocket(sourceUrl);
        socket.binaryType = 'arraybuffer';
        socket.onopen = () => {
          if (!disposed && !fatalDecoderError) { setStatus('waiting'); setStatusText('Terhubung. Menunggu gambar dari iPhone...'); }
        };
        socket.onmessage = event => receiveData(event.data);
        socket.onerror = () => {
          if (!disposed && !fatalDecoderError) { setStatus('error'); setStatusText('Koneksi penerima iPhone terputus. Coba hubungkan kembali.'); }
        };
        socket.onclose = () => {
          if (!disposed && !fatalDecoderError) {
            clearPendingAudio();
            setStatus('error'); setStatusText('Penerima AirPlay terputus. Sambungkan ulang atau kembali ke halaman koneksi.'); setFps(0);
          }
        };
      } else {
        androidConnection = new AndroidConnection({
          url: sourceUrl,
          prepare: session.connectionType === 'USB' && session.adbSerial ? async () => {
            const result = await window.electronAPI?.adbForward(session.adbSerial!);
            if (!result?.success) throw new Error(result?.error || 'Jalur USB belum tersedia. Periksa kabel dan izin USB Debugging.');
          } : undefined,
          onState: (next, message) => {
            if (disposed || fatalDecoderError) return;
            setStatus(next === 'reconnecting' ? 'connecting' : next);
            setStatusText(message); setFps(0);
            if (next !== 'waiting') {
              mediaGeneration++; pendingJpeg = null; jpegBusy = false;
              stopAndroidWorker(); clearPendingAudio();
              if (next !== 'error') setSenderStatus(null);
            }
            frameStatsRef.current = { count: 0, start: performance.now() };
            androidPipelineCountsRef.current = { received: 0, decoded: 0 };
          },
          onOpen: startAndroidWorker,
          onData: receiveData,
          onSenderStatus: value => { if (!disposed) setSenderStatus(value); },
        });
        androidPictureRef.current = () => androidConnection!.pictureReceived();
        androidResyncRef.current = () => androidConnection!.requestResync();
        androidConnection.start();
      }
    } catch (error) { fail(error instanceof Error ? error.message : 'Koneksi video gagal disiapkan.'); }
    return () => {
      disposed = true;
      socket?.close();
      androidConnection?.stop();
      androidPictureRef.current = null;
      androidResyncRef.current = null;
      clearPendingAudio();
      nativeDecoder?.close(); stopAndroidWorker();
      queuedNals = []; pendingJpeg = null;
    };
  }, [session.id, session.platform, session.isDemo, session.connectionType, session.adbSerial, sourceUrl, retry, drawFrame, drawAndroidFrame, playPcmAudio, clearPendingAudio]);

  useEffect(() => {
    if (session.platform !== 'ios' || !window.electronAPI?.onAirplayStatus) return;
    return window.electronAPI.onAirplayStatus(state => {
      if (state.deviceName) setDeviceName(state.deviceName);
      if (state.wsUrl && state.wsUrl !== sourceUrl) setSourceUrl(state.wsUrl);
      if (state.status === 'error') {
        setStatus('error'); setStatusText(state.error || 'Penerima AirPlay berhenti. Kembali ke halaman koneksi untuk mencoba lagi.'); setFps(0);
      } else if (state.status === 'ready' || state.status === 'stopped') {
        setStatus('waiting'); setStatusText('Mirroring iPhone berhenti. Pilih Mirror Euy lagi dari Pencerminan Layar.'); setFps(0);
      }
    });
  }, [session.platform, sourceUrl]);

  useEffect(() => {
    if (!session.isDemo) return;
    const demo = document.createElement('canvas'); demo.width = 540; demo.height = 1170;
    const context = demo.getContext('2d');
    if (!context) return;
    let animation = 0; let tick = 0;
    const draw = () => {
      tick++;
      const gradient = context.createLinearGradient(0, 0, 540, 1170);
      gradient.addColorStop(0, `hsl(${220 + Math.sin(tick * 0.01) * 10},70%,15%)`);
      gradient.addColorStop(1, '#261447'); context.fillStyle = gradient; context.fillRect(0, 0, 540, 1170);
      context.fillStyle = 'white'; context.font = '20px sans-serif'; context.fillText('DEMO MODE', 24, 40);
      ['#ef4444', '#f97316', '#eab308', '#22c55e', '#3b82f6', '#8b5cf6', '#ec4899', '#06b6d4'].forEach((color, i) => {
        context.fillStyle = color; context.beginPath(); context.roundRect(55 + i % 4 * 115, 100 + Math.floor(i / 4) * 120, 74, 74, 16); context.fill();
      });
      drawFrame(demo, 540, 1170); animation = requestAnimationFrame(draw);
    };
    draw(); return () => cancelAnimationFrame(animation);
  }, [session.isDemo, drawFrame]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const update = () => {
      const pad = isFullScreen || isStreamMode ? 0 : 24;
      setBoxSize({ width: Math.max(1, element.clientWidth - pad), height: Math.max(1, element.clientHeight - pad) });
    };
    const observer = new ResizeObserver(update); observer.observe(element); update();
    return () => observer.disconnect();
  }, [isFullScreen, isStreamMode]);
  useEffect(() => { void window.electronAPI?.setStreamMode({ enable: isStreamMode, aspectW: canvasSize.width, aspectH: canvasSize.height }); }, [isStreamMode, canvasSize]);

  const controlAvailable = canControlSession(session);
  useEffect(() => {
    if (!controlAvailable || !session.adbSerial || !window.electronAPI?.checkControlAdb) { setAdbReady(false); return; }
    let disposed = false;
    const check = async () => {
      try { const result = await window.electronAPI!.checkControlAdb(session.adbSerial!); if (!disposed) setAdbReady(!!result.ready); }
      catch { if (!disposed) setAdbReady(false); }
    };
    void check(); const timer = setInterval(check, 4000);
    return () => { disposed = true; clearInterval(timer); };
  }, [controlAvailable, session.adbSerial]);
  const sendInput = useCallback((payload: { type: 'tap' | 'swipe' | 'key' | 'text'; [key: string]: unknown }) => {
    if (!controlAvailable || !session.adbSerial || !adbReady || !isControlEnabled || status !== 'live') return;
    void window.electronAPI?.sendPhoneInput({ ...payload, serial: session.adbSerial }).then(result => {
      if (!result.success) setInputError(result.error || 'Kontrol Android gagal. Periksa koneksi USB.');
    }).catch(() => setInputError('Kontrol Android gagal. Periksa koneksi USB.'));
  }, [controlAvailable, session.adbSerial, adbReady, isControlEnabled, status]);
  useEffect(() => {
    if (!controlAvailable || !adbReady || !isControlEnabled || status !== 'live') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || (event.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(event.target.tagName))) return;
      if (event.key === 'Backspace' || event.key === 'Enter') { event.preventDefault(); sendInput({ type: 'key', keyCode: event.key === 'Backspace' ? 67 : 66 }); }
      else if (event.key.length === 1 && /^[\x20-\x7e]$/.test(event.key)) { event.preventDefault(); sendInput({ type: 'text', text: event.key }); }
    };
    window.addEventListener('keydown', onKeyDown); return () => window.removeEventListener('keydown', onKeyDown);
  }, [controlAvailable, adbReady, isControlEnabled, status, sendInput]);
  useEffect(() => () => {
    for (const source of audioSourcesRef.current) { try { source.stop(); } catch {} }
    audioSourcesRef.current.clear(); void audioCtxRef.current?.close(); audioCtxRef.current = null;
  }, []);

  const coordinates = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (event.clientX - bounds.left) / Math.max(1, bounds.width)));
    const y = Math.max(0, Math.min(1, (event.clientY - bounds.top) / Math.max(1, bounds.height)));
    const [nx, ny] = rotation === 90 ? [y, 1 - x] : rotation === 180 ? [1 - x, 1 - y] : rotation === 270 ? [1 - y, x] : [x, y];
    return { x, y, nx, ny };
  };
  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    void unlockAudio(); if (event.button !== 0) return;
    event.currentTarget.focus({ preventScroll: true });
    const point = coordinates(event); event.currentTarget.setPointerCapture(event.pointerId);
    if (isAnnotating) {
      const stroke = [{ x: point.x, y: point.y }]; strokesRef.current = [...strokesRef.current.slice(-99), stroke]; activeStrokeRef.current = stroke; annotationsDirtyRef.current = true;
    } else if (controlAvailable && adbReady && isControlEnabled) dragRef.current = { ...point, time: performance.now() };
  };
  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const stroke = activeStrokeRef.current;
    if (!isAnnotating || !stroke || stroke.length >= 2000) return;
    const point = coordinates(event); stroke.push({ x: point.x, y: point.y }); annotationsDirtyRef.current = true;
    redrawLastFrame();
  };
  const onPointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    activeStrokeRef.current = null;
    const start = dragRef.current; dragRef.current = null;
    if (!start || isAnnotating || event.button !== 0) return;
    const end = coordinates(event); const bounds = event.currentTarget.getBoundingClientRect();
    const distance = Math.hypot((end.x - start.x) * bounds.width, (end.y - start.y) * bounds.height);
    const isLandscape = sourceDimensionsRef.current.width > sourceDimensionsRef.current.height;
    setTapRipple({ x: end.x * 100, y: end.y * 100 }); setTimeout(() => setTapRipple(null), 220);
    if (distance < 10) sendInput({ type: 'tap', nx: end.nx, ny: end.ny, isLandscape });
    else sendInput({ type: 'swipe', nx1: start.nx, ny1: start.ny, nx2: end.nx, ny2: end.ny, durationMs: Math.min(1000, Math.max(120, Math.round(performance.now() - start.time))), isLandscape });
  };
  const onWheel = (event: React.WheelEvent<HTMLCanvasElement>) => {
    if (isAnnotating || performance.now() - lastWheelRef.current < 220) return;
    lastWheelRef.current = performance.now();
    sendInput({ type: 'swipe', nx1: 0.5, ny1: event.deltaY > 0 ? 0.65 : 0.35, nx2: 0.5, ny2: event.deltaY > 0 ? 0.35 : 0.65, durationMs: 180, isLandscape: sourceDimensionsRef.current.width > sourceDimensionsRef.current.height });
  };
  const takeScreenshot = () => {
    if (!canvasRef.current || status !== 'live') return;
    const link = document.createElement('a'); link.href = canvasRef.current.toDataURL('image/png'); link.download = `MirrorEuy_Screenshot_${Date.now()}.png`; link.click();
  };
  const disconnect = async () => {
    if (disconnecting) return;
    setDisconnecting(true); try { await onDisconnect(); } finally { setDisconnecting(false); }
  };
  const hideChrome = isFullScreen || isStreamMode;
  const scale = Math.min(boxSize.width / canvasSize.width, boxSize.height / canvasSize.height);
  const displayWidth = Math.max(1, Math.floor(canvasSize.width * scale));
  const displayHeight = Math.max(1, Math.floor(canvasSize.height * scale));
  const time = `${String(Math.floor(recording.seconds / 60)).padStart(2, '0')}:${String(recording.seconds % 60).padStart(2, '0')}`;
  const buttonClass = 'flex items-center gap-2.5 w-full px-3 py-2.5 rounded-xl text-sm font-medium bg-brand-navy border border-brand-navy-border hover:border-brand-light/50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors';
  const message = recording.error || inputError;

  return (
    <div className={`flex flex-col h-full ${hideChrome ? 'bg-black' : 'bg-brand-navy text-[#E2F8F5]'}`}>
      <header className={`${hideChrome ? 'hidden' : 'flex'} items-center justify-between px-5 py-2.5 bg-brand-navy-light border-b border-brand-navy-border shrink-0`}>
        <div className="flex items-center gap-2.5 min-w-0">
          <span className={`w-2 h-2 rounded-full shrink-0 ${status === 'live' ? 'bg-brand-light animate-pulse' : status === 'error' ? 'bg-red-500' : 'bg-yellow-400'}`} />
          <span className="text-sm font-medium truncate">{deviceName}</span>
          <span className="text-xs text-[#94B8C4] flex items-center gap-1 shrink-0">{session.platform === 'ios' ? <Apple className="w-3 h-3" /> : session.connectionType === 'USB' ? <Usb className="w-3 h-3" /> : <Wifi className="w-3 h-3" />}{session.platform === 'ios' ? 'AirPlay' : session.connectionType}</span>
        </div>
        <div className="flex items-center gap-4 text-xs"><span className="text-brand-cyan">{fps} FPS</span>{recording.isRecording && <span className="text-red-400 font-semibold">● REC {time}</span>}</div>
      </header>
      <div className="flex-1 min-h-0 flex overflow-hidden">
        <div ref={containerRef} onMouseEnter={() => setHoverControls(true)} onMouseLeave={() => setHoverControls(false)} className={`flex-1 min-w-0 min-h-0 flex items-center justify-center overflow-hidden relative ${hideChrome ? 'bg-black' : 'p-3'}`}>
          {/* This canvas stays at one React position, including fullscreen and OBS mode. */}
          <div className={`relative bg-black overflow-hidden ${hideChrome ? '' : 'rounded-2xl border-2 border-brand-navy-border shadow-2xl'}`} style={{ width: displayWidth, height: displayHeight }}>
            <canvas ref={canvasRef} tabIndex={0} className="outline-none" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={() => { dragRef.current = null; activeStrokeRef.current = null; }} onWheel={onWheel} aria-label={`Layar ${deviceName}`} style={{ width: '100%', height: '100%', display: 'block', touchAction: 'none', cursor: isAnnotating ? 'crosshair' : controlAvailable && adbReady && isControlEnabled ? 'pointer' : 'default' }} />
            {tapRipple && <div className="absolute w-6 h-6 -ml-3 -mt-3 rounded-full bg-brand-light/50 border-2 border-white pointer-events-none animate-ping" style={{ left: `${tapRipple.x}%`, top: `${tapRipple.y}%` }} />}
            {status === 'live' && !audioUnlocked && !isMuted && !session.isDemo && (!senderStatus || senderStatus.audioStatus === 'active') && <button onClick={() => void unlockAudio()} className="absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-2 px-3 py-2 rounded-full bg-brand-navy/90 border border-brand/40 text-xs whitespace-nowrap"><Volume2 className="w-4 h-4 text-brand-light" />Klik untuk aktifkan suara</button>}
            {status !== 'live' && <div className="absolute inset-0 bg-brand-navy/95 flex flex-col items-center justify-center gap-3 p-6 text-center" role="status">
              {status !== 'error' && <Loader2 className="w-6 h-6 text-brand-light animate-spin" />}<p className="text-sm text-[#E2F8F5]">{statusText}</p>
              {status === 'error' && <button onClick={() => session.platform === 'ios' ? void disconnect() : setRetry(value => value + 1)} disabled={disconnecting || recording.isSaving} className="flex items-center gap-2 px-4 py-2 rounded-lg bg-brand text-brand-navy text-xs font-semibold disabled:opacity-50"><RefreshCw className="w-4 h-4" />{session.platform === 'ios' ? 'Kembali ke Koneksi iPhone' : 'Hubungkan Lagi'}</button>}
            </div>}
            {isAnnotating && <div className="absolute top-2 left-1/2 -translate-x-1/2 rounded-full px-3 py-1 bg-brand text-brand-navy text-xs pointer-events-none">Mode coret</div>}
          </div>
          {hideChrome && <div className={`absolute top-3 right-3 flex items-center gap-2 transition-opacity ${!isStreamMode || hoverControls ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
            {isStreamMode && <div className="app-drag p-2 bg-black/70 border border-white/20 rounded-lg text-white cursor-move" title="Geser jendela"><Move className="w-4 h-4" /></div>}
            <button onClick={() => isStreamMode ? onSetStreamMode(false) : onToggleFullScreen()} className="flex items-center gap-2 px-3 py-2 rounded-lg bg-black/70 border border-white/20 text-white text-xs"><X className="w-4 h-4" />Keluar (Esc)</button>
          </div>}
          {hideChrome && recording.isRecording && <div className="absolute top-3 left-3 rounded-full bg-red-600/85 px-3 py-1 text-white text-xs font-semibold">● REC {time}</div>}
          {hideChrome && message && <div role="alert" className="absolute bottom-3 left-3 right-3 p-3 rounded-lg bg-black/90 border border-amber-400/40 text-sm text-amber-200">{message}</div>}
        </div>
        <aside className={`${hideChrome ? 'hidden' : 'flex'} w-56 flex-col gap-2.5 p-4 border-l border-brand-navy-border bg-brand-navy-light shrink-0 overflow-y-auto`}>
          {session.platform === 'android' && senderStatus && <section aria-label="Status pengirim Android" className="rounded-xl p-3 border border-brand-navy-border bg-brand-navy text-xs space-y-1.5">
            <p className="font-semibold text-brand-cyan">HP · {senderStatus.preset === 'game' ? 'Game' : 'Seimbang'}</p>
            <p className="text-[#94B8C4]">{senderStatus.fps} / {senderStatus.targetFps} FPS HP · {(senderStatus.bitrateBps / 1_000_000).toFixed(1)} Mbps target</p>
            <p className="text-[#94B8C4]" title="Frame H.264 yang diterima, hasil decoder worker, dan frame yang tampil per detik. Hitungan bisa berbeda sedikit karena waktu sampling tidak sinkron.">
              PC: masuk {androidPipelineFps.received} · decode {androidPipelineFps.decoded} · tampil {fps} FPS
            </p>
            <p>Audio HP: {{ active: 'tangkapan aktif', starting: 'menyiapkan', stopped: 'berhenti', permission_denied: 'izin belum diberikan', unsupported: 'belum didukung', error: 'gagal dimulai' }[senderStatus.audioStatus]}</p>
            {senderStatus.audioMessage && <p className="text-[#94B8C4]">{senderStatus.audioMessage}</p>}
            <p className="text-[#94B8C4]" title="Total frame/paket yang dilewati pengirim untuk seluruh koneksi selama sesi ini.">Dilewati: {senderStatus.droppedVideoFrames} video · {senderStatus.droppedAudioPackets} audio</p>
          </section>}
          <p className="text-xs uppercase tracking-wider font-semibold text-brand-cyan/70">Kontrol</p>
          <button onClick={onToggleFullScreen} className={buttonClass}><Maximize2 className="w-4 h-4 text-brand-cyan" />Layar Penuh</button>
          <button onClick={() => onSetStreamMode(true)} className={buttonClass} title="Jendela bersih untuk Window Capture di OBS / TikTok Studio (F10)"><Tv2 className="w-4 h-4 text-purple-300" />Mode OBS / TT Studio</button>
          <button onClick={() => void recording.toggle()} disabled={recording.isSaving || (!recording.isRecording && !recording.hasPendingRecording && status !== 'live')} className={buttonClass}>
            {recording.isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : recording.isRecording ? <Square className="w-4 h-4 text-red-400" /> : recording.hasPendingRecording ? <Save className="w-4 h-4 text-brand-light" /> : <Circle className="w-4 h-4 text-red-400" />}
            {recording.isSaving ? 'Menyimpan...' : recording.isRecording ? 'Stop & Simpan' : recording.hasPendingRecording ? 'Simpan Rekaman' : 'Mulai Rekam'}
          </button>
          <button onClick={takeScreenshot} disabled={status !== 'live'} className={buttonClass}><Camera className="w-4 h-4 text-brand-cyan" />Screenshot</button>
          <button onClick={() => { const next = (rotationRef.current + 90) % 360; rotationRef.current = next; setRotation(next); strokesRef.current = []; annotationsDirtyRef.current = true; redrawLastFrame(); }} disabled={status !== 'live'} className={buttonClass}><RotateCw className="w-4 h-4 text-brand-cyan" />Putar Tampilan</button>
          <button onClick={() => { setIsAnnotating(value => !value); activeStrokeRef.current = null; dragRef.current = null; }} disabled={status !== 'live'} className={`${buttonClass} ${isAnnotating ? 'text-brand-light' : ''}`}><PenTool className="w-4 h-4" />{isAnnotating ? 'Selesai Coret' : 'Coret Layar'}</button>
          {isAnnotating && <button onClick={() => { strokesRef.current = []; activeStrokeRef.current = null; annotationsDirtyRef.current = true; redrawLastFrame(); }} className={buttonClass}><Trash2 className="w-4 h-4" />Hapus Coretan</button>}
          <button onClick={() => { setIsMuted(value => !value); void unlockAudio(); }} className={buttonClass}>{isMuted ? <VolumeX className="w-4 h-4 text-orange-300" /> : <Volume2 className="w-4 h-4 text-brand-light" />}{isMuted ? 'Suara PC: Mati' : 'Suara PC: Nyala'}</button>
          {session.platform === 'ios' && <p className="text-xs text-[#94B8C4] px-1">Gunakan iPhone untuk mengetuk, mengetik, dan membuka aplikasi.</p>}
          {controlAvailable && <>
            <button onClick={() => setIsControlEnabled(value => !value)} className={buttonClass}><MousePointerClick className="w-4 h-4" />{!adbReady ? 'Kontrol: USB Off' : isControlEnabled ? 'Kontrol PC: Aktif' : 'Kontrol PC: Mati'}</button>
            <div className="grid grid-cols-3 gap-1.5">
              {([[4, 'Kembali', ArrowLeft], [3, 'Beranda', Home], [187, 'Aplikasi terbaru', Layers]] as const).map(([keyCode, label, Icon]) => <button key={keyCode} onClick={() => sendInput({ type: 'key', keyCode })} disabled={!adbReady || !isControlEnabled || status !== 'live'} title={label} aria-label={label} className="flex justify-center py-2 rounded-lg border border-brand-navy-border text-brand-cyan hover:border-brand-light disabled:opacity-40"><Icon className="w-4 h-4" /></button>)}
            </div>
          </>}
          {message && <p role="alert" className="text-xs text-amber-200 p-2 rounded-lg bg-amber-500/10 border border-amber-500/25">{message}</p>}
          <button onClick={() => void disconnect()} disabled={disconnecting || recording.isSaving} className={`${buttonClass} mt-auto text-red-400`}><Power className="w-4 h-4" />{disconnecting ? 'Menyelesaikan...' : 'Putuskan Koneksi'}</button>
        </aside>
      </div>
    </div>
  );
});
