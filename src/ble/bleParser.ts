/**
 * Pure binary decoders for standard Bluetooth SIG GATT fitness characteristics:
 * - Cycling Power Measurement (0x2A63)
 * - Heart Rate Measurement (0x2A37)
 * - FTMS Set Target Power command (0x2AD9)
 */

export interface CrankState {
  lastRevs: number;
  lastEventTime: number; // 1/1024 s ticks (uint16)
  lastUpdatedMs: number;
}

export interface ParsedPowerPacket {
  power: number;
  leftBalance: number | null;
  crankRevs: number | null;
  crankEventTime: number | null;
}

/**
 * Decodes Bluetooth SIG Cycling Power Measurement (UUID 0x2A63).
 */
export function parseCyclingPowerMeasurement(data: DataView): ParsedPowerPacket | null {
  if (data.byteLength < 4) return null;
  const flags = data.getUint16(0, true);
  const power = data.getInt16(2, true);
  let offset = 4;

  let leftBalance: number | null = null;
  // Bit 0: Pedal Power Balance Present (uint8, unit 0.5%)
  if (flags & 0x0001) {
    if (offset + 1 > data.byteLength) return { power, leftBalance, crankRevs: null, crankEventTime: null };
    const rawBal = data.getUint8(offset);
    offset += 1;
    const pct = rawBal * 0.5;
    // Bit 1: Pedal Power Balance Reference (1 = Left, 0 = Unknown)
    leftBalance = pct >= 0 && pct <= 100 ? pct : null;
  }

  // Bit 2: Accumulated Torque Present (uint16)
  if (flags & 0x0004) {
    offset += 2;
  }

  // Bit 4: Wheel Revolution Data Present (uint32 revs + uint16 event time)
  if (flags & 0x0010) {
    offset += 6;
  }

  // Bit 5: Crank Revolution Data Present (uint16 revs + uint16 event time in 1/1024s)
  let crankRevs: number | null = null;
  let crankEventTime: number | null = null;
  if (flags & 0x0020) {
    if (offset + 4 <= data.byteLength) {
      crankRevs = data.getUint16(offset, true);
      crankEventTime = data.getUint16(offset + 2, true);
    }
  }

  return {
    power: Math.max(0, power),
    leftBalance,
    crankRevs,
    crankEventTime,
  };
}

/**
 * Computes instantaneous cadence (RPM) from cumulative crank revolutions and 1/1024s event time.
 * Handles uint16 rollover and coasting timeout.
 */
export function computeCadenceFromCrank(
  prev: CrankState | null,
  crankRevs: number,
  crankEventTime: number,
  nowMs: number
): { cadence: number | null; nextState: CrankState } {
  const nextState: CrankState = {
    lastRevs: crankRevs,
    lastEventTime: crankEventTime,
    lastUpdatedMs: nowMs,
  };

  if (!prev) {
    return { cadence: null, nextState };
  }

  const dRevs = (crankRevs - prev.lastRevs + 65536) % 65536;
  const dTimeTicks = (crankEventTime - prev.lastEventTime + 65536) % 65536;

  if (dRevs === 0 || dTimeTicks === 0) {
    // No new crank revolution; if > 2.5s since last change, cadence is 0 (coasting)
    const elapsedMs = nowMs - prev.lastUpdatedMs;
    return {
      cadence: elapsedMs > 2500 ? 0 : null,
      nextState: prev, // keep previous timestamp until revs actually advance
    };
  }

  const dSec = dTimeTicks / 1024;
  const rpm = (dRevs / dSec) * 60;
  if (rpm < 0 || rpm > 240) {
    return { cadence: null, nextState };
  }
  return { cadence: Math.round(rpm), nextState };
}

/**
 * Decodes Bluetooth SIG Heart Rate Measurement (UUID 0x2A37).
 */
export function parseHeartRateMeasurement(data: DataView): number | null {
  if (data.byteLength < 2) return null;
  const flags = data.getUint8(0);
  const isUint16 = (flags & 0x01) !== 0;
  if (isUint16) {
    if (data.byteLength < 3) return null;
    const hr = data.getUint16(1, true);
    return hr > 0 && hr < 250 ? hr : null;
  }
  const hr = data.getUint8(1);
  return hr > 0 && hr < 250 ? hr : null;
}

/**
 * Encodes FTMS Control Point (0x2AD9) Set Target Power (ERG mode) command.
 * OpCode 0x05 + sint16 LE target watts.
 */
export function encodeFtmsSetTargetPower(watts: number): Uint8Array {
  const clamped = Math.max(0, Math.min(2000, Math.round(watts)));
  const buf = new ArrayBuffer(3);
  const view = new DataView(buf);
  view.setUint8(0, 0x05);
  view.setInt16(1, clamped, true);
  return new Uint8Array(buf);
}

/**
 * Encodes FTMS Control Point (0x2AD9) Set Indoor Bike Simulation Parameters (Slope/Grade mode).
 * OpCode 0x11 + windSpeed (sint16, 0.001 m/s) + grade (sint16, 0.01%) + crr (uint8, 0.0001) + cw (uint8, 0.01 kg/m).
 */
export function encodeFtmsSetSimGrade(gradePct: number): Uint8Array {
  const clamped = Math.max(-10, Math.min(20, gradePct));
  const buf = new ArrayBuffer(7);
  const view = new DataView(buf);
  view.setUint8(0, 0x11);
  view.setInt16(1, 0, true); // wind speed 0 m/s
  view.setInt16(3, Math.round(clamped * 100), true); // grade in 0.01%
  view.setUint8(5, 40); // Crr = 0.0040
  view.setUint8(6, 51); // Cw = 0.51 kg/m
  return new Uint8Array(buf);
}

export const FTMS_REQUEST_CONTROL = new Uint8Array([0x00]);
