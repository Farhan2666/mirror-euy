import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

interface Capture {
  recorder: MediaRecorder;
  finished: Promise<Blob>;
}

/** Capture and save have separate lifetimes so a canceled save never discards data. */
export function useCanvasRecording(
  canvasRef: RefObject<HTMLCanvasElement>,
  getAudioStream: () => Promise<MediaStream>,
) {
  const [isRecording, setIsRecording] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [hasPendingRecording, setHasPendingRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState('');
  const captureRef = useRef<Capture | null>(null);
  const pendingRef = useRef<Blob | null>(null);
  const savingRef = useRef<Promise<boolean> | null>(null);
  const startingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    if (!isRecording) return;
    const timer = setInterval(() => setSeconds(value => value + 1), 1000);
    return () => clearInterval(timer);
  }, [isRecording]);

  const finalize = useCallback((): Promise<boolean> => {
    if (savingRef.current) return savingRef.current;
    if (startingRef.current) return Promise.resolve(false);
    if (!captureRef.current && !pendingRef.current) return Promise.resolve(true);

    const save = async (): Promise<boolean> => {
      if (mountedRef.current) {
        setError('');
        setIsSaving(true);
        setIsRecording(false);
      }
      try {
        const capture = captureRef.current;
        if (capture) {
          if (capture.recorder.state !== 'inactive') capture.recorder.stop();
          pendingRef.current = await capture.finished;
          captureRef.current = null;
          if (mountedRef.current) setHasPendingRecording(true);
        }
        const blob = pendingRef.current;
        if (!blob?.size) {
          pendingRef.current = null;
          if (mountedRef.current) setHasPendingRecording(false);
          throw new Error('Rekaman belum berisi video. Tunggu gambar muncul sebelum merekam.');
        }

        const defaultName = `MirrorEuy_${Date.now()}.webm`;
        if (window.electronAPI?.saveRecording) {
          const result = await window.electronAPI.saveRecording({
            defaultName,
            buffer: new Uint8Array(await blob.arrayBuffer()),
            convertToMp4: true,
          });
          if (!result?.success) {
            throw new Error(result?.canceled
              ? 'Penyimpanan dibatalkan. Rekaman masih tersedia; klik Simpan Rekaman untuk mencoba lagi.'
              : result?.error || 'Rekaman belum tersimpan. Coba simpan kembali.');
          }
        } else {
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = defaultName;
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
        pendingRef.current = null;
        if (mountedRef.current) {
          setHasPendingRecording(false);
          setSeconds(0);
        }
        return true;
      } catch (cause) {
        if (mountedRef.current) setError(cause instanceof Error ? cause.message : String(cause));
        return false;
      } finally {
        savingRef.current = null;
        if (mountedRef.current) setIsSaving(false);
      }
    };
    savingRef.current = save();
    return savingRef.current;
  }, []);

  const toggle = useCallback(async () => {
    if (captureRef.current || pendingRef.current) {
      await finalize();
      return;
    }
    if (startingRef.current || savingRef.current) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    startingRef.current = true;
    setError('');
    let stream: MediaStream | null = null;
    try {
      const audio = await getAudioStream();
      if (!mountedRef.current) return;
      stream = canvas.captureStream(60);
      for (const track of audio.getAudioTracks()) stream.addTrack(track);
      const formats = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
      const mimeType = formats.find(format => MediaRecorder.isTypeSupported(format));
      if (!mimeType) throw new Error('Perekaman video tidak didukung oleh aplikasi ini.');
      const recorder = new MediaRecorder(stream, { mimeType });
      const chunks: Blob[] = [];
      const videoTracks = stream.getVideoTracks();
      let resolveFinished!: (blob: Blob) => void;
      const finished = new Promise<Blob>(resolve => { resolveFinished = resolve; });
      recorder.ondataavailable = event => {
        if (event.data.size) chunks.push(event.data);
      };
      recorder.onerror = () => {
        if (mountedRef.current) setError('Perekaman terhenti. Simpan bagian video yang sudah direkam.');
      };
      recorder.onstop = () => {
        for (const track of videoTracks) track.stop();
        resolveFinished(new Blob(chunks, { type: mimeType }));
        if (mountedRef.current) {
          setIsRecording(false);
          setHasPendingRecording(true);
        }
      };
      recorder.start(1000);
      captureRef.current = { recorder, finished };
      setSeconds(0);
      setIsRecording(true);
    } catch (cause) {
      for (const track of stream?.getVideoTracks() ?? []) track.stop();
      if (mountedRef.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      startingRef.current = false;
    }
  }, [canvasRef, finalize, getAudioStream]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Normal disconnect is awaited by App. This also finalizes unexpected unmounts.
      if (captureRef.current || pendingRef.current) void finalize();
    };
  }, [finalize]);

  return { isRecording, isSaving, hasPendingRecording, seconds, error, toggle, finalize };
}
