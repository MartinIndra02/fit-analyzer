import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseCsvText, parseFitBuffer } from '../parsers/parseActivity';
import { generateDemoActivities } from '../parsers/demoData';
import {
  alignActivities,
  buildMarkdownReport,
  computeCadenceBuckets,
  computeMmpTable,
  computeNormalizedPower,
  computeTrackStats,
  computeTrainingImpact,
  findOptimalOffset,
  smoothSeries,
} from './engine';
import { exportTrackToFit } from './fitExporter';

describe('Analysis engine', () => {
  it('auto-aligns shifted demo activities to exact 0-lag (-3s offset)', () => {
    const [crank, trainer] = generateDemoActivities();
    const res = findOptimalOffset(crank, trainer, 'timestamp', 30);
    expect(res.offsetSec).toBe(-3);
    expect(res.correlation).toBeGreaterThan(0.99);
  });

  it('computes accurate bias, slope, drift, NP, and MMP on aligned demo data', () => {
    const [crank, trainer] = generateDemoActivities();
    trainer.offsetSec = -3;
    const { series } = alignActivities([crank, trainer], 'timestamp');
    const stats = computeTrackStats(series, crank.id, trainer.id, 0, series.x.length - 1);

    expect(stats.overlapSamples).toBeGreaterThan(2000);
    expect(stats.dropouts).toBe(7); // 4s + 3s simulated dropouts
    expect(stats.rSquared).toBeGreaterThan(0.995);
    expect(stats.slope).toBeGreaterThan(0.96);
    expect(stats.slope).toBeLessThan(0.99);
    expect(stats.driftWPerHour).toBeGreaterThan(2); // simulated +3.5W over 35min (~6W/h)
    expect(stats.normalizedPower).toBeGreaterThan(stats.avgPower!);

    const mmp = computeMmpTable(series, [crank.id, trainer.id], 0, series.x.length - 1);
    const mmp5s = mmp.find((r) => r.durationSec === 5);
    expect(mmp5s?.values[crank.id]).toBeGreaterThan(500);

    // Tolerance bands & cadence buckets
    expect(stats.within5Pct).toBeGreaterThan(80);
    const cadBuckets = computeCadenceBuckets(
      series.tracks[crank.id].cadence,
      series.tracks[crank.id].power,
      series.tracks[trainer.id].power,
      0,
      series.x.length - 1
    );
    expect(cadBuckets.some((b) => b.count > 100)).toBe(true);

    // What-if scaling (+2.4% drivetrain compensation) brings mean bias close to 0
    trainer.scalePct = 102.4;
    const { series: scaled } = alignActivities([crank, trainer], 'timestamp');
    const scaledStats = computeTrackStats(scaled, crank.id, trainer.id, 0, scaled.x.length - 1);
    expect(Math.abs(scaledStats.meanBiasPct!)).toBeLessThan(Math.abs(stats.meanBiasPct!));
  });

  it('preserves nulls during centered smoothing and computes exact constant NP', () => {
    const smoothed = smoothSeries([100, 200, null, 200, 100], 3);
    expect(smoothed[2]).toBeNull();
    expect(smoothed[1]).toBe(150);

    const constant = new Array<number | null>(120).fill(250);
    expect(computeNormalizedPower(constant, 0, 119)).toBeCloseTo(250, 5);
  });

  it('parses real user MyWhoosh FIT file cleanly', () => {
    const realFitPath = 'D:\\Users\\marta\\Downloads\\Za1VXNQK1agFX3tkvLAG0xpQl82VL00lE7ZRU6l8.fit';
    const buf = readFileSync(realFitPath);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const activities = parseFitBuffer(ab, 'Za1VXNQK1agFX3tkvLAG0xpQl82VL00lE7ZRU6l8.fit', 0);

    expect(activities.length).toBe(1);
    expect(activities[0].rawRecordCount).toBe(1840);
    expect(activities[0].hasPower).toBe(true);
    expect(activities[0].hasHr).toBe(true);
    expect(activities[0].hasCadence).toBe(true);
    expect(activities[0].creator).toContain('MyWhoosh');
  });

  it('re-imports multi-track exported CSV, detects ERG smoothing, and round-trips .FIT export', () => {
    const csvPath = 'D:\\Users\\marta\\Downloads\\aligned-dual-recording-00-00_04-14.csv';
    const text = readFileSync(csvPath, 'utf-8');
    const tracks = parseCsvText(text, 'aligned-dual-recording-00-00_04-14.csv', 0);
    expect(tracks.length).toBe(2);
    expect(tracks[0].name).toContain('PES-P515');
    expect(tracks[1].name).toContain('KICKR CORE');
    expect(tracks[0].rawRecordCount).toBe(255);
    expect(tracks[1].rawRecordCount).toBe(255);

    // KICKR CORE had Wahoo ERG Power Smoothing enabled -> must be flagged!
    const { series } = alignActivities(tracks, 'timestamp');
    const st = computeTrackStats(series, tracks[0].id, tracks[1].id, 0, series.x.length - 1);
    expect(st.smoothingDetected).toBe(true);

    // Markdown report generation
    const md = buildMarkdownReport(tracks, tracks[0].id, [st], 0, series.x.length - 1, false);
    expect(md).toContain('| Track | Avg W |');
    expect(md).toContain('KICKR CORE');

    // .FIT binary export round-trip
    const fitBytes = exportTrackToFit(tracks[0], series, 0, series.x.length - 1);
    const ab = fitBytes.buffer.slice(fitBytes.byteOffset, fitBytes.byteOffset + fitBytes.byteLength);
    const reparsed = parseFitBuffer(ab, 'exported.fit', 0);
    expect(reparsed.length).toBe(1);
    expect(reparsed[0].rawRecordCount).toBe(255);
    expect(reparsed[0].hasPower).toBe(true);

    // Training impact & Coggan Z1-Z7 distribution
    const imp = computeTrainingImpact(series, tracks[0].id, 250, 0, series.x.length - 1);
    expect(imp.zones.length).toBe(7);
    expect(imp.tss).toBeGreaterThan(0);
    expect(imp.intensityFactor).toBeGreaterThan(0.5);
    const pctSum = imp.zones.reduce((s, z) => s + z.pct, 0);
    expect(pctSum).toBeCloseTo(100, 3);
  });
});
