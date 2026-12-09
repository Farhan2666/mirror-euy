import type { AirplayState } from './airplay';

export interface SaveRecordingResult {
  success: boolean;
  canceled?: boolean;
  error?: string;
  path?: string;
}

export interface ElectronAPI {
  minimize(): void;
  maximize(): void;
  close(): void;
  onCloseRequested?(callback: () => void): () => void;
  toggleAlwaysOnTop(enable: boolean): Promise<boolean>;
  setFullScreen(enable: boolean): Promise<boolean>;
  setStreamMode(payload: { enable: boolean; aspectW?: number; aspectH?: number }): Promise<boolean>;
  preventSleep(enable: boolean): Promise<boolean>;
  detectUsbDevices(): Promise<{ hasAdb: boolean; devices: Array<{ id: string; name: string; type: 'USB'; status: 'ready' | 'unauthorized'; serial: string }> }>;
  detectWifiDevices(): Promise<{ localIps: string[]; devices: Array<{ id: string; name: string; ip: string; port: number; type: 'WiFi'; status: 'ready' }> }>;
  adbForward(serial: string): Promise<{ success: boolean; port?: number; error?: string }>;
  checkControlAdb(serial: string): Promise<{ ready: boolean }>;
  sendPhoneInput(payload: { type: 'tap' | 'swipe' | 'key' | 'text'; serial: string; [key: string]: unknown }): Promise<{ success: boolean; error?: string }>;
  saveRecording(payload: { defaultName: string; buffer: Uint8Array; convertToMp4: boolean }): Promise<SaveRecordingResult | null>;
  getAirplayStatus(): Promise<AirplayState>;
  startAirplay(): Promise<AirplayState>;
  stopAirplay(): Promise<AirplayState>;
  onAirplayStatus(callback: (state: AirplayState) => void): () => void;
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}
