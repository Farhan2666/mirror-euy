export interface MirrorSession {
  id: string;
  platform: 'android' | 'ios';
  deviceName: string;
  wsUrl: string;
  isDemo: boolean;
  connectionType: 'USB' | 'WiFi';
  adbSerial?: string;
}

/** Only the Android device explicitly selected over USB may receive input. */
export function canControlSession(session: MirrorSession): boolean {
  return session.platform === 'android' && session.connectionType === 'USB' && !session.isDemo && !!session.adbSerial;
}
