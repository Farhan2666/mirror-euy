import React, { useEffect, useRef, useState } from 'react';
import { Apple, Loader2, Monitor, Power, RefreshCw, Wifi } from 'lucide-react';
import { initialAirplayState, type AirplayState } from '../types/airplay';
import type { MirrorSession } from '../types/session';

export const AirplayConnect: React.FC<{ onConnect: (session: MirrorSession) => void }> = ({ onConnect }) => {
  const [receiver, setReceiver] = useState<AirplayState>(initialAirplayState);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState('');
  const openedRef = useRef<string | null>(null);
  const api = window.electronAPI;

  useEffect(() => {
    let active = true;
    let receivedEvent = false;
    if (!api?.getAirplayStatus || !api?.onAirplayStatus) {
      setLoading(false);
      setLocalError('Koneksi iPhone tersedia di aplikasi Mirror Euy untuk Windows.');
      return;
    }
    const unsubscribe = api.onAirplayStatus(state => {
      if (!active) return;
      receivedEvent = true;
      setReceiver(state);
      setLoading(false);
    });
    void api.getAirplayStatus().then(state => {
      if (active && !receivedEvent) setReceiver(state);
    }).catch(error => {
      if (active) setLocalError(error instanceof Error ? error.message : String(error));
    }).finally(() => { if (active) setLoading(false); });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [api]);

  useEffect(() => {
    if (receiver.status !== 'streaming' || !receiver.wsUrl || openedRef.current === receiver.wsUrl) return;
    openedRef.current = receiver.wsUrl;
    onConnect({
      id: `ios-${Date.now()}`,
      platform: 'ios',
      deviceName: receiver.deviceName || 'iPhone',
      wsUrl: receiver.wsUrl,
      connectionType: 'WiFi',
      isDemo: false,
    });
  }, [receiver, onConnect]);

  const start = async () => {
    if (!api?.startAirplay || busy) return;
    setBusy(true);
    setLocalError('');
    openedRef.current = null;
    try { setReceiver(await api.startAirplay()); }
    catch (error) { setLocalError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };

  const stop = async () => {
    if (!api?.stopAirplay || busy) return;
    setBusy(true);
    setLocalError('');
    try { setReceiver(await api.stopAirplay()); }
    catch (error) { setLocalError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };

  const ready = receiver.status === 'ready' || receiver.status === 'streaming';
  const starting = receiver.status === 'starting' || busy;
  const error = localError || receiver.error;

  return (
    <div className="flex-1 overflow-y-auto p-8 bg-brand-navy text-[#E2F8F5]">
      <div className="max-w-3xl mx-auto">
        <div className="flex gap-4 items-center mb-6">
          <div className="p-4 rounded-2xl bg-brand/15 border border-brand/30"><Apple className="w-8 h-8 text-brand-light" /></div>
          <div>
            <h1 className="text-xl font-semibold">Hubungkan iPhone dengan AirPlay</h1>
            <p className="text-sm text-[#94B8C4] mt-1">Tampilkan layar dan suara iPhone di PC, tanpa aplikasi tambahan di iPhone.</p>
          </div>
        </div>

        <div className="rounded-2xl bg-brand-navy-light border border-brand-navy-border p-6">
          <div className="flex items-start justify-between gap-5">
            <div>
              <p className="text-xs text-brand-cyan/75 uppercase tracking-wide">Nama PC di Pencerminan Layar</p>
              <p className="text-2xl font-semibold mt-2 break-words">{receiver.receiverName || 'Mirror Euy'}</p>
              <p role="status" className={`text-sm mt-2 ${ready ? 'text-brand-light' : 'text-[#94B8C4]'}`}>
                {loading ? 'Memeriksa penerima AirPlay...' : starting ? 'Menyiapkan koneksi...' : ready ? 'Siap menerima iPhone' : receiver.available ? 'Penerima belum diaktifkan' : 'Penerima AirPlay belum tersedia dalam instalasi ini'}
              </p>
            </div>
            <Monitor className="w-9 h-9 text-brand-cyan shrink-0" />
          </div>

          {receiver.pairingCode && (
            <div className="mt-5 px-4 py-3 bg-brand-navy border border-brand/40 rounded-xl">
              <p className="text-xs text-[#94B8C4]">Masukkan kode ini jika diminta di iPhone</p>
              <p className="text-3xl font-mono tracking-[0.2em] text-brand-light mt-1" aria-label={`Kode AirPlay ${receiver.pairingCode}`}>{receiver.pairingCode}</p>
            </div>
          )}

          {error && <p role="alert" className="mt-4 text-sm text-red-300 rounded-lg bg-red-500/10 border border-red-500/25 p-3">{error}</p>}

          <div className="flex gap-3 mt-5">
            <button onClick={ready ? stop : start} disabled={loading || starting || (!receiver.available && !ready)} className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-brand text-brand-navy font-semibold hover:bg-brand-light disabled:opacity-50 disabled:cursor-not-allowed transition-colors">
              {starting ? <Loader2 className="w-4 h-4 animate-spin" /> : ready ? <Power className="w-4 h-4" /> : receiver.status === 'error' ? <RefreshCw className="w-4 h-4" /> : <Wifi className="w-4 h-4" />}
              {starting ? 'Menyiapkan...' : ready ? 'Matikan Penerima' : receiver.status === 'error' ? 'Coba Lagi' : 'Aktifkan AirPlay'}
            </button>
          </div>
        </div>

        <ol className="mt-6 grid gap-3">
          {[
            ['Sambungkan ke jaringan yang sama', 'Hubungkan iPhone dan PC ke WiFi atau jaringan lokal yang sama.'],
            ['Aktifkan AirPlay di sini', 'Tunggu sampai status penerima menunjukkan siap.'],
            ['Buka Pusat Kontrol di iPhone', `Ketuk Pencerminan Layar (Screen Mirroring), lalu pilih ${receiver.receiverName || 'Mirror Euy'}.`],
          ].map(([title, description], index) => (
            <li key={title} className="flex items-start gap-3 p-4 rounded-xl border border-brand-navy-border">
              <span className="w-7 h-7 shrink-0 rounded-full bg-brand/20 text-brand-light flex items-center justify-center text-sm font-semibold">{index + 1}</span>
              <div><p className="text-sm font-medium">{title}</p><p className="text-sm text-[#94B8C4] mt-1">{description}</p></div>
            </li>
          ))}
        </ol>
        <p className="mt-5 text-xs text-[#94B8C4]">iPhone dikendalikan dari layar iPhone. Di PC kamu bisa melihat, merekam, mengambil screenshot, dan memakai Mode OBS.</p>
      </div>
    </div>
  );
};
