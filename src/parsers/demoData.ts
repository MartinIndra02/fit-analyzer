import type { ActivityFile, SamplePoint } from '../types';
import { TRACK_COLORS } from './parseActivity';

/**
 * Generates two realistic 35-minute dual-recorded indoor cycling activities:
 * 1) "Magene PES P505 (Crank)" — reference crank power meter
 * 2) "Wahoo KICKR (MyWhoosh)" — smart trainer with realistic -2.4% drivetrain loss,
 *    slight thermal drift (+3W over 35 min), 3-second clock offset, and 2 short dropouts.
 */
export function generateDemoActivities(): ActivityFile[] {
  const duration = 2100; // 35 minutes
  const baseStart = Math.floor(Date.now() / 1000) - duration - 600;

  // Deterministic pseudo-random generator
  let seed = 421337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };
  const gauss = () => (rand() + rand() + rand() - 1.5) * 2;

  const crankSamples: SamplePoint[] = [];
  const trainerSamples: SamplePoint[] = [];

  for (let t = 0; t <= duration; t++) {
    // Structured workout profile: warmup, 3x4min threshold, 2x30s sprints, cooldown
    let targetW = 165;
    let targetCad = 86;
    if (t < 300) {
      // Warmup ramp 120 -> 190W
      targetW = 120 + (t / 300) * 70;
      targetCad = 82 + (t / 300) * 8;
    } else if (t >= 360 && t < 600) {
      // Interval 1: 275W
      targetW = 275;
      targetCad = 92;
    } else if (t >= 720 && t < 960) {
      // Interval 2: 290W
      targetW = 290;
      targetCad = 94;
    } else if (t >= 1080 && t < 1320) {
      // Interval 3: 305W
      targetW = 305;
      targetCad = 95;
    } else if ((t >= 1440 && t < 1470) || (t >= 1590 && t < 1620)) {
      // Two 30s sprints: 520W & 580W
      targetW = t < 1500 ? 520 : 580;
      targetCad = 108;
    } else if (t >= 1740) {
      // Cooldown 160 -> 100W
      targetW = 160 - ((t - 1740) / 360) * 60;
      targetCad = 80;
    } else if (t >= 600 && t < 620) {
      // Short coasting break
      targetW = 0;
      targetCad = 0;
    }

    const noise = targetW > 0 ? gauss() * 7 : 0;
    const crankW = Math.max(0, Math.round(targetW + noise));
    const hr = Math.round(
      Math.min(186, Math.max(105, 112 + targetW * 0.16 + Math.sin(t / 90) * 3 + gauss() * 0.8))
    );
    const cad = targetCad > 0 ? Math.max(0, Math.round(targetCad + gauss() * 1.5)) : 0;
    const spd = crankW > 0 ? Number((18 + Math.pow(crankW, 0.42) * 2.1).toFixed(1)) : 0;
    const alt = Number((250 + Math.sin(t / 240) * 35).toFixed(1));
    const bal = crankW > 40 ? Math.round(49 + Math.sin(t / 120) * 1.5 + gauss() * 0.6) : null;

    crankSamples.push({
      timestamp: baseStart + t,
      elapsed: t,
      power: crankW,
      heartRate: hr,
      cadence: cad,
      speed: spd,
      altitude: alt,
      distance: null,
      leftBalance: bal,
      temperature: 21,
    });

    // Simulate trainer: -2.4% drivetrain loss, +3.5W gradual thermal drift, small noise,
    // 2 short dropouts around t=850..853 and t=1500..1502, and +3s clock shift
    const isDropout = (t >= 850 && t <= 853) || (t >= 1500 && t <= 1502);
    const drift = (t / duration) * 3.5;
    const trainerW = isDropout
      ? null
      : crankW === 0
      ? 0
      : Math.max(0, Math.round(crankW * 0.976 + drift + gauss() * 3.5));

    trainerSamples.push({
      timestamp: baseStart + t + 3, // 3-second clock offset to demonstrate auto-align!
      elapsed: t,
      power: trainerW,
      heartRate: hr,
      cadence: cad > 0 ? Math.max(0, cad + Math.round(gauss() * 0.7)) : 0,
      speed: spd,
      altitude: alt,
      distance: null,
      leftBalance: null,
      temperature: null,
    });
  }

  const buildDemo = (
    id: string,
    name: string,
    creator: string,
    color: string,
    samples: SamplePoint[],
    hasBalance: boolean
  ): ActivityFile => {
    const startTime = samples[0].timestamp;
    const endTime = samples[samples.length - 1].timestamp;
    const len = endTime - startTime + 1;
    const timestamps = new Float64Array(len);
    const power: (number | null)[] = new Array(len).fill(null);
    const heartRate: (number | null)[] = new Array(len).fill(null);
    const cadence: (number | null)[] = new Array(len).fill(null);
    const speed: (number | null)[] = new Array(len).fill(null);
    const altitude: (number | null)[] = new Array(len).fill(null);
    const leftBalance: (number | null)[] = new Array(len).fill(null);
    const temperature: (number | null)[] = new Array(len).fill(null);

    for (let i = 0; i < len; i++) {
      const s = samples[i];
      timestamps[i] = s.timestamp;
      power[i] = s.power;
      heartRate[i] = s.heartRate;
      cadence[i] = s.cadence;
      speed[i] = s.speed;
      altitude[i] = s.altitude;
      leftBalance[i] = s.leftBalance;
      temperature[i] = s.temperature;
    }

    return {
      id,
      name,
      fileName: `${name}.fit`,
      format: 'demo',
      color,
      offsetSec: 0,
      scalePct: 100,
      powerOffsetW: 0,
      visible: true,
      startTime,
      endTime,
      durationSec: len - 1,
      grid: { timestamps, power, heartRate, cadence, speed, altitude, leftBalance, temperature },
      rawRecordCount: samples.length,
      missingSeconds: 0,
      hasPower: true,
      hasHr: true,
      hasCadence: true,
      hasSpeed: true,
      hasAltitude: true,
      hasBalance,
      creator,
      devices: [],
      laps: [],
    };
  };

  return [
    buildDemo('demo-crank', 'Magene PES P505 (Demo)', 'Garmin Edge / Magene PES', TRACK_COLORS[0], crankSamples, true),
    buildDemo('demo-trainer', 'Wahoo KICKR (Demo)', 'MyWhoosh / Wahoo KICKR', TRACK_COLORS[1], trainerSamples, false),
  ];
}
