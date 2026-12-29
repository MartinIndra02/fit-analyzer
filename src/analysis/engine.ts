import type {
  ActivityFile,
  AlignedSeries,
  AlignmentMode,
  CadenceBucketStat,
  MetricKey,
  MmpRow,
  PowerBucketStat,
  PowerZoneBucket,
  TrackSummaryStats,
  TrackTrainingImpact,
} from '../types';

const ALL_METRICS: MetricKey[] = [
  'power',
  'heartRate',
  'cadence',
  'speed',
  'altitude',
  'leftBalance',
];

export const MMP_DURATIONS: { sec: number; label: string }[] = [
  { sec: 1, label: '1s' },
  { sec: 5, label: '5s' },
  { sec: 10, label: '10s' },
  { sec: 15, label: '15s' },
  { sec: 30, label: '30s' },
  { sec: 60, label: '1m' },
  { sec: 120, label: '2m' },
  { sec: 180, label: '3m' },
  { sec: 300, label: '5m' },
  { sec: 600, label: '10m' },
  { sec: 900, label: '15m' },
  { sec: 1200, label: '20m' },
  { sec: 1800, label: '30m' },
  { sec: 3600, label: '60m' },
];

export const POWER_BUCKETS: { label: string; minW: number; maxW: number }[] = [
  { label: '1–100 W', minW: 1, maxW: 100 },
  { label: '100–175 W', minW: 100, maxW: 175 },
  { label: '175–250 W', minW: 175, maxW: 250 },
  { label: '250–325 W', minW: 250, maxW: 325 },
  { label: '325–450 W', minW: 325, maxW: 450 },
  { label: '450+ W', minW: 450, maxW: Infinity },
];

export const CADENCE_BUCKETS: { label: string; minRpm: number; maxRpm: number }[] = [
  { label: '< 70 rpm', minRpm: 1, maxRpm: 70 },
  { label: '70–85 rpm', minRpm: 70, maxRpm: 85 },
  { label: '85–95 rpm', minRpm: 85, maxRpm: 95 },
  { label: '95–110 rpm', minRpm: 95, maxRpm: 110 },
  { label: '110+ rpm', minRpm: 110, maxRpm: Infinity },
];

export const COGGAN_ZONES: { zone: string; name: string; minPct: number; maxPct: number }[] = [
  { zone: 'Z1', name: 'Recovery', minPct: 0, maxPct: 55 },
  { zone: 'Z2', name: 'Endurance', minPct: 55, maxPct: 75 },
  { zone: 'Z3', name: 'Tempo', minPct: 75, maxPct: 90 },
  { zone: 'Z4', name: 'Threshold', minPct: 90, maxPct: 105 },
  { zone: 'Z5', name: 'VO2max', minPct: 105, maxPct: 120 },
  { zone: 'Z6', name: 'Anaerobic', minPct: 120, maxPct: 150 },
  { zone: 'Z7', name: 'Neuromuscular', minPct: 150, maxPct: Infinity },
];

export interface AlignmentResult {
  series: AlignedSeries;
  effectiveMode: AlignmentMode;
  fellBackToElapsed: boolean;
}

export function alignActivities(
  activities: ActivityFile[],
  mode: AlignmentMode
): AlignmentResult {
  if (activities.length === 0) {
    return {
      series: { x: [], unixTimes: [], tracks: {} },
      effectiveMode: mode,
      fellBackToElapsed: false,
    };
  }

  let effectiveMode: AlignmentMode = mode;
  let fellBackToElapsed = false;

  if (mode === 'timestamp') {
    let minTs = Infinity;
    let maxTs = -Infinity;
    for (const a of activities) {
      minTs = Math.min(minTs, a.startTime + a.offsetSec);
      maxTs = Math.max(maxTs, a.endTime + a.offsetSec);
    }
    // If files are > 24 hours apart, timestamp alignment would create a massive empty gap
    if (maxTs - minTs > 86400) {
      effectiveMode = 'elapsed';
      fellBackToElapsed = true;
    }
  }

  let origin: number;
  let totalLen: number;

  if (effectiveMode === 'timestamp') {
    let minTs = Infinity;
    let maxTs = -Infinity;
    for (const a of activities) {
      minTs = Math.min(minTs, a.startTime + a.offsetSec);
      maxTs = Math.max(maxTs, a.endTime + a.offsetSec);
    }
    origin = minTs;
    totalLen = Math.max(1, Math.round(maxTs - minTs) + 1);
  } else {
    let minStart = Infinity;
    let maxEnd = -Infinity;
    for (const a of activities) {
      minStart = Math.min(minStart, a.offsetSec);
      maxEnd = Math.max(maxEnd, a.offsetSec + a.durationSec);
    }
    origin = minStart;
    totalLen = Math.max(1, Math.round(maxEnd - minStart) + 1);
  }

  const x = new Array<number>(totalLen);
  const unixTimes = new Array<number>(totalLen);
  for (let i = 0; i < totalLen; i++) {
    x[i] = i;
    unixTimes[i] = effectiveMode === 'timestamp' ? origin + i : activities[0].startTime + i;
  }

  const tracks: AlignedSeries['tracks'] = {};
  for (const act of activities) {
    const startIdx =
      effectiveMode === 'timestamp'
        ? Math.round(act.startTime + act.offsetSec - origin)
        : Math.round(act.offsetSec - origin);

    const metricMap = {} as Record<MetricKey, (number | null)[]>;
    const hasCalib = act.scalePct !== 100 || act.powerOffsetW !== 0;
    const scaleFactor = act.scalePct / 100;
    for (const m of ALL_METRICS) {
      const arr = new Array<number | null>(totalLen).fill(null);
      const src = act.grid[m];
      for (let j = 0; j < src.length; j++) {
        const dstIdx = startIdx + j;
        if (dstIdx >= 0 && dstIdx < totalLen) {
          const val = src[j];
          if (m === 'power' && hasCalib && val !== null) {
            arr[dstIdx] = val === 0 ? 0 : Math.max(0, val * scaleFactor + act.powerOffsetW);
          } else {
            arr[dstIdx] = val;
          }
        }
      }
      metricMap[m] = arr;
    }
    tracks[act.id] = metricMap;
  }

  return {
    series: { x, unixTimes, tracks },
    effectiveMode,
    fellBackToElapsed,
  };
}

/**
 * Centered moving average preserving nulls at dropout points.
 * Centered smoothing avoids introducing a N/2-second phase shift when comparing sensors.
 */
export function smoothSeries(
  values: (number | null)[],
  windowSec: number
): (number | null)[] {
  if (windowSec <= 1) return values;
  const n = values.length;
  const out = new Array<number | null>(n).fill(null);
  const halfLeft = Math.floor((windowSec - 1) / 2);
  const halfRight = windowSec - 1 - halfLeft;

  // Prefix sums of values and valid counts for O(N) centered rolling average
  const prefSum = new Float64Array(n + 1);
  const prefCnt = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (v !== null) {
      prefSum[i + 1] = prefSum[i] + v;
      prefCnt[i + 1] = prefCnt[i] + 1;
    } else {
      prefSum[i + 1] = prefSum[i];
      prefCnt[i + 1] = prefCnt[i];
    }
  }

  for (let i = 0; i < n; i++) {
    if (values[i] === null) {
      out[i] = null;
      continue;
    }
    const l = Math.max(0, i - halfLeft);
    const r = Math.min(n - 1, i + halfRight);
    const cnt = prefCnt[r + 1] - prefCnt[l];
    if (cnt > 0) {
      out[i] = (prefSum[r + 1] - prefSum[l]) / cnt;
    }
  }
  return out;
}

/**
 * Finds integer second offset for `target` that maximizes Pearson correlation
 * with `ref` on power (or HR fallback).
 */
export function findOptimalOffset(
  ref: ActivityFile,
  target: ActivityFile,
  mode: AlignmentMode,
  maxLagSec = 120
): { offsetSec: number; correlation: number; overlap: number } {
  const metric: MetricKey = ref.hasPower && target.hasPower ? 'power' : 'heartRate';
  const refArr = ref.grid[metric];
  const tgtArr = target.grid[metric];

  // Base shift between indices when target.offsetSec === 0:
  // ref index i corresponds to target index j = i + baseShift - targetOffset
  const baseShift =
    mode === 'timestamp'
      ? ref.startTime + ref.offsetSec - target.startTime
      : ref.offsetSec;

  let bestOffset = target.offsetSec;
  let bestR = -Infinity;
  let bestOverlap = 0;

  // Search around current offsetSec
  const center = target.offsetSec;
  const minOff = center - maxLagSec;
  const maxOff = center + maxLagSec;

  for (let off = minOff; off <= maxOff; off++) {
    const shift = baseShift - off;
    const iStart = Math.max(0, -shift);
    const iEnd = Math.min(refArr.length - 1, tgtArr.length - 1 - shift);
    if (iEnd - iStart < 30) continue;

    let count = 0;
    let sumX = 0;
    let sumY = 0;
    let sumXX = 0;
    let sumYY = 0;
    let sumXY = 0;

    for (let i = iStart; i <= iEnd; i++) {
      const x = refArr[i];
      const y = tgtArr[i + shift];
      if (x === null || y === null) continue;
      count++;
      sumX += x;
      sumY += y;
      sumXX += x * x;
      sumYY += y * y;
      sumXY += x * y;
    }

    if (count < 30) continue;
    const num = count * sumXY - sumX * sumY;
    const denX = count * sumXX - sumX * sumX;
    const denY = count * sumYY - sumY * sumY;
    if (denX <= 0 || denY <= 0) continue;
    const r = num / Math.sqrt(denX * denY);
    if (r > bestR) {
      bestR = r;
      bestOffset = off;
      bestOverlap = count;
    }
  }

  return {
    offsetSec: bestOffset,
    correlation: Number.isFinite(bestR) && bestR > -Infinity ? bestR : 0,
    overlap: bestOverlap,
  };
}

/**
 * Standard Coggan Normalized Power (NP):
 * 30-second rolling average -> 4th power -> mean -> 4th root.
 */
export function computeNormalizedPower(
  power: (number | null)[],
  startIdx: number,
  endIdx: number
): number | null {
  const len = endIdx - startIdx + 1;
  if (len < 30) return null;

  let sum30 = 0;
  let valid30 = 0;
  let sumPow4 = 0;
  let countPow4 = 0;

  for (let i = startIdx; i <= endIdx; i++) {
    const vIn = power[i];
    if (vIn !== null) {
      sum30 += vIn;
      valid30++;
    }
    const outIdx = i - 30;
    if (outIdx >= startIdx) {
      const vOut = power[outIdx];
      if (vOut !== null) {
        sum30 -= vOut;
        valid30--;
      }
    }
    if (i - startIdx >= 29 && valid30 >= 15) {
      const avg30 = sum30 / valid30;
      const p2 = avg30 * avg30;
      sumPow4 += p2 * p2;
      countPow4++;
    }
  }

  if (countPow4 === 0) return null;
  return Math.pow(sumPow4 / countPow4, 0.25);
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function computeTrackStats(
  aligned: AlignedSeries,
  refId: string,
  activityId: string,
  startIdx: number,
  endIdx: number,
  minPowerForDrift = 50,
  steadyStateOnly = false
): TrackSummaryStats {
  const track = aligned.tracks[activityId];
  const ref = aligned.tracks[refId];

  const s = Math.max(0, startIdx);
  const e = Math.min(aligned.x.length - 1, endIdx);
  const samples = Math.max(0, e - s + 1);

  const pArr = track?.power ?? [];
  const hrArr = track?.heartRate ?? [];
  const cadArr = track?.cadence ?? [];
  const spdArr = track?.speed ?? [];
  const balArr = track?.leftBalance ?? [];

  // Determine first & last non-null sample inside [s, e] to count true dropouts (not leading/trailing non-overlap)
  let firstActive = -1;
  let lastActive = -1;
  for (let i = s; i <= e; i++) {
    if (pArr[i] !== null || hrArr[i] !== null || cadArr[i] !== null) {
      if (firstActive === -1) firstActive = i;
      lastActive = i;
    }
  }

  let validPower = 0;
  let zeroPower = 0;
  let dropouts = 0;
  let sumP = 0;
  let sumPNonZero = 0;
  let cntPNonZero = 0;
  let maxP = -Infinity;

  let sumHr = 0;
  let cntHr = 0;
  let maxHr = -Infinity;

  let sumCad = 0;
  let cntCad = 0;
  let sumCadNZ = 0;
  let cntCadNZ = 0;

  let sumSpd = 0;
  let cntSpd = 0;

  let sumBal = 0;
  let cntBal = 0;

  for (let i = s; i <= e; i++) {
    const p = pArr[i];
    if (p !== null) {
      validPower++;
      sumP += p;
      if (p === 0) zeroPower++;
      else {
        sumPNonZero += p;
        cntPNonZero++;
      }
      if (p > maxP) maxP = p;
    } else if (firstActive !== -1 && i >= firstActive && i <= lastActive) {
      dropouts++;
    }

    const hr = hrArr[i];
    if (hr !== null) {
      sumHr += hr;
      cntHr++;
      if (hr > maxHr) maxHr = hr;
    }

    const cad = cadArr[i];
    if (cad !== null) {
      sumCad += cad;
      cntCad++;
      if (cad > 0) {
        sumCadNZ += cad;
        cntCadNZ++;
      }
    }

    const spd = spdArr[i];
    if (spd !== null) {
      sumSpd += spd;
      cntSpd++;
    }

    const bal = balArr[i];
    if (bal !== null) {
      sumBal += bal;
      cntBal++;
    }
  }

  // Paired comparison vs Reference
  let overlapSamples = 0;
  let meanBiasW: number | null = null;
  let meanBiasPct: number | null = null;
  let medianBiasW: number | null = null;
  let maeW: number | null = null;
  let rmseW: number | null = null;
  let sdDiffW: number | null = null;
  let pearsonR: number | null = null;
  let rSquared: number | null = null;
  let slope: number | null = null;
  let intercept: number | null = null;
  let driftWPerHour: number | null = null;
  let within2Pct: number | null = null;
  let within5Pct: number | null = null;
  let smoothingDetected = false;

  if (ref && activityId !== refId) {
    const refP = ref.power;
    const diffs: number[] = [];
    let sumDiff = 0;
    let sumAbsDiff = 0;
    let sumSqDiff = 0;
    let sumRef = 0;
    let sumTrk = 0;
    let tolTotal = 0;
    let tol2 = 0;
    let tol5 = 0;
    let flatRefCnt = 0;
    let flatTrkCnt = 0;
    let roughCnt = 0;

    // For regression & correlation (exclude dual-zero coasting so 0,0 doesn't distort slope/intercept)
    let regN = 0;
    let regSumX = 0;
    let regSumY = 0;
    let regSumXX = 0;
    let regSumYY = 0;
    let regSumXY = 0;

    // For drift over time (diff vs elapsed seconds when ref >= minPowerForDrift)
    let driftN = 0;
    let driftSumT = 0;
    let driftSumD = 0;
    let driftSumTT = 0;
    let driftSumTD = 0;

    for (let i = s; i <= e; i++) {
      const x = refP[i];
      const y = pArr[i];
      if (x === null || y === null) continue;

      // Track flat-second ratio (|ΔP| <= 1 W/s) for ERG Power Smoothing detection (immune to step jumps)
      if (i > s) {
        const prevX = refP[i - 1];
        const prevY = pArr[i - 1];
        if (prevX !== null && prevY !== null && x >= 100 && prevX >= 100) {
          if (Math.abs(x - prevX) <= 1) flatRefCnt++;
          if (Math.abs(y - prevY) <= 1) flatTrkCnt++;
          roughCnt++;
        }
      }

      // Optional steady-state filter: exclude transient ramp/sprint seconds (|dRef/dt| > 15 W/s)
      if (steadyStateOnly && i > s) {
        const prevX = refP[i - 1];
        if (prevX === null || Math.abs(x - prevX) > 15 || x < 30) continue;
      }

      overlapSamples++;
      const d = y - x;
      diffs.push(d);
      sumDiff += d;
      sumAbsDiff += Math.abs(d);
      sumSqDiff += d * d;
      sumRef += x;
      sumTrk += y;

      if (x > 0 || y > 0) {
        regN++;
        regSumX += x;
        regSumY += y;
        regSumXX += x * x;
        regSumYY += y * y;
        regSumXY += x * y;
      }

      if (x >= minPowerForDrift) {
        const tRel = i - s;
        driftN++;
        driftSumT += tRel;
        driftSumD += d;
        driftSumTT += tRel * tRel;
        driftSumTD += tRel * d;

        tolTotal++;
        const absPct = Math.abs(d) / x;
        if (absPct <= 0.02) tol2++;
        if (absPct <= 0.05) tol5++;
      }
    }

    if (overlapSamples > 0) {
      meanBiasW = sumDiff / overlapSamples;
      meanBiasPct = sumRef > 0 ? ((sumTrk - sumRef) / sumRef) * 100 : null;
      medianBiasW = median(diffs);
      maeW = sumAbsDiff / overlapSamples;
      rmseW = Math.sqrt(sumSqDiff / overlapSamples);

      if (overlapSamples > 1) {
        let varSum = 0;
        for (const d of diffs) {
          const dd = d - meanBiasW;
          varSum += dd * dd;
        }
        sdDiffW = Math.sqrt(varSum / (overlapSamples - 1));
      }
    }

    if (regN >= 10) {
      const num = regN * regSumXY - regSumX * regSumY;
      const denX = regN * regSumXX - regSumX * regSumX;
      const denY = regN * regSumYY - regSumY * regSumY;
      if (denX > 0 && denY > 0) {
        pearsonR = num / Math.sqrt(denX * denY);
        rSquared = pearsonR * pearsonR;
        slope = num / denX;
        intercept = (regSumY - slope * regSumX) / regN;
      }
    }

    if (driftN >= 60) {
      const denT = driftN * driftSumTT - driftSumT * driftSumT;
      if (denT > 0) {
        const slopePerSec = (driftN * driftSumTD - driftSumT * driftSumD) / denT;
        driftWPerHour = slopePerSec * 3600;
      }
    }

    if (tolTotal > 0) {
      within2Pct = (tol2 / tolTotal) * 100;
      within5Pct = (tol5 / tolTotal) * 100;
    }

    // Detect artificial ERG / Power Smoothing (e.g. Wahoo KICKR ERG smoothing)
    if (roughCnt >= 30) {
      const refFlatRatio = flatRefCnt / roughCnt;
      const trkFlatRatio = flatTrkCnt / roughCnt;
      if (trkFlatRatio >= 0.65 && refFlatRatio <= 0.35) {
        smoothingDetected = true;
      }
    }
  }

  return {
    activityId,
    samples,
    validSamples: validPower,
    dropouts,
    zeroSamples: zeroPower,
    avgPower: validPower > 0 ? sumP / validPower : null,
    avgPowerNonZero: cntPNonZero > 0 ? sumPNonZero / cntPNonZero : null,
    normalizedPower: computeNormalizedPower(pArr, s, e),
    maxPower: validPower > 0 ? maxP : null,
    workKj: validPower > 0 ? sumP / 1000 : null,
    avgHr: cntHr > 0 ? sumHr / cntHr : null,
    maxHr: cntHr > 0 ? maxHr : null,
    avgCadence: cntCad > 0 ? sumCad / cntCad : null,
    avgCadenceNonZero: cntCadNZ > 0 ? sumCadNZ / cntCadNZ : null,
    avgSpeed: cntSpd > 0 ? sumSpd / cntSpd : null,
    avgBalanceLeft: cntBal > 0 ? sumBal / cntBal : null,
    overlapSamples,
    meanBiasW,
    meanBiasPct,
    medianBiasW,
    maeW,
    rmseW,
    sdDiffW,
    pearsonR,
    rSquared,
    slope,
    intercept,
    driftWPerHour,
    within2Pct,
    within5Pct,
    smoothingDetected,
  };
}

export function computePowerBuckets(
  refPower: (number | null)[],
  trackPower: (number | null)[],
  startIdx: number,
  endIdx: number
): PowerBucketStat[] {
  const s = Math.max(0, startIdx);
  const e = Math.min(refPower.length - 1, endIdx);

  return POWER_BUCKETS.map((b) => {
    let count = 0;
    let sumRef = 0;
    let sumTrk = 0;
    for (let i = s; i <= e; i++) {
      const r = refPower[i];
      const t = trackPower[i];
      if (r === null || t === null) continue;
      if (r >= b.minW && r < b.maxW) {
        count++;
        sumRef += r;
        sumTrk += t;
      }
    }
    const refAvgW = count > 0 ? sumRef / count : null;
    const trackAvgW = count > 0 ? sumTrk / count : null;
    const biasW = refAvgW !== null && trackAvgW !== null ? trackAvgW - refAvgW : null;
    const biasPct =
      refAvgW !== null && trackAvgW !== null && refAvgW > 0
        ? ((trackAvgW - refAvgW) / refAvgW) * 100
        : null;
    return {
      label: b.label,
      minW: b.minW,
      maxW: b.maxW,
      count,
      refAvgW,
      trackAvgW,
      biasW,
      biasPct,
    };
  });
}

export function computeCadenceBuckets(
  refCadence: (number | null)[],
  refPower: (number | null)[],
  trackPower: (number | null)[],
  startIdx: number,
  endIdx: number,
  minPowerW = 50
): CadenceBucketStat[] {
  const s = Math.max(0, startIdx);
  const e = Math.min(refPower.length - 1, endIdx);

  return CADENCE_BUCKETS.map((b) => {
    let count = 0;
    let sumRef = 0;
    let sumTrk = 0;
    for (let i = s; i <= e; i++) {
      const cad = refCadence[i];
      const r = refPower[i];
      const t = trackPower[i];
      if (cad === null || r === null || t === null || r < minPowerW) continue;
      if (cad >= b.minRpm && cad < b.maxRpm) {
        count++;
        sumRef += r;
        sumTrk += t;
      }
    }
    const refAvgW = count > 0 ? sumRef / count : null;
    const trackAvgW = count > 0 ? sumTrk / count : null;
    const biasW = refAvgW !== null && trackAvgW !== null ? trackAvgW - refAvgW : null;
    const biasPct =
      refAvgW !== null && trackAvgW !== null && refAvgW > 0
        ? ((trackAvgW - refAvgW) / refAvgW) * 100
        : null;
    return {
      label: b.label,
      minRpm: b.minRpm,
      maxRpm: b.maxRpm,
      count,
      refAvgW,
      trackAvgW,
      biasW,
      biasPct,
    };
  });
}

/**
 * Computes Coggan 7-Zone distribution, Intensity Factor (IF), TSS, and training focus.
 */
export function computeTrainingImpact(
  aligned: AlignedSeries,
  activityId: string,
  ftp: number,
  startIdx: number,
  endIdx: number
): TrackTrainingImpact {
  const safeFtp = Math.max(50, ftp);
  const pArr = aligned.tracks[activityId]?.power ?? [];
  const s = Math.max(0, startIdx);
  const e = Math.min(pArr.length - 1, endIdx);

  const counts = new Array<number>(COGGAN_ZONES.length).fill(0);
  let validSec = 0;

  for (let i = s; i <= e; i++) {
    const p = pArr[i];
    if (p === null) continue;
    validSec++;
    const pct = (p / safeFtp) * 100;
    for (let z = 0; z < COGGAN_ZONES.length; z++) {
      if (pct >= COGGAN_ZONES[z].minPct && pct < COGGAN_ZONES[z].maxPct) {
        counts[z]++;
        break;
      }
    }
  }

  const zones: PowerZoneBucket[] = COGGAN_ZONES.map((z, idx) => ({
    ...z,
    seconds: counts[idx],
    pct: validSec > 0 ? (counts[idx] / validSec) * 100 : 0,
  }));

  const np = computeNormalizedPower(pArr, s, e);
  const intensityFactor = np !== null ? np / safeFtp : null;
  const tss =
    np !== null && intensityFactor !== null && validSec > 0
      ? (validSec * np * intensityFactor) / (safeFtp * 36)
      : null;

  // Estimate primary training impact from zone distribution + IF
  const z5PlusPct = zones[4].pct + zones[5].pct + zones[6].pct;
  const z4Pct = zones[3].pct;
  const z3Pct = zones[2].pct;
  const z2Pct = zones[1].pct;
  let focus = 'Insufficient data';
  if (validSec >= 10) {
    if (zones[5].pct + zones[6].pct >= 12) focus = 'Anaerobic / Sprint';
    else if (z5PlusPct >= 15) focus = 'VO2max / High Intensity';
    else if (z4Pct >= 25 || (intensityFactor !== null && intensityFactor >= 0.9))
      focus = 'Threshold / FTP';
    else if (z3Pct >= 30 || (intensityFactor !== null && intensityFactor >= 0.78))
      focus = 'Tempo / Sweet Spot';
    else if (z2Pct >= 35 || (intensityFactor !== null && intensityFactor >= 0.58))
      focus = 'Endurance / Base';
    else focus = 'Active Recovery';
  }

  return {
    activityId,
    ftp: safeFtp,
    validSec,
    np,
    intensityFactor,
    tss,
    focus,
    zones,
  };
}

/**
 * Exact O(N) prefix-sum Mean Maximal Power for standard durations.
 */
export function computeMmpTable(
  aligned: AlignedSeries,
  activityIds: string[],
  startIdx: number,
  endIdx: number
): MmpRow[] {
  const s = Math.max(0, startIdx);
  const e = Math.min(aligned.x.length - 1, endIdx);
  const len = Math.max(0, e - s + 1);
  if (len === 0) return [];

  // Build prefix sums per activity (missing values treated as 0W so dropouts don't inflate MMP)
  const prefixes: Record<string, { sum: Float64Array; cnt: Int32Array }> = {};
  for (const id of activityIds) {
    const pArr = aligned.tracks[id]?.power ?? [];
    const sum = new Float64Array(len + 1);
    const cnt = new Int32Array(len + 1);
    for (let k = 0; k < len; k++) {
      const v = pArr[s + k];
      if (v !== null) {
        sum[k + 1] = sum[k] + v;
        cnt[k + 1] = cnt[k] + 1;
      } else {
        sum[k + 1] = sum[k];
        cnt[k + 1] = cnt[k];
      }
    }
    prefixes[id] = { sum, cnt };
  }

  const rows: MmpRow[] = [];
  for (const d of MMP_DURATIONS) {
    if (d.sec > len) continue;
    const values: Record<string, number | null> = {};
    let anyValid = false;
    for (const id of activityIds) {
      const { sum, cnt } = prefixes[id];
      let best = -1;
      const minValid = Math.max(1, Math.ceil(d.sec * 0.5));
      for (let end = d.sec; end <= len; end++) {
        if (cnt[end] - cnt[end - d.sec] >= minValid) {
          const avg = (sum[end] - sum[end - d.sec]) / d.sec;
          if (avg > best) best = avg;
        }
      }
      values[id] = best >= 0 ? best : null;
      if (best >= 0) anyValid = true;
    }
    if (anyValid) {
      rows.push({ durationSec: d.sec, label: d.label, values });
    }
  }

  return rows;
}

export function buildDeltaSeries(
  refValues: (number | null)[],
  trackValues: (number | null)[],
  deltaMode: 'abs' | 'pct',
  minRefForPct = 50
): (number | null)[] {
  const n = Math.min(refValues.length, trackValues.length);
  const out = new Array<number | null>(n).fill(null);
  for (let i = 0; i < n; i++) {
    const r = refValues[i];
    const t = trackValues[i];
    if (r === null || t === null) continue;
    if (deltaMode === 'abs') {
      out[i] = t - r;
    } else if (r >= minRefForPct) {
      out[i] = ((t - r) / r) * 100;
    }
  }
  return out;
}

export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export function exportAlignedCsv(
  activities: ActivityFile[],
  aligned: AlignedSeries,
  startIdx: number,
  endIdx: number
): string {
  const visible = activities.filter((a) => a.visible);
  const headers = ['elapsed_sec', 'timestamp_iso'];
  for (const a of visible) {
    const safe = a.name.replace(/[^a-zA-Z0-9_-]+/g, '_');
    headers.push(`${safe}_power_w`, `${safe}_hr_bpm`, `${safe}_cad_rpm`, `${safe}_speed_kmh`);
  }
  const lines = [headers.join(',')];
  const s = Math.max(0, startIdx);
  const e = Math.min(aligned.x.length - 1, endIdx);

  for (let i = s; i <= e; i++) {
    const row: string[] = [
      String(aligned.x[i]),
      new Date(aligned.unixTimes[i] * 1000).toISOString(),
    ];
    for (const a of visible) {
      const tr = aligned.tracks[a.id];
      const fmt = (v: number | null | undefined) => (v === null || v === undefined ? '' : Number(v.toFixed(2)).toString());
      row.push(fmt(tr?.power[i]), fmt(tr?.heartRate[i]), fmt(tr?.cadence[i]), fmt(tr?.speed[i]));
    }
    lines.push(row.join(','));
  }
  return lines.join('\n');
}

export function buildMarkdownReport(
  activities: ActivityFile[],
  refId: string,
  statsList: TrackSummaryStats[],
  startIdx: number,
  endIdx: number,
  steadyStateOnly: boolean
): string {
  const ref = activities.find((a) => a.id === refId);
  const lines: string[] = [];
  lines.push(
    `### Dual-Recording Summary (${formatDuration(startIdx)} – ${formatDuration(endIdx)}${
      steadyStateOnly ? ' · Steady-State only' : ''
    })`
  );
  if (ref) {
    lines.push(`Reference: **${ref.name}**`);
  }
  lines.push('');
  lines.push(
    '| Track | Avg W | NP | Max W | Mean Bias | R² | RMSE | OLS Fit | Drift | ±2% / ±5% |'
  );
  lines.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');

  for (const st of statsList) {
    const act = activities.find((a) => a.id === st.activityId);
    if (!act) continue;
    const isRef = act.id === refId;
    const calTag =
      act.scalePct !== 100 || act.powerOffsetW !== 0
        ? ` _(${act.scalePct}% ${act.powerOffsetW >= 0 ? '+' : ''}${act.powerOffsetW}W)_`
        : '';
    const name = `${act.name}${isRef ? ' (Ref)' : ''}${calTag}`;
    const f = (v: number | null, d = 1) => (v == null ? '—' : v.toFixed(d));
    const fs = (v: number | null, d = 1, s = '') =>
      v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(d)}${s}`;
    const bias = isRef ? 'baseline' : `${fs(st.meanBiasW, 1, 'W')} (${fs(st.meanBiasPct, 2, '%')})`;
    const fit =
      isRef || st.slope == null || st.intercept == null
        ? '—'
        : `${st.slope.toFixed(3)}x ${st.intercept >= 0 ? '+' : '−'} ${Math.abs(st.intercept).toFixed(1)}W`;
    const tol =
      isRef || st.within2Pct == null || st.within5Pct == null
        ? '—'
        : `${st.within2Pct.toFixed(0)}% / ${st.within5Pct.toFixed(0)}%`;
    lines.push(
      `| ${name} | ${f(st.avgPower)} | ${f(st.normalizedPower)} | ${f(st.maxPower, 0)} | ${bias} | ${
        isRef ? '—' : f(st.rSquared, 4)
      } | ${isRef ? '—' : `${f(st.rmseW)}W`} | ${fit} | ${
        isRef ? '—' : fs(st.driftWPerHour, 1, ' W/h')
      } | ${tol} |`
    );
  }
  lines.push('');
  lines.push('_Generated with [fit/analyzer](https://fit-analyzer-psi.vercel.app)_');
  return lines.join('\n');
}
