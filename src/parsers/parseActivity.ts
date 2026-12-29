import { Decoder, Stream } from '@garmin/fitsdk';
import type { ActivityFile, DeviceMeta, LapInfo, SamplePoint } from '../types';

export const TRACK_COLORS = [
  '#1d4ed8', // cobalt
  '#ea580c', // signal orange
  '#15803d', // emerald
  '#b91c1c', // crimson
  '#7c3aed', // violet
  '#0e7490', // petrol
];

let idCounter = 1;
function nextId(): string {
  return `act-${Date.now().toString(36)}-${idCounter++}`;
}

function toFiniteNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function decodeLeftBalance(raw: unknown): number | null {
  const n = toFiniteNumber(raw);
  if (n === null || n < 0 || n === 255 || n === 127) return null;
  if (n >= 128) {
    // Bit 7 (0x80) indicates right pedal contribution
    const rightPct = n & 0x7f;
    if (rightPct > 100) return null;
    return 100 - rightPct;
  }
  if (n <= 100) return n;
  return null;
}

function buildRegularGrid(
  samples: SamplePoint[]
): {
  startTime: number;
  endTime: number;
  durationSec: number;
  grid: ActivityFile['grid'];
  missingSeconds: number;
  hasPower: boolean;
  hasHr: boolean;
  hasCadence: boolean;
  hasSpeed: boolean;
  hasAltitude: boolean;
  hasBalance: boolean;
} {
  if (samples.length === 0) {
    throw new Error('Activity file contains no valid data records.');
  }

  // Sort by timestamp ascending
  const sorted = [...samples].sort((a, b) => a.timestamp - b.timestamp);
  const startTime = Math.round(sorted[0].timestamp);
  const endTime = Math.round(sorted[sorted.length - 1].timestamp);
  const durationSec = Math.max(0, endTime - startTime);

  // Guard against corrupted timestamps spanning > 48 hours
  if (durationSec > 172800) {
    throw new Error(
      `Activity duration (${Math.round(durationSec / 3600)}h) looks corrupted. Check timestamps in the file.`
    );
  }

  const len = durationSec + 1;
  const timestamps = new Float64Array(len);
  const power: (number | null)[] = new Array(len).fill(null);
  const heartRate: (number | null)[] = new Array(len).fill(null);
  const cadence: (number | null)[] = new Array(len).fill(null);
  const speed: (number | null)[] = new Array(len).fill(null);
  const altitude: (number | null)[] = new Array(len).fill(null);
  const leftBalance: (number | null)[] = new Array(len).fill(null);
  const temperature: (number | null)[] = new Array(len).fill(null);
  const populated = new Uint8Array(len);

  for (let i = 0; i < len; i++) {
    timestamps[i] = startTime + i;
  }

  let hasPower = false;
  let hasHr = false;
  let hasCadence = false;
  let hasSpeed = false;
  let hasAltitude = false;
  let hasBalance = false;

  for (const s of sorted) {
    const idx = Math.round(s.timestamp) - startTime;
    if (idx < 0 || idx >= len) continue;
    populated[idx] = 1;
    if (s.power !== null) {
      power[idx] = s.power;
      hasPower = true;
    }
    if (s.heartRate !== null) {
      heartRate[idx] = s.heartRate;
      hasHr = true;
    }
    if (s.cadence !== null) {
      cadence[idx] = s.cadence;
      hasCadence = true;
    }
    if (s.speed !== null) {
      speed[idx] = s.speed;
      hasSpeed = true;
    }
    if (s.altitude !== null) {
      altitude[idx] = s.altitude;
      hasAltitude = true;
    }
    if (s.leftBalance !== null) {
      leftBalance[idx] = s.leftBalance;
      hasBalance = true;
    }
    if (s.temperature !== null) {
      temperature[idx] = s.temperature;
    }
  }

  let missingSeconds = 0;
  for (let i = 0; i < len; i++) {
    if (populated[i] === 0) missingSeconds++;
  }

  return {
    startTime,
    endTime,
    durationSec,
    grid: {
      timestamps,
      power,
      heartRate,
      cadence,
      speed,
      altitude,
      leftBalance,
      temperature,
    },
    missingSeconds,
    hasPower,
    hasHr,
    hasCadence,
    hasSpeed,
    hasAltitude,
    hasBalance,
  };
}

function makeActivityFile(
  baseName: string,
  fileName: string,
  format: ActivityFile['format'],
  color: string,
  samples: SamplePoint[],
  creator: string,
  devices: DeviceMeta[],
  laps: LapInfo[]
): ActivityFile {
  const built = buildRegularGrid(samples);
  return {
    id: nextId(),
    name: baseName,
    fileName,
    format,
    color,
    offsetSec: 0,
    scalePct: 100,
    powerOffsetW: 0,
    visible: true,
    startTime: built.startTime,
    endTime: built.endTime,
    durationSec: built.durationSec,
    grid: built.grid,
    rawRecordCount: samples.length,
    missingSeconds: built.missingSeconds,
    hasPower: built.hasPower,
    hasHr: built.hasHr,
    hasCadence: built.hasCadence,
    hasSpeed: built.hasSpeed,
    hasAltitude: built.hasAltitude,
    hasBalance: built.hasBalance,
    creator,
    devices,
    laps,
  };
}

function stripExt(fileName: string): string {
  return fileName.replace(/\.(fit|tcx|gpx|csv)$/i, '');
}

export function parseFitBuffer(
  buffer: ArrayBuffer,
  fileName: string,
  colorIndex: number
): ActivityFile[] {
  const stream = Stream.fromArrayBuffer(buffer);
  if (!Decoder.isFIT(stream)) {
    throw new Error(`"${fileName}" is not a valid FIT binary file.`);
  }

  const decoder = new Decoder(stream);
  const { messages, errors } = decoder.read({
    applyScaleAndOffset: true,
    expandSubFields: true,
    expandComponents: true,
    convertTypesToStrings: true,
    convertDateTimesToDates: true,
    includeUnknownData: true,
    mergeHeartRates: true,
  });

  if (errors && errors.length > 0 && (!messages.recordMesgs || messages.recordMesgs.length === 0)) {
    throw new Error(`Failed to decode FIT file "${fileName}": ${errors.map(String).join('; ')}`);
  }

  const records = (messages.recordMesgs ?? []) as Record<string, unknown>[];
  if (records.length === 0) {
    throw new Error(`FIT file "${fileName}" contains no record messages.`);
  }

  // Extract creator / device info
  const fileId = (messages.fileIdMesgs?.[0] ?? {}) as Record<string, unknown>;
  const manufacturer = fileId.manufacturer ? String(fileId.manufacturer) : '';
  const product = fileId.garminProduct ?? fileId.product;
  const devDataIds = (messages.developerDataIdMesgs ?? []) as Record<string, unknown>[];
  let appHint = '';
  for (const d of devDataIds) {
    if (Array.isArray(d.applicationId)) {
      const ascii = String.fromCharCode(...d.applicationId.filter((c: unknown) => typeof c === 'number' && c >= 32 && c < 127));
      if (ascii.toLowerCase().includes('mywhoosh')) appHint = 'MyWhoosh';
    }
  }
  const creatorParts = [appHint, manufacturer, product ? String(product) : ''].filter(Boolean);
  const creator = creatorParts.length > 0 ? creatorParts.join(' / ') : 'FIT';

  const devices: DeviceMeta[] = [];
  const seenDev = new Set<string>();
  for (const d of (messages.deviceInfoMesgs ?? []) as Record<string, unknown>[]) {
    const dt = d.deviceType !== undefined ? String(d.deviceType) : undefined;
    const m = d.manufacturer !== undefined ? String(d.manufacturer) : undefined;
    const p = (d.garminProduct ?? d.product) !== undefined ? String(d.garminProduct ?? d.product) : undefined;
    const sn = d.serialNumber !== undefined ? String(d.serialNumber) : undefined;
    const key = `${dt}|${m}|${p}|${sn}`;
    if (!seenDev.has(key) && (m || p || dt)) {
      seenDev.add(key);
      devices.push({ deviceType: dt, manufacturer: m, product: p, serialNumber: sn });
    }
  }

  const laps: LapInfo[] = [];
  const lapMesgs = (messages.lapMesgs ?? []) as Record<string, unknown>[];
  lapMesgs.forEach((lap, idx) => {
    const st = lap.startTime instanceof Date ? Math.round(lap.startTime.getTime() / 1000) : null;
    const ts = lap.timestamp instanceof Date ? Math.round(lap.timestamp.getTime() / 1000) : null;
    const dur = toFiniteNumber(lap.totalElapsedTime) ?? (st !== null && ts !== null ? ts - st : null);
    if (st !== null && dur !== null && dur > 0) {
      laps.push({
        index: idx + 1,
        startTime: st,
        endTime: st + Math.round(dur),
        duration: Math.round(dur),
        avgPower: toFiniteNumber(lap.avgPower),
        avgHr: toFiniteNumber(lap.avgHeartRate),
      });
    }
  });

  // Check if developer fields on record messages contain a secondary power stream
  const fieldDescs = (messages.fieldDescriptionMesgs ?? []) as Record<string, unknown>[];
  const devPowerFieldKeys: { fieldNum: number; name: string }[] = [];
  for (const fd of fieldDescs) {
    const nativeMesg = toFiniteNumber(fd.nativeMesgNum);
    const fname = typeof fd.fieldName === 'string' ? fd.fieldName : '';
    const units = typeof fd.units === 'string' ? fd.units : '';
    const fnum = toFiniteNumber(fd.fieldDefinitionNumber);
    if (
      (nativeMesg === null || nativeMesg === 20) &&
      fnum !== null &&
      (/power|watt/i.test(fname) || /^w(atts?)?$/i.test(units))
    ) {
      devPowerFieldKeys.push({ fieldNum: fnum, name: fname || `Dev Power #${fnum}` });
    }
  }

  const samples: SamplePoint[] = [];
  const devPowerStreams: Map<string, SamplePoint[]> = new Map();
  let firstTs: number | null = null;

  for (const rec of records) {
    let ts: number | null = null;
    if (rec.timestamp instanceof Date) {
      ts = Math.round(rec.timestamp.getTime() / 1000);
    } else {
      const numTs = toFiniteNumber(rec.timestamp);
      if (numTs !== null) {
        // FIT epoch starts 1989-12-31T00:00:00Z = 631065600
        ts = numTs < 1_000_000_000 ? Math.round(numTs + 631065600) : Math.round(numTs);
      }
    }
    if (ts === null) continue;
    if (firstTs === null) firstTs = ts;

    const rawSpeed = toFiniteNumber(rec.enhancedSpeed) ?? toFiniteNumber(rec.speed);
    const speedKmh = rawSpeed !== null ? rawSpeed * 3.6 : null;
    const altitude = toFiniteNumber(rec.enhancedAltitude) ?? toFiniteNumber(rec.altitude);
    const power = toFiniteNumber(rec.power);
    const heartRate = toFiniteNumber(rec.heartRate);
    const cadence = toFiniteNumber(rec.cadence);
    const distance = toFiniteNumber(rec.distance);
    const leftBalance = decodeLeftBalance(rec.leftRightBalance);
    const temperature = toFiniteNumber(rec.temperature);

    samples.push({
      timestamp: ts,
      elapsed: ts - firstTs,
      power: power !== null && power >= 0 && power < 4000 ? power : null,
      heartRate: heartRate !== null && heartRate > 0 && heartRate < 250 ? heartRate : null,
      cadence: cadence !== null && cadence >= 0 && cadence < 250 ? cadence : null,
      speed: speedKmh !== null && speedKmh >= 0 && speedKmh < 150 ? speedKmh : null,
      altitude,
      distance,
      leftBalance,
      temperature,
    });

    // Extract any developer-field secondary power streams
    const devFields = rec.developerFields as Record<string, unknown> | undefined;
    if (devFields && devPowerFieldKeys.length > 0) {
      for (const df of devPowerFieldKeys) {
        const val = toFiniteNumber(devFields[String(df.fieldNum)] ?? devFields[df.name]);
        if (val !== null && val >= 0 && val < 4000) {
          let arr = devPowerStreams.get(df.name);
          if (!arr) {
            arr = [];
            devPowerStreams.set(df.name, arr);
          }
          arr.push({
            timestamp: ts,
            elapsed: ts - firstTs,
            power: val,
            heartRate: null,
            cadence: null,
            speed: null,
            altitude: null,
            distance: null,
            leftBalance: null,
            temperature: null,
          });
        }
      }
    }
  }

  const baseName = stripExt(fileName);
  const results: ActivityFile[] = [
    makeActivityFile(
      baseName,
      fileName,
      'fit',
      TRACK_COLORS[colorIndex % TRACK_COLORS.length],
      samples,
      creator,
      devices,
      laps
    ),
  ];

  // Add any discovered secondary developer-field power streams as separate tracks
  let extraIdx = 1;
  for (const [fieldName, devSamples] of devPowerStreams.entries()) {
    if (devSamples.length >= 10) {
      results.push(
        makeActivityFile(
          `${baseName} [${fieldName}]`,
          fileName,
          'fit',
          TRACK_COLORS[(colorIndex + extraIdx) % TRACK_COLORS.length],
          devSamples,
          `${creator} (Dev Field)`,
          [],
          []
        )
      );
      extraIdx++;
    }
  }

  return results;
}

function getXmlText(el: Element, localName: string): string | null {
  const byTag = el.getElementsByTagName(localName);
  if (byTag.length > 0 && byTag[0].textContent) return byTag[0].textContent.trim();
  const byNs = el.getElementsByTagNameNS('*', localName);
  if (byNs.length > 0 && byNs[0].textContent) return byNs[0].textContent.trim();
  return null;
}

export function parseTcxText(text: string, fileName: string, colorIndex: number): ActivityFile[] {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const trackpoints = doc.getElementsByTagName('Trackpoint');
  if (trackpoints.length === 0) {
    throw new Error(`TCX file "${fileName}" contains no Trackpoint elements.`);
  }

  const samples: SamplePoint[] = [];
  let firstTs: number | null = null;
  let prevDist: number | null = null;
  let prevTs: number | null = null;

  for (let i = 0; i < trackpoints.length; i++) {
    const tp = trackpoints[i];
    const timeStr = getXmlText(tp, 'Time');
    if (!timeStr) continue;
    const ms = Date.parse(timeStr);
    if (!Number.isFinite(ms)) continue;
    const ts = Math.round(ms / 1000);
    if (firstTs === null) firstTs = ts;

    const altitude = toFiniteNumber(getXmlText(tp, 'AltitudeMeters'));
    const distance = toFiniteNumber(getXmlText(tp, 'DistanceMeters'));
    const hrEl = tp.getElementsByTagName('HeartRateBpm')[0];
    const heartRate = hrEl ? toFiniteNumber(getXmlText(hrEl, 'Value')) : null;
    const cadence = toFiniteNumber(getXmlText(tp, 'Cadence'));
    const power = toFiniteNumber(getXmlText(tp, 'Watts'));
    let speedMs = toFiniteNumber(getXmlText(tp, 'Speed'));
    if (speedMs === null && distance !== null && prevDist !== null && prevTs !== null && ts > prevTs) {
      speedMs = Math.max(0, (distance - prevDist) / (ts - prevTs));
    }
    prevDist = distance ?? prevDist;
    prevTs = ts;

    samples.push({
      timestamp: ts,
      elapsed: ts - firstTs,
      power,
      heartRate,
      cadence,
      speed: speedMs !== null ? speedMs * 3.6 : null,
      altitude,
      distance,
      leftBalance: null,
      temperature: null,
    });
  }

  return [
    makeActivityFile(
      stripExt(fileName),
      fileName,
      'tcx',
      TRACK_COLORS[colorIndex % TRACK_COLORS.length],
      samples,
      'TCX',
      [],
      []
    ),
  ];
}

export function parseGpxText(text: string, fileName: string, colorIndex: number): ActivityFile[] {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const trkpts = doc.getElementsByTagName('trkpt');
  if (trkpts.length === 0) {
    throw new Error(`GPX file "${fileName}" contains no trkpt elements.`);
  }

  const samples: SamplePoint[] = [];
  let firstTs: number | null = null;

  for (let i = 0; i < trkpts.length; i++) {
    const pt = trkpts[i];
    const timeStr = getXmlText(pt, 'time');
    if (!timeStr) continue;
    const ms = Date.parse(timeStr);
    if (!Number.isFinite(ms)) continue;
    const ts = Math.round(ms / 1000);
    if (firstTs === null) firstTs = ts;

    const altitude = toFiniteNumber(getXmlText(pt, 'ele'));
    const heartRate = toFiniteNumber(getXmlText(pt, 'hr'));
    const cadence = toFiniteNumber(getXmlText(pt, 'cad'));
    const power = toFiniteNumber(getXmlText(pt, 'power')) ?? toFiniteNumber(getXmlText(pt, 'watts'));

    samples.push({
      timestamp: ts,
      elapsed: ts - firstTs,
      power,
      heartRate,
      cadence,
      speed: null,
      altitude,
      distance: null,
      leftBalance: null,
      temperature: null,
    });
  }

  return [
    makeActivityFile(
      stripExt(fileName),
      fileName,
      'gpx',
      TRACK_COLORS[colorIndex % TRACK_COLORS.length],
      samples,
      'GPX',
      [],
      []
    ),
  ];
}

export function parseCsvText(text: string, fileName: string, colorIndex: number): ActivityFile[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) {
    throw new Error(`CSV file "${fileName}" has no data rows.`);
  }

  const headers = lines[0].split(',').map((h) => h.trim().replace(/^"|"$/g, ''));
  const tsIsoIdx = headers.findIndex((h) => /^timestamp_iso$/i.test(h));
  const elapsedIdx = headers.findIndex((h) => /^(elapsed_sec|secs?|time|seconds?)$/i.test(h));

  // Detect multi-track export format: <prefix>_power_w, <prefix>_hr_bpm, <prefix>_cad_rpm, <prefix>_speed_kmh
  const multiTracks = new Map<
    string,
    { powerIdx: number; hrIdx: number; cadIdx: number; speedIdx: number }
  >();
  headers.forEach((h, idx) => {
    const m = h.match(/^(.+)_(power_w|hr_bpm|cad_rpm|speed_kmh)$/i);
    if (!m) return;
    const prefix = m[1];
    const kind = m[2].toLowerCase();
    let entry = multiTracks.get(prefix);
    if (!entry) {
      entry = { powerIdx: -1, hrIdx: -1, cadIdx: -1, speedIdx: -1 };
      multiTracks.set(prefix, entry);
    }
    if (kind === 'power_w') entry.powerIdx = idx;
    else if (kind === 'hr_bpm') entry.hrIdx = idx;
    else if (kind === 'cad_rpm') entry.cadIdx = idx;
    else if (kind === 'speed_kmh') entry.speedIdx = idx;
  });

  const baseFallbackTs = Math.floor(Date.now() / 1000) - lines.length;
  const parseRowTs = (cols: string[], rowIdx: number): number => {
    if (tsIsoIdx >= 0 && cols[tsIsoIdx]) {
      const ms = Date.parse(cols[tsIsoIdx]);
      if (Number.isFinite(ms)) return Math.round(ms / 1000);
    }
    if (elapsedIdx >= 0 && cols[elapsedIdx]) {
      const sec = toFiniteNumber(cols[elapsedIdx]);
      if (sec !== null) return baseFallbackTs + Math.round(sec);
    }
    return baseFallbackTs + rowIdx;
  };

  if (multiTracks.size > 0) {
    const results: ActivityFile[] = [];
    let cIdx = colorIndex;
    for (const [trackName, colsIdx] of multiTracks.entries()) {
      const samples: SamplePoint[] = [];
      let firstTs: number | null = null;
      for (let r = 1; r < lines.length; r++) {
        const cols = lines[r].split(',');
        const ts = parseRowTs(cols, r - 1);
        if (firstTs === null) firstTs = ts;
        samples.push({
          timestamp: ts,
          elapsed: ts - firstTs,
          power: colsIdx.powerIdx >= 0 ? toFiniteNumber(cols[colsIdx.powerIdx]) : null,
          heartRate: colsIdx.hrIdx >= 0 ? toFiniteNumber(cols[colsIdx.hrIdx]) : null,
          cadence: colsIdx.cadIdx >= 0 ? toFiniteNumber(cols[colsIdx.cadIdx]) : null,
          speed: colsIdx.speedIdx >= 0 ? toFiniteNumber(cols[colsIdx.speedIdx]) : null,
          altitude: null,
          distance: null,
          leftBalance: null,
          temperature: null,
        });
      }
      results.push(
        makeActivityFile(
          trackName.replace(/_/g, ' '),
          fileName,
          'demo',
          TRACK_COLORS[cIdx % TRACK_COLORS.length],
          samples,
          'CSV',
          [],
          []
        )
      );
      cIdx++;
    }
    return results;
  }

  // Fallback: generic single-track CSV
  const powerIdx = headers.findIndex((h) => /^(power|watts|pwr)$/i.test(h));
  const hrIdx = headers.findIndex((h) => /^(hr|heart_?rate|bpm)$/i.test(h));
  const cadIdx = headers.findIndex((h) => /^(cad|cadence|rpm)$/i.test(h));
  const spdIdx = headers.findIndex((h) => /^(speed|kmh|kph)$/i.test(h));
  const altIdx = headers.findIndex((h) => /^(alt|altitude|ele|elevation)$/i.test(h));

  if (powerIdx < 0 && hrIdx < 0 && cadIdx < 0) {
    throw new Error(
      `CSV "${fileName}" does not contain recognized power/HR/cadence columns.`
    );
  }

  const samples: SamplePoint[] = [];
  let firstTs: number | null = null;
  for (let r = 1; r < lines.length; r++) {
    const cols = lines[r].split(',');
    const ts = parseRowTs(cols, r - 1);
    if (firstTs === null) firstTs = ts;
    samples.push({
      timestamp: ts,
      elapsed: ts - firstTs,
      power: powerIdx >= 0 ? toFiniteNumber(cols[powerIdx]) : null,
      heartRate: hrIdx >= 0 ? toFiniteNumber(cols[hrIdx]) : null,
      cadence: cadIdx >= 0 ? toFiniteNumber(cols[cadIdx]) : null,
      speed: spdIdx >= 0 ? toFiniteNumber(cols[spdIdx]) : null,
      altitude: altIdx >= 0 ? toFiniteNumber(cols[altIdx]) : null,
      distance: null,
      leftBalance: null,
      temperature: null,
    });
  }

  return [
    makeActivityFile(
      stripExt(fileName),
      fileName,
      'demo',
      TRACK_COLORS[colorIndex % TRACK_COLORS.length],
      samples,
      'CSV',
      [],
      []
    ),
  ];
}

export async function parseActivityFile(
  file: File,
  colorIndex: number
): Promise<ActivityFile[]> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.fit')) {
    const buf = await file.arrayBuffer();
    return parseFitBuffer(buf, file.name, colorIndex);
  }
  if (lower.endsWith('.tcx')) {
    const text = await file.text();
    return parseTcxText(text, file.name, colorIndex);
  }
  if (lower.endsWith('.gpx')) {
    const text = await file.text();
    return parseGpxText(text, file.name, colorIndex);
  }
  if (lower.endsWith('.csv')) {
    const text = await file.text();
    return parseCsvText(text, file.name, colorIndex);
  }
  // Fallback: inspect magic bytes for FIT
  const buf = await file.arrayBuffer();
  if (Decoder.isFIT(Stream.fromArrayBuffer(buf))) {
    return parseFitBuffer(buf, file.name, colorIndex);
  }
  throw new Error(`Unsupported file format: "${file.name}". Supported: .fit, .tcx, .gpx, .csv`);
}
