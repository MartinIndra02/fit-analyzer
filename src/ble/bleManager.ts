import {
  computeCadenceFromCrank,
  encodeFtmsSetSimGrade,
  encodeFtmsSetTargetPower,
  FTMS_REQUEST_CONTROL,
  parseCyclingPowerMeasurement,
  parseHeartRateMeasurement,
  type CrankState,
} from './bleParser';

// Standard Bluetooth SIG UUIDs
const CYCLING_POWER_SERVICE = 0x1818;
const CYCLING_POWER_MEASUREMENT = 0x2a63;
const HEART_RATE_SERVICE = 0x180d;
const HEART_RATE_MEASUREMENT = 0x2a37;
const FITNESS_MACHINE_SERVICE = 0x1826;
const FTMS_CONTROL_POINT = 0x2ad9;
const BATTERY_SERVICE = 0x180f;
const BATTERY_LEVEL = 0x2a19;

export type SensorKind = 'power' | 'hr';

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
  batteryPct: number | null;
  supportsErg: boolean;
  reading: LiveSensorReading;
  disconnect: () => void;
  setErgWatts?: (watts: number) => Promise<void>;
  setSimGrade?: (gradePct: number) => Promise<void>;
}

// Minimal Web Bluetooth type declarations for strict TS without extra @types package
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

let bleCounter = 1;

export async function connectPowerSensor(
  color: string,
  onUpdate: (sensorId: string, reading: LiveSensorReading) => void,
  onDisconnect: (sensorId: string) => void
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

  const server = await device.gatt.connect();
  const cps = await server.getPrimaryService(CYCLING_POWER_SERVICE);
  const cpChar = await cps.getCharacteristic(CYCLING_POWER_MEASUREMENT);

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

  cpChar.addEventListener('characteristicvaluechanged', (ev: Event) => {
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
  });

  await cpChar.startNotifications();

  // Optional: read battery level
  let batteryPct: number | null = null;
  try {
    const batSvc = await server.getPrimaryService(BATTERY_SERVICE);
    const batChar = await batSvc.getCharacteristic(BATTERY_LEVEL);
    const val = await batChar.readValue();
    if (val.byteLength >= 1) batteryPct = val.getUint8(0);
  } catch {
    // Battery service optional
  }

  // Optional: detect FTMS Control Point for Slope/Sim & ERG control (e.g. Wahoo KICKR)
  let supportsErg = false;
  let setErgWatts: ((watts: number) => Promise<void>) | undefined;
  let setSimGrade: ((gradePct: number) => Promise<void>) | undefined;
  try {
    const ftmsSvc = await server.getPrimaryService(FITNESS_MACHINE_SERVICE);
    const ctrlChar = await ftmsSvc.getCharacteristic(FTMS_CONTROL_POINT);
    let controlRequested = false;

    const writeCmd = async (bytes: Uint8Array) => {
      const copy = new Uint8Array(bytes);
      if (ctrlChar.writeValueWithResponse) {
        await ctrlChar.writeValueWithResponse(copy);
      } else {
        await ctrlChar.writeValue(copy);
      }
    };

    const ensureControl = async () => {
      if (!controlRequested) {
        await writeCmd(FTMS_REQUEST_CONTROL);
        controlRequested = true;
      }
    };

    supportsErg = true;
    setErgWatts = async (watts: number) => {
      await ensureControl();
      await writeCmd(encodeFtmsSetTargetPower(watts));
    };
    setSimGrade = async (gradePct: number) => {
      await ensureControl();
      await writeCmd(encodeFtmsSetSimGrade(gradePct));
    };
  } catch {
    // Sensor is a pure power meter (e.g. Magene PES), no FTMS control
  }

  device.addEventListener('gattserverdisconnected', () => {
    onDisconnect(sensorId);
  });

  return {
    id: sensorId,
    deviceId: device.id,
    name: device.name || `Power Meter #${bleCounter - 1}`,
    kind: 'power',
    color,
    connected: true,
    batteryPct,
    supportsErg,
    reading: lastReading,
    disconnect: () => {
      if (server.connected) server.disconnect();
    },
    setErgWatts,
    setSimGrade,
  };
}

export async function connectHeartRateSensor(
  onUpdate: (sensorId: string, reading: LiveSensorReading) => void,
  onDisconnect: (sensorId: string) => void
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

  const server = await device.gatt.connect();
  const hrSvc = await server.getPrimaryService(HEART_RATE_SERVICE);
  const hrChar = await hrSvc.getCharacteristic(HEART_RATE_MEASUREMENT);

  const sensorId = `ble-hr-${bleCounter++}`;
  let lastReading: LiveSensorReading = {
    power: null,
    cadence: null,
    leftBalance: null,
    heartRate: null,
    lastPacketMs: 0,
    packetCount: 0,
  };

  hrChar.addEventListener('characteristicvaluechanged', (ev: Event) => {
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
  });

  await hrChar.startNotifications();

  let batteryPct: number | null = null;
  try {
    const batSvc = await server.getPrimaryService(BATTERY_SERVICE);
    const batChar = await batSvc.getCharacteristic(BATTERY_LEVEL);
    const val = await batChar.readValue();
    if (val.byteLength >= 1) batteryPct = val.getUint8(0);
  } catch {
    // optional
  }

  device.addEventListener('gattserverdisconnected', () => {
    onDisconnect(sensorId);
  });

  return {
    id: sensorId,
    deviceId: device.id,
    name: device.name || 'HR Monitor',
    kind: 'hr',
    color: '#e11d48',
    connected: true,
    batteryPct,
    supportsErg: false,
    reading: lastReading,
    disconnect: () => {
      if (server.connected) server.disconnect();
    },
  };
}
