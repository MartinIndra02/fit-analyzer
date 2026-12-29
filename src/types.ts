export interface SamplePoint {
  /** Unix timestamp in seconds (integer) */
  timestamp: number;
  /** Elapsed seconds from first record */
  elapsed: number;
  power: number | null;
  heartRate: number | null;
  cadence: number | null;
  /** Speed in km/h */
  speed: number | null;
  /** Altitude in meters */
  altitude: number | null;
  /** Cumulative distance in meters */
  distance: number | null;
  /** Left power percentage (0-100), if available */
  leftBalance: number | null;
  temperature: number | null;
}

export interface LapInfo {
  index: number;
  startTime: number;
  endTime: number;
  duration: number;
  avgPower: number | null;
  avgHr: number | null;
}

export interface DeviceMeta {
  manufacturer?: string;
  product?: string;
  serialNumber?: string;
  deviceType?: string;
}

export interface ActivityFile {
  id: string;
  name: string;
  fileName: string;
  format: 'fit' | 'tcx' | 'gpx' | 'demo';
  color: string;
  /** Manual/auto time offset in seconds applied to this track relative to timeline */
  offsetSec: number;
  /** Optional what-if power scale in percent (default 100) */
  scalePct: number;
  /** Optional what-if constant power offset in watts (default 0) */
  powerOffsetW: number;
  visible: boolean;
  startTime: number;
  endTime: number;
  durationSec: number;
  /** 1-second regular grid indexed by t = 0 .. durationSec (t = timestamp - startTime) */
  grid: {
    timestamps: Float64Array;
    power: (number | null)[];
    heartRate: (number | null)[];
    cadence: (number | null)[];
    speed: (number | null)[];
    altitude: (number | null)[];
    leftBalance: (number | null)[];
    temperature: (number | null)[];
  };
  rawRecordCount: number;
  missingSeconds: number;
  hasPower: boolean;
  hasHr: boolean;
  hasCadence: boolean;
  hasSpeed: boolean;
  hasAltitude: boolean;
  hasBalance: boolean;
  creator: string;
  devices: DeviceMeta[];
  laps: LapInfo[];
}

export type MetricKey = 'power' | 'heartRate' | 'cadence' | 'speed' | 'altitude' | 'leftBalance';

export type AlignmentMode = 'timestamp' | 'elapsed';

export interface AlignedSeries {
  /** Shared timeline axis in seconds (elapsed from common t0) */
  x: number[];
  /** Absolute Unix timestamp for each x[i] (only meaningful in timestamp mode) */
  unixTimes: number[];
  /** Map of activityId -> metric -> array aligned to x */
  tracks: Record<string, Record<MetricKey, (number | null)[]>>;
}

export interface TrackSummaryStats {
  activityId: string;
  samples: number;
  validSamples: number;
  dropouts: number;
  zeroSamples: number;
  avgPower: number | null;
  avgPowerNonZero: number | null;
  normalizedPower: number | null;
  maxPower: number | null;
  workKj: number | null;
  avgHr: number | null;
  maxHr: number | null;
  avgCadence: number | null;
  avgCadenceNonZero: number | null;
  avgSpeed: number | null;
  avgBalanceLeft: number | null;
  // Comparison vs reference (null if this IS the reference or insufficient overlap)
  overlapSamples: number;
  meanBiasW: number | null;
  meanBiasPct: number | null;
  medianBiasW: number | null;
  maeW: number | null;
  rmseW: number | null;
  sdDiffW: number | null;
  pearsonR: number | null;
  rSquared: number | null;
  slope: number | null;
  intercept: number | null;
  driftWPerHour: number | null;
  within2Pct: number | null;
  within5Pct: number | null;
  smoothingDetected: boolean;
}

export interface PowerBucketStat {
  label: string;
  minW: number;
  maxW: number;
  count: number;
  refAvgW: number | null;
  trackAvgW: number | null;
  biasW: number | null;
  biasPct: number | null;
}

export interface CadenceBucketStat {
  label: string;
  minRpm: number;
  maxRpm: number;
  count: number;
  refAvgW: number | null;
  trackAvgW: number | null;
  biasW: number | null;
  biasPct: number | null;
}

export interface PowerZoneBucket {
  zone: string;
  name: string;
  minPct: number;
  maxPct: number;
  seconds: number;
  pct: number;
}

export interface TrackTrainingImpact {
  activityId: string;
  ftp: number;
  validSec: number;
  np: number | null;
  intensityFactor: number | null;
  tss: number | null;
  focus: string;
  zones: PowerZoneBucket[];
}

export interface MmpRow {
  durationSec: number;
  label: string;
  values: Record<string, number | null>;
}
