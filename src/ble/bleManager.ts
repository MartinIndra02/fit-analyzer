import {
  computeCadenceFromCrank,
  CPS_REQUEST_MANUAL_CALIBRATION,
  encodeFtmsSetSimGrade,
  encodeFtmsSetTargetPower,
  FTMS_REQUEST_CONTROL,
  FTMS_START_OR_RESUME,
  parseCalibrationResponse,
  parseCyclingPowerMeasurement,
  parseHeartRateMeasurement,
  type CalibrationResult,
  type CrankState,
} from './bleParser';

// Standard Bluetooth SIG UUIDs
const CYCLING_POWER_SERVICE = 0x1818;
const CYCLING_POWER_MEASUREMENT = 0x2a63;
const CYCLING_POWER_CONTROL_POINT = 0x2a66;
const HEART_RATE_SERVICE = 0x180d;
const HEART_RATE_MEASUREMENT = 0x2a37;
const FITNESS_MACHINE_SERVICE = 0x1826;
const FTMS_CONTROL_POINT = 0x2ad9;
const BATTERY_SERVICE = 0x180f;
const BATTERY_LEVEL = 0x2a19;

export type SensorKind = 'power' | 'hr';
export type ConnectionState = 'connected' | 'reconnecting' | 'disconnected';

export interface LiveSensorReading {
  power: number | null;
  cadence: number | null;
  leftBalance: number | null;
  heartRate: number | null;
  lastPacketMs: number;
  packetCount: number;
}

export interface ConnectedBleSensor {
  id: string;
  deviceId: string;
  name: string;
  kind: SensorKind;
  color: string;
  connected: boolean;
  connectionState: ConnectionState;
  batteryPct: number | null;
  supportsErg: boolean;
  supportsCalibration: boolean;
  reading: LiveSensorReading;
  disconnect: () => void;
  setErgWatts?: (watts: number) => Promise<void>;
  setSimGrade?: (gradePct: number) => Promise<void>;
  calibrateZeroOffset?: () => Promise<CalibrationResult>;
}

// Minimal Web Bluetooth type declarations for strict TS
interface BleDevice {
  id: string;
  name?: string;
  gatt?: BleRemoteGATTServer;
  addEventListener(type: string, listener: () => void): void;
}

interface BleRemoteGATTServer {
  connected: boolean;
  connect(): Promise<BleRemoteGATTServer>;
  disconnect(): void;
  getPrimaryService(service: number | string): Promise<BleRemoteGATTService>;
}

interface BleRemoteGATTService {
  getCharacteristic(char: number | string): Promise<BleRemoteGATTCharacteristic>;
}

interface BleRemoteGATTCharacteristic {
  value?: DataView;
  startNotifications(): Promise<BleRemoteGATTCharacteristic>;
  readValue(): Promise<DataView>;
  writeValueWithResponse?(value: BufferSource): Promise<void>;
  writeValue(value: BufferSource): Promise<void>;
  addEventListener(type: string, listener: (ev: Event) => void): void;
  removeEventListener(type: string, listener: (ev: Event) => void): void;
}

interface NavigatorBluetooth {
  requestDevice(options: {
    filters?: Array<{ services?: number[] }>;
    optionalServices?: number[];
  }): Promise<BleDevice>;
}

function getBluetooth(): NavigatorBluetooth | null {
  const nav = navigator as Navigator & { bluetooth?: NavigatorBluetooth };
  return nav.bluetooth ?? null;
}

export function isWebBluetoothSupported(): boolean {
  return typeof navigator !== 'undefined' && getBluetooth() !== null;
}

async function writeChar(char: BleRemoteGATTCharacteristic, bytes: Uint8Array): Promise<void> {
  const copy = new Uint8Array(bytes);
  if (char.writeValueWithResponse) {
    await char.writeValueWithResponse(copy);
  } else {
    await char.writeValue(copy);
  }
}

let bleCounter = 1;

export async function connectPowerSensor(
  color: string,
  onUpdate: (sensorId: string, reading: LiveSensorReading) => void,
  onStateChange: (sensorId: string, state: ConnectionState) => void
): Promise<ConnectedBleSensor> {
  const bt = getBluetooth();
  if (!bt) {
    throw new Error('Web Bluetooth is not supported in this browser. Use Chrome or Edge over HTTPS.');
  }

  const device = await bt.requestDevice({
    filters: [{ services: [CYCLING_POWER_SERVICE] }],
    optionalServices: [FITNESS_MACHINE_SERVICE, BATTERY_SERVICE],
  });

  if (!device.gatt) {
    throw new Error(`Device "${device.name ?? 'Power Meter'}" does not expose GATT.`);
  }

  const sensorId = `ble-pwr-${bleCounter++}`;
  let crankState: CrankState | null = null;
  let lastReading: LiveSensorReading = {
    power: null,
    cadence: null,
    leftBalance: null,
    heartRate: null,
    lastPacketMs: 0,
    packetCount: 0,
  };

  let manualDisconnect = false;
  let reconnecting = false;
  let ftmsCtrlChar: BleRemoteGATTCharacteristic | null = null;
  let ftmsControlRequested = false;
  let cpCtrlChar: BleRemoteGATTCharacteristic | null = null;
  let batteryPct: number | null = null;

  const handleCpPacket = (ev: Event) => {
    const target = ev.target as unknown as BleRemoteGATTCharacteristic;
    if (!target.value) return;
    const parsed = parseCyclingPowerMeasurement(target.value);
    if (!parsed) return;

    const nowMs = Date.now();
    let cadence = lastReading.cadence;
    if (parsed.crankRevs !== null && parsed.crankEventTime !== null) {
      const res = computeCadenceFromCrank(
        crankState,
        parsed.crankRevs,
        parsed.crankEventTime,
        nowMs
      );
      crankState = res.nextState;
      if (res.cadence !== null) cadence = res.cadence;
    }

    lastReading = {
      power: parsed.power,
      cadence,
      leftBalance: parsed.leftBalance ?? lastReading.leftBalance,
      heartRate: null,
      lastPacketMs: nowMs,
      packetCount: lastReading.packetCount + 1,
    };
    onUpdate(sensorId, lastReading);
  };

  const attachServices = async (server: BleRemoteGATTServer) => {
    const cps = await server.getPrimaryService(CYCLING_POWER_SERVICE);
    const cpChar = await cps.getCharacteristic(CYCLING_POWER_MEASUREMENT);
    cpChar.addEventListener('characteristicvaluechanged', handleCpPacket);
    await cpChar.startNotifications();

    // Optional: Cycling Power Control Point (0x2A66) for Zero-Offset calibration
    cpCtrlChar = null;
    try {
      cpCtrlChar = await cps.getCharacteristic(CYCLING_POWER_CONTROL_POINT);
    } catch {
      cpCtrlChar = null;
    }

    // Optional: Battery level
    try {
      const batSvc = await server.getPrimaryService(BATTERY_SERVICE);
      const batChar = await batSvc.getCharacteristic(BATTERY_LEVEL);
      const val = await batChar.readValue();
      if (val.byteLength >= 1) batteryPct = val.getUint8(0);
    } catch {
      // optional
    }

    // Optional: FTMS Control Point (0x2AD9) for Slope/Sim & ERG control
    ftmsCtrlChar = null;
    ftmsControlRequested = false;
    try {
      const ftmsSvc = await server.getPrimaryService(FITNESS_MACHINE_SERVICE);
      const ctrl = await ftmsSvc.getCharacteristic(FTMS_CONTROL_POINT);
      // Enable indications on 0x2AD9 per FTMS spec (required by Tacx/Elite & some Wahoo firmwares)
      try {
        await ctrl.startNotifications();
      } catch {
        // some trainers don't require or allow indications
      }
      ftmsCtrlChar = ctrl;
    } catch {
      ftmsCtrlChar = null;
    }
  };

  const server = await device.gatt.connect();
  await attachServices(server);

  const ensureFtmsControl = async () => {
    if (!ftmsCtrlChar) throw new Error('Trainer does not support FTMS control.');
    if (!ftmsControlRequested) {
      await writeChar(ftmsCtrlChar, FTMS_REQUEST_CONTROL);
      try {
        await writeChar(ftmsCtrlChar, FTMS_START_OR_RESUME);
      } catch {
        // optional on some trainers
      }
      ftmsControlRequested = true;
    }
  };

  const supportsErg = ftmsCtrlChar !== null;
  const supportsCalibration = cpCtrlChar !== null;

  const setErgWatts = supportsErg
    ? async (watts: number) => {
        await ensureFtmsControl();
        if (ftmsCtrlChar) await writeChar(ftmsCtrlChar, encodeFtmsSetTargetPower(watts));
      }
    : undefined;

  const setSimGrade = supportsErg
    ? async (gradePct: number) => {
        await ensureFtmsControl();
        if (ftmsCtrlChar) await writeChar(ftmsCtrlChar, encodeFtmsSetSimGrade(gradePct));
      }
    : undefined;

  const calibrateZeroOffset = supportsCalibration
    ? async (): Promise<CalibrationResult> => {
        if (!cpCtrlChar) return { ok: false, message: 'Calibration characteristic unavailable.' };
        try {
          await cpCtrlChar.startNotifications();
        } catch {
          // may already be started
        }
        return new Promise<CalibrationResult>((resolve) => {
          const timeoutId = window.setTimeout(() => {
            cpCtrlChar?.removeEventListener('characteristicvaluechanged', onResp);
            resolve({ ok: false, message: 'Calibration timed out (stop pedaling & retry).' });
          }, 10000);

          const onResp = (ev: Event) => {
            const target = ev.target as unknown as BleRemoteGATTCharacteristic;
            if (!target.value) return;
            const res = parseCalibrationResponse(target.value);
            if (res) {
              window.clearTimeout(timeoutId);
              cpCtrlChar?.removeEventListener('characteristicvaluechanged', onResp);
              resolve(res);
            }
          };

          cpCtrlChar!.addEventListener('characteristicvaluechanged', onResp);
          writeChar(cpCtrlChar!, CPS_REQUEST_MANUAL_CALIBRATION).catch((err) => {
            window.clearTimeout(timeoutId);
            cpCtrlChar?.removeEventListener('characteristicvaluechanged', onResp);
            resolve({
              ok: false,
              message: err instanceof Error ? err.message : 'Failed to send calibration command.',
            });
          });
        });
      }
    : undefined;

  // Auto-reconnect with exponential backoff on unexpected drop
  device.addEventListener('gattserverdisconnected', () => {
    if (manualDisconnect) {
      onStateChange(sensorId, 'disconnected');
      return;
    }
    if (reconnecting) return;
    reconnecting = true;
    onStateChange(sensorId, 'reconnecting');

    const delays = [1500, 3000, 6000];
    (async () => {
      for (const delay of delays) {
        if (manualDisconnect) break;
        await new Promise((r) => window.setTimeout(r, delay));
        if (manualDisconnect || !device.gatt) break;
        try {
          const s = await device.gatt.connect();
          await attachServices(s);
          reconnecting = false;
          onStateChange(sensorId, 'connected');
          return;
        } catch {
          // retry next backoff
        }
      }
      reconnecting = false;
      onStateChange(sensorId, 'disconnected');
    })();
  });

  return {
    id: sensorId,
    deviceId: device.id,
    name: device.name || `Power Meter #${bleCounter - 1}`,
    kind: 'power',
    color,
    connected: true,
    connectionState: 'connected',
    batteryPct,
    supportsErg,
    supportsCalibration,
    reading: lastReading,
    disconnect: () => {
      manualDisconnect = true;
      if (device.gatt?.connected) device.gatt.disconnect();
    },
    setErgWatts,
    setSimGrade,
    calibrateZeroOffset,
  };
}

export async function connectHeartRateSensor(
  onUpdate: (sensorId: string, reading: LiveSensorReading) => void,
  onStateChange: (sensorId: string, state: ConnectionState) => void
): Promise<ConnectedBleSensor> {
  const bt = getBluetooth();
  if (!bt) {
    throw new Error('Web Bluetooth is not supported in this browser. Use Chrome or Edge over HTTPS.');
  }

  const device = await bt.requestDevice({
    filters: [{ services: [HEART_RATE_SERVICE] }],
    optionalServices: [BATTERY_SERVICE],
  });

  if (!device.gatt) {
    throw new Error(`Device "${device.name ?? 'HR Monitor'}" does not expose GATT.`);
  }

  const sensorId = `ble-hr-${bleCounter++}`;
  let manualDisconnect = false;
  let lastReading: LiveSensorReading = {
    power: null,
    cadence: null,
    leftBalance: null,
    heartRate: null,
    lastPacketMs: 0,
    packetCount: 0,
  };
  let batteryPct: number | null = null;

  const handleHrPacket = (ev: Event) => {
    const target = ev.target as unknown as BleRemoteGATTCharacteristic;
    if (!target.value) return;
    const hr = parseHeartRateMeasurement(target.value);
    if (hr === null) return;
    lastReading = {
      power: null,
      cadence: null,
      leftBalance: null,
      heartRate: hr,
      lastPacketMs: Date.now(),
      packetCount: lastReading.packetCount + 1,
    };
    onUpdate(sensorId, lastReading);
  };

  const attachHr = async (server: BleRemoteGATTServer) => {
    const hrSvc = await server.getPrimaryService(HEART_RATE_SERVICE);
    const hrChar = await hrSvc.getCharacteristic(HEART_RATE_MEASUREMENT);
    hrChar.addEventListener('characteristicvaluechanged', handleHrPacket);
    await hrChar.startNotifications();

    try {
      const batSvc = await server.getPrimaryService(BATTERY_SERVICE);
      const batChar = await batSvc.getCharacteristic(BATTERY_LEVEL);
      const val = await batChar.readValue();
      if (val.byteLength >= 1) batteryPct = val.getUint8(0);
    } catch {
      // optional
    }
  };

  const server = await device.gatt.connect();
  await attachHr(server);

  device.addEventListener('gattserverdisconnected', () => {
    if (manualDisconnect) {
      onStateChange(sensorId, 'disconnected');
      return;
    }
    onStateChange(sensorId, 'reconnecting');
    (async () => {
      for (const delay of [1500, 3000, 6000]) {
        if (manualDisconnect) break;
        await new Promise((r) => window.setTimeout(r, delay));
        if (manualDisconnect || !device.gatt) break;
        try {
          const s = await device.gatt.connect();
          await attachHr(s);
          onStateChange(sensorId, 'connected');
          return;
        } catch {
          // retry
        }
      }
      onStateChange(sensorId, 'disconnected');
    })();
  });

  return {
    id: sensorId,
    deviceId: device.id,
    name: device.name || 'HR Monitor',
    kind: 'hr',
    color: '#e11d48',
    connected: true,
    connectionState: 'connected',
    batteryPct,
    supportsErg: false,
    supportsCalibration: false,
    reading: lastReading,
    disconnect: () => {
      manualDisconnect = true;
      if (device.gatt?.connected) device.gatt.disconnect();
    },
  };
}
