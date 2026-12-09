import type { ElectronAPI } from '../types/electron';

/** A missing ADB installation or failed WiFi scan must not discard the other route. */
export async function scanAndroidDevices(api?: Pick<ElectronAPI, 'detectUsbDevices' | 'detectWifiDevices'>) {
  const [usb, wifi] = await Promise.allSettled([
    Promise.resolve().then(() => api?.detectUsbDevices?.() ?? { hasAdb: false, devices: [] }),
    Promise.resolve().then(() => api?.detectWifiDevices?.() ?? { localIps: [], devices: [] }),
  ]);
  return { usb, wifi };
}
