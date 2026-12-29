import { describe, expect, it } from 'vitest';
import {
  computeCadenceFromCrank,
  encodeFtmsSetSimGrade,
  encodeFtmsSetTargetPower,
  parseCalibrationResponse,
  parseCyclingPowerMeasurement,
  parseHeartRateMeasurement,
} from './bleParser';

describe('BLE GATT decoders', () => {
  it('decodes Cycling Power Measurement (0x2A63) with balance and crank revs', () => {
    // flags: bit0 (balance) | bit1 (left ref) | bit5 (crank rev) = 0x0023
    const buf = new ArrayBuffer(9);
    const view = new DataView(buf);
    view.setUint16(0, 0x0023, true);
    view.setInt16(2, 265, true); // 265 W
    view.setUint8(4, 98); // 49.0% L
    view.setUint16(5, 120, true); // crank revs
    view.setUint16(7, 2048, true); // event time (2.0s)

    const parsed = parseCyclingPowerMeasurement(view);
    expect(parsed).toEqual({
      power: 265,
      leftBalance: 49,
      crankRevs: 120,
      crankEventTime: 2048,
    });
  });

  it('computes exact cadence with uint16 rollover', () => {
    const first = computeCadenceFromCrank(null, 65535, 65024, 1000);
    expect(first.cadence).toBeNull();
    // +3 revs in 2048 ticks (2.0s) -> 90 rpm
    const second = computeCadenceFromCrank(first.nextState, 2, (65024 + 2048) % 65536, 3000);
    expect(second.cadence).toBe(90);
  });

  it('decodes Heart Rate Measurement (0x2A37) for uint8 and uint16', () => {
    const b8 = new DataView(new Uint8Array([0x00, 148]).buffer);
    expect(parseHeartRateMeasurement(b8)).toBe(148);

    const b16 = new DataView(new Uint8Array([0x01, 162, 0]).buffer);
    expect(parseHeartRateMeasurement(b16)).toBe(162);
  });

  it('encodes FTMS Set Target Power (0x2AD9)', () => {
    const cmd = encodeFtmsSetTargetPower(250);
    const view = new DataView(cmd.buffer);
    expect(view.getUint8(0)).toBe(0x05);
    expect(view.getInt16(1, true)).toBe(250);
  });

  it('encodes FTMS Set Indoor Bike Simulation Grade (0x11)', () => {
    const cmd = encodeFtmsSetSimGrade(3.5);
    const view = new DataView(cmd.buffer);
    expect(cmd.byteLength).toBe(7);
    expect(view.getUint8(0)).toBe(0x11);
    expect(view.getInt16(1, true)).toBe(0);
    expect(view.getInt16(3, true)).toBe(350);
    expect(view.getUint8(5)).toBe(40);
    expect(view.getUint8(6)).toBe(51);
  });

  it('decodes Cycling Power Control Point (0x2A66) zero-offset response', () => {
    const okBuf = new ArrayBuffer(5);
    const v = new DataView(okBuf);
    v.setUint8(0, 0x20);
    v.setUint8(1, 0x0c);
    v.setUint8(2, 0x01);
    v.setInt16(3, 512, true);
    expect(parseCalibrationResponse(v)).toEqual({
      ok: true,
      offset: 512,
      message: 'Zero-offset OK (512)',
    });

    const failView = new DataView(new Uint8Array([0x20, 0x0c, 0x04]).buffer);
    expect(parseCalibrationResponse(failView)?.ok).toBe(false);
  });
});
