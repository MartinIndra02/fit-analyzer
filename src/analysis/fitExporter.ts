import { Encoder, Profile } from '@garmin/fitsdk';
import type { ActivityFile, AlignedSeries } from '../types';

const FIT_EPOCH_UNIX = 631065600; // 1989-12-31T00:00:00Z

function toFitTimestamp(unixSec: number): number {
  return Math.max(0, Math.round(unixSec - FIT_EPOCH_UNIX));
}

/**
 * Encodes an aligned track slice into a valid Garmin .FIT binary file
 * suitable for upload to Strava, Intervals.icu, ZwiftPower, or GoldenCheetah.
 */
export function exportTrackToFit(
  activity: ActivityFile,
  aligned: AlignedSeries,
  startIdx: number,
  endIdx: number
): Uint8Array {
  const track = aligned.tracks[activity.id];
  if (!track) {
    throw new Error(`Track "${activity.name}" not found in aligned series.`);
  }

  const s = Math.max(0, startIdx);
  const e = Math.min(aligned.x.length - 1, endIdx);
  const startUnix = aligned.unixTimes[s];
  const endUnix = aligned.unixTimes[e];
  const totalElapsed = Math.max(1, endUnix - startUnix);

  const encoder = new Encoder();
  const write = (mesg: { mesgNum: number } & Record<string, unknown>) =>
    encoder.writeMesg(mesg as Parameters<Encoder['writeMesg']>[0]);

  // 1. file_id
  write({
    mesgNum: Profile.MesgNum.FILE_ID,
    type: 'activity',
    manufacturer: 'development',
    product: 1,
    timeCreated: toFitTimestamp(startUnix),
    serialNumber: 123456,
  });

  // 2. event: timer start
  write({
    mesgNum: Profile.MesgNum.EVENT,
    timestamp: toFitTimestamp(startUnix),
    event: 'timer',
    eventType: 'start',
  });

  // 3. record messages
  let sumP = 0;
  let cntP = 0;
  let maxP = 0;
  let sumHr = 0;
  let cntHr = 0;
  let maxHr = 0;
  let sumCad = 0;
  let cntCad = 0;

  for (let i = s; i <= e; i++) {
    const p = track.power[i];
    const hr = track.heartRate[i];
    const cad = track.cadence[i];
    const spd = track.speed[i];
    const alt = track.altitude[i];
    const bal = track.leftBalance[i];

    if (p === null && hr === null && cad === null && spd === null && alt === null) {
      continue;
    }

    const rec: { mesgNum: number } & Record<string, unknown> = {
      mesgNum: Profile.MesgNum.RECORD,
      timestamp: toFitTimestamp(aligned.unixTimes[i]),
    };

    if (p !== null) {
      const rp = Math.max(0, Math.round(p));
      rec.power = rp;
      sumP += rp;
      cntP++;
      if (rp > maxP) maxP = rp;
    }
    if (hr !== null) {
      const rhr = Math.max(1, Math.min(249, Math.round(hr)));
      rec.heartRate = rhr;
      sumHr += rhr;
      cntHr++;
      if (rhr > maxHr) maxHr = rhr;
    }
    if (cad !== null) {
      const rcad = Math.max(0, Math.min(249, Math.round(cad)));
      rec.cadence = rcad;
      sumCad += rcad;
      cntCad++;
    }
    if (spd !== null) {
      rec.enhancedSpeed = spd / 3.6; // m/s
    }
    if (alt !== null) {
      rec.enhancedAltitude = alt;
    }
    if (bal !== null) {
      // Encode with bit 7 set for right pedal contribution (100 - left)
      const rightPct = Math.max(0, Math.min(100, Math.round(100 - bal)));
      rec.leftRightBalance = 0x80 | rightPct;
    }

    write(rec);
  }

  // 4. event: timer stop
  write({
    mesgNum: Profile.MesgNum.EVENT,
    timestamp: toFitTimestamp(endUnix),
    event: 'timer',
    eventType: 'stopAll',
  });

  // 5. lap
  write({
    mesgNum: Profile.MesgNum.LAP,
    timestamp: toFitTimestamp(endUnix),
    startTime: toFitTimestamp(startUnix),
    totalElapsedTime: totalElapsed,
    totalTimerTime: totalElapsed,
    sport: 'cycling',
    subSport: 'indoorCycling',
    ...(cntP > 0 ? { avgPower: Math.round(sumP / cntP), maxPower: maxP } : {}),
    ...(cntHr > 0 ? { avgHeartRate: Math.round(sumHr / cntHr), maxHeartRate: maxHr } : {}),
    ...(cntCad > 0 ? { avgCadence: Math.round(sumCad / cntCad) } : {}),
  });

  // 6. session
  write({
    mesgNum: Profile.MesgNum.SESSION,
    timestamp: toFitTimestamp(endUnix),
    startTime: toFitTimestamp(startUnix),
    totalElapsedTime: totalElapsed,
    totalTimerTime: totalElapsed,
    sport: 'cycling',
    subSport: 'indoorCycling',
    numLaps: 1,
    ...(cntP > 0 ? { avgPower: Math.round(sumP / cntP), maxPower: maxP } : {}),
    ...(cntHr > 0 ? { avgHeartRate: Math.round(sumHr / cntHr), maxHeartRate: maxHr } : {}),
    ...(cntCad > 0 ? { avgCadence: Math.round(sumCad / cntCad) } : {}),
  });

  // 7. activity
  write({
    mesgNum: Profile.MesgNum.ACTIVITY,
    timestamp: toFitTimestamp(endUnix),
    totalTimerTime: totalElapsed,
    numSessions: 1,
    type: 'manual',
    event: 'activity',
    eventType: 'stop',
  });

  return encoder.close();
}
