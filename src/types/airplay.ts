export interface AirplayState {
  available: boolean;
  status: 'stopped' | 'starting' | 'ready' | 'streaming' | 'error';
  receiverName: string;
  pairingCode: string | null;
  wsUrl: string | null;
  deviceName: string | null;
  error: string | null;
}

export const initialAirplayState: AirplayState = {
  available: false,
  status: 'stopped',
  receiverName: 'Mirror Euy',
  pairingCode: null,
  wsUrl: null,
  deviceName: null,
  error: null,
};
