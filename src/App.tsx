import { useCallback, useMemo, useRef, useState } from 'react';
import type { ActivityFile, AlignmentMode, MetricKey, TrackSummaryStats } from './types';
import { parseActivityFile, TRACK_COLORS } from './parsers/parseActivity';
import {
  alignActivities,
  buildDeltaSeries,
  buildMarkdownReport,
  computeCadenceBuckets,
  computeMmpTable,
  computePowerBuckets,
  computeTrackStats,
  computeTrainingImpact,
  exportAlignedCsv,
  findOptimalOffset,
  formatDuration,
  smoothSeries,
} from './analysis/engine';
import { exportTrackToFit } from './analysis/fitExporter';
import { SyncedChart, type ChartSeriesSpec } from './components/SyncedChart';
import { MmpSection } from './components/MmpSection';
import { ScatterSection } from './components/ScatterSection';
import { ZonesSection } from './components/ZonesSection';
import { LiveTestPanel } from './components/LiveTestPanel';

const SMOOTH_OPTIONS = [1, 3, 5, 10, 30];

function fmt(v: number | null | undefined, digits = 1, suffix = ''): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v.toFixed(digits)}${suffix}`;
}

function fmtSigned(v: number | null | undefined, digits = 1, suffix = ''): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}${suffix}`;
}

export function App() {
  const [activeTab, setActiveTab] = useState<'analyze' | 'live'>('analyze');
  const [activities, setActivities] = useState<ActivityFile[]>([]);
  const [refId, setRefId] = useState<string>('');
  const [alignMode, setAlignMode] = useState<AlignmentMode>('timestamp');
  const [smoothSec, setSmoothSec] = useState<number>(3);
  const [deltaMode, setDeltaMode] = useState<'abs' | 'pct'>('abs');
  const [minPctPower, setMinPctPower] = useState<number>(50);
  const [ftp, setFtp] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('fit-analyzer-ftp'));
      return Number.isFinite(saved) && saved >= 50 && saved <= 600 ? saved : 250;
    } catch {
      return 250;
    }
  });
  const [steadyStateOnly, setSteadyStateOnly] = useState<boolean>(false);
  const [copiedMd, setCopiedMd] = useState<boolean>(false);
  const [zoomRange, setZoomRange] = useState<[number, number] | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [chartsVisible, setChartsVisible] = useState({
    power: true,
    delta: true,
    heartRate: true,
    cadence: true,
    speed: false,
    altitude: false,
    leftBalance: false,
  });

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const activeRefId = useMemo(() => {
    if (activities.some((a) => a.id === refId)) return refId;
    return activities[0]?.id ?? '';
  }, [activities, refId]);

  const handleFiles = useCallback(async (fileList: FileList | File[]) => {
    setErrorMsg(null);
    setStatusMsg(null);
    const files = Array.from(fileList);
    if (files.length === 0) return;

    const parsed: ActivityFile[] = [];
    const errors: string[] = [];

    let colorIdx = activities.length;
    for (const file of files) {
      try {
        const res = await parseActivityFile(file, colorIdx);
        parsed.push(...res);
        colorIdx += res.length;
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    if (errors.length > 0) {
      setErrorMsg(errors.join(' | '));
    }

    if (parsed.length > 0) {
      const refTrack =
        activities.find((a) => a.id === refId) ?? activities[0] ?? parsed[0];
      if (activities.length === 0 && parsed.length > 0) {
        setRefId(parsed[0].id);
      }

      const notes: string[] = [];
      const alignedParsed = parsed.map((track) => {
        if (!refTrack || track.id === refTrack.id) return track;
        const span =
          Math.max(refTrack.endTime, track.endTime) -
          Math.min(refTrack.startTime, track.startTime);
        const mode: AlignmentMode =
          alignMode === 'timestamp' && span <= 86400 ? 'timestamp' : 'elapsed';
        const res = findOptimalOffset(refTrack, track, mode, 120);
        if (res.offsetSec !== 0 && res.overlap >= 30 && res.correlation >= 0.75) {
          notes.push(
            `${track.name}: ${res.offsetSec >= 0 ? '+' : ''}${res.offsetSec}s (r=${res.correlation.toFixed(
              3
            )})`
          );
          return { ...track, offsetSec: res.offsetSec };
        }
        return track;
      });

      setActivities((prev) => [...prev, ...alignedParsed]);
      if (notes.length > 0) {
        setStatusMsg(`Auto-aligned on upload: ${notes.join(' · ')}`);
      }
      setZoomRange(null);
      if (parsed.some((p) => p.hasBalance)) {
        setChartsVisible((c) => ({ ...c, leftBalance: true }));
      }
    }
  }, [activities, alignMode, refId]);

  const handleClearAll = () => {
    setActivities([]);
    setRefId('');
    setZoomRange(null);
    setErrorMsg(null);
    setStatusMsg(null);
  };

  const handleFinishLiveRecording = (recorded: ActivityFile[]) => {
    const ref = recorded[0];
    const alignNotes: string[] = [];
    const alignedTracks = recorded.map((track, idx) => {
      if (idx === 0 || !ref) return track;
      const res = findOptimalOffset(ref, track, 'timestamp', 5);
      if (res.overlap >= 15 && res.correlation > 0.5) {
        alignNotes.push(
          `${track.name}: ${res.offsetSec >= 0 ? '+' : ''}${res.offsetSec}s (r=${res.correlation.toFixed(
            3
          )})`
        );
        return { ...track, offsetSec: res.offsetSec };
      }
      return track;
    });

    setActivities(alignedTracks);
    setRefId(alignedTracks[0]?.id ?? '');
    setAlignMode('timestamp');
    setZoomRange(null);
    setActiveTab('analyze');
    setStatusMsg(
      `Loaded live BLE recording (${alignedTracks.length} sensors, ${formatDuration(
        alignedTracks[0]?.durationSec ?? 0
      )})${alignNotes.length > 0 ? ` · Auto-aligned: ${alignNotes.join(', ')}` : ''}.`
    );
  };

  const updateActivity = (id: string, patch: Partial<ActivityFile>) => {
    setActivities((prev) => prev.map((a) => (a.id === id ? { ...a, ...patch } : a)));
  };

  const removeActivity = (id: string) => {
    setActivities((prev) => prev.filter((a) => a.id !== id));
    setZoomRange(null);
  };

  const { series: aligned, effectiveMode, fellBackToElapsed } = useMemo(
    () => alignActivities(activities, alignMode),
    [activities, alignMode]
  );

  const handleAutoAlignTrack = (targetId: string) => {
    const ref = activities.find((a) => a.id === activeRefId);
    const tgt = activities.find((a) => a.id === targetId);
    if (!ref || !tgt || ref.id === tgt.id) return;
    const res = findOptimalOffset(ref, tgt, effectiveMode, 180);
    updateActivity(tgt.id, { offsetSec: res.offsetSec });
    setStatusMsg(
      `Aligned "${tgt.name}" to "${ref.name}": offset ${res.offsetSec >= 0 ? '+' : ''}${
        res.offsetSec
      }s (r = ${res.correlation.toFixed(4)}, ${res.overlap} overlapping seconds).`
    );
  };

  const handleAutoAlignAll = () => {
    const ref = activities.find((a) => a.id === activeRefId);
    if (!ref) return;
    const notes: string[] = [];
    setActivities((prev) =>
      prev.map((a) => {
        if (a.id === ref.id) return a;
        const res = findOptimalOffset(ref, a, effectiveMode, 180);
        notes.push(
          `${a.name}: ${res.offsetSec >= 0 ? '+' : ''}${res.offsetSec}s (r=${res.correlation.toFixed(
            4
          )})`
        );
        return { ...a, offsetSec: res.offsetSec };
      })
    );
    if (notes.length > 0) {
      setStatusMsg(`Auto-aligned vs "${ref.name}": ${notes.join(' · ')}`);
    }
  };

  const visibleActivities = useMemo(
    () => activities.filter((a) => a.visible),
    [activities]
  );

  const totalLen = aligned.x.length;
  const startIdx = zoomRange ? Math.max(0, Math.min(zoomRange[0], totalLen - 1)) : 0;
  const endIdx = zoomRange ? Math.max(startIdx, Math.min(zoomRange[1], totalLen - 1)) : Math.max(0, totalLen - 1);

  // Build smoothed series for charts
  const buildMetricSeries = useCallback(
    (metric: MetricKey, smoothing: number): ChartSeriesSpec[] => {
      return visibleActivities
        .filter((a) => {
          if (metric === 'power') return a.hasPower;
          if (metric === 'heartRate') return a.hasHr;
          if (metric === 'cadence') return a.hasCadence;
          if (metric === 'speed') return a.hasSpeed;
          if (metric === 'altitude') return a.hasAltitude;
          if (metric === 'leftBalance') return a.hasBalance;
          return true;
        })
        .map((a) => ({
          label: a.id === activeRefId ? `${a.name} (Ref)` : a.name,
          color: a.color,
          values: smoothSeries(aligned.tracks[a.id]?.[metric] ?? [], smoothing),
          width: a.id === activeRefId ? 1.8 : 1.4,
        }));
    },
    [visibleActivities, activeRefId, aligned]
  );

  const powerSeries = useMemo(() => buildMetricSeries('power', smoothSec), [buildMetricSeries, smoothSec]);
  const hrSeries = useMemo(() => buildMetricSeries('heartRate', Math.min(smoothSec, 5)), [buildMetricSeries, smoothSec]);
  const cadSeries = useMemo(() => buildMetricSeries('cadence', smoothSec), [buildMetricSeries, smoothSec]);
  const speedSeries = useMemo(() => buildMetricSeries('speed', smoothSec), [buildMetricSeries, smoothSec]);
  const altSeries = useMemo(() => buildMetricSeries('altitude', 1), [buildMetricSeries]);
  const balSeries = useMemo(() => buildMetricSeries('leftBalance', Math.max(smoothSec, 3)), [buildMetricSeries, smoothSec]);

  const deltaSeries = useMemo<ChartSeriesSpec[]>(() => {
    const refP = aligned.tracks[activeRefId]?.power;
    if (!refP) return [];
    const refSmoothed = smoothSeries(refP, smoothSec);
    return visibleActivities
      .filter((a) => a.id !== activeRefId && a.hasPower)
      .map((a) => {
        const tgtSmoothed = smoothSeries(aligned.tracks[a.id]?.power ?? [], smoothSec);
        return {
          label: `${a.name} − Ref`,
          color: a.color,
          values: buildDeltaSeries(refSmoothed, tgtSmoothed, deltaMode, minPctPower),
          width: 1.5,
        };
      });
  }, [aligned, activeRefId, visibleActivities, smoothSec, deltaMode, minPctPower]);

  // Summary stats (computed on raw 1-second aligned data for maximum accuracy!)
  const statsList = useMemo<TrackSummaryStats[]>(() => {
    if (totalLen === 0) return [];
    return visibleActivities.map((a) =>
      computeTrackStats(aligned, activeRefId, a.id, startIdx, endIdx, minPctPower, steadyStateOnly)
    );
  }, [aligned, visibleActivities, activeRefId, startIdx, endIdx, minPctPower, steadyStateOnly, totalLen]);

  const statsById = useMemo(() => {
    const m: Record<string, TrackSummaryStats> = {};
    for (const s of statsList) m[s.activityId] = s;
    return m;
  }, [statsList]);

  // Power & cadence buckets per non-ref track
  const bucketTables = useMemo(() => {
    const refP = aligned.tracks[activeRefId]?.power;
    if (!refP || totalLen === 0) return [];
    return visibleActivities
      .filter((a) => a.id !== activeRefId && a.hasPower)
      .map((a) => ({
        activity: a,
        buckets: computePowerBuckets(refP, aligned.tracks[a.id]?.power ?? [], startIdx, endIdx),
      }));
  }, [aligned, activeRefId, visibleActivities, startIdx, endIdx, totalLen]);

  const cadenceBucketTables = useMemo(() => {
    const refP = aligned.tracks[activeRefId]?.power;
    const refC = aligned.tracks[activeRefId]?.cadence;
    if (!refP || !refC || totalLen === 0) return [];
    const hasAnyCad = refC.some((v) => v !== null && v > 0);
    if (!hasAnyCad) return [];
    return visibleActivities
      .filter((a) => a.id !== activeRefId && a.hasPower)
      .map((a) => ({
        activity: a,
        buckets: computeCadenceBuckets(
          refC,
          refP,
          aligned.tracks[a.id]?.power ?? [],
          startIdx,
          endIdx,
          minPctPower
        ),
      }));
  }, [aligned, activeRefId, visibleActivities, startIdx, endIdx, minPctPower, totalLen]);

  // MMP table
  const mmpRows = useMemo(() => {
    if (totalLen === 0) return [];
    const ids = visibleActivities.filter((a) => a.hasPower).map((a) => a.id);
    if (ids.length === 0) return [];
    return computeMmpTable(aligned, ids, startIdx, endIdx);
  }, [aligned, visibleActivities, startIdx, endIdx, totalLen]);

  // Power Zones & Training Impact (Z1-Z7, IF, TSS)
  const trainingImpacts = useMemo(() => {
    if (totalLen === 0) return [];
    return visibleActivities
      .filter((a) => a.hasPower)
      .map((a) => computeTrainingImpact(aligned, a.id, ftp, startIdx, endIdx));
  }, [aligned, visibleActivities, ftp, startIdx, endIdx, totalLen]);

  const handleFtpChange = (nextFtp: number) => {
    setFtp(nextFtp);
    try {
      localStorage.setItem('fit-analyzer-ftp', String(nextFtp));
    } catch {
      // ignore
    }
  };

  const refActivity = activities.find((a) => a.id === activeRefId);

  const handleExportCsv = () => {
    if (activities.length === 0 || totalLen === 0) return;
    const csv = exportAlignedCsv(activities, aligned, startIdx, endIdx);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `aligned-dual-recording-${formatDuration(startIdx).replace(/:/g, '-')}_${formatDuration(
      endIdx
    ).replace(/:/g, '-')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportFit = (act: ActivityFile) => {
    if (totalLen === 0) return;
    try {
      const bytes = exportTrackToFit(act, aligned, startIdx, endIdx);
      const copy = new Uint8Array(bytes);
      const blob = new Blob([copy], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const safeName = act.name.replace(/[^a-zA-Z0-9_-]+/g, '_');
      a.href = url;
      a.download = `${safeName}.fit`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyMarkdown = async () => {
    if (statsList.length === 0) return;
    const md = buildMarkdownReport(
      activities,
      activeRefId,
      statsList,
      startIdx,
      endIdx,
      steadyStateOnly
    );
    try {
      await navigator.clipboard.writeText(md);
      setCopiedMd(true);
      window.setTimeout(() => setCopiedMd(false), 2000);
    } catch {
      setErrorMsg('Clipboard access blocked by browser.');
    }
  };

  const handleSelectLap = (lapIdxStr: string) => {
    if (!lapIdxStr || !refActivity) {
      setZoomRange(null);
      return;
    }
    const lap = refActivity.laps.find((l) => String(l.index) === lapIdxStr);
    if (!lap) return;
    const originTs = aligned.unixTimes[0];
    const s = Math.max(0, Math.round(lap.startTime + refActivity.offsetSec - originTs));
    const e = Math.min(totalLen - 1, Math.round(lap.endTime + refActivity.offsetSec - originTs));
    if (e - s >= 5) setZoomRange([s, e]);
  };

  return (
    <div
      className={`app-shell ${isDragging ? 'dragging' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        if (e.dataTransfer.files?.length) {
          handleFiles(e.dataTransfer.files);
        }
      }}
    >
      <header className="topbar">
        <div className="topbar-left">
          <h1 className="wordmark">
            fit<span className="wordmark-muted">/analyzer</span>
          </h1>
          <div className="nav-tabs">
            <button
              className={activeTab === 'analyze' ? 'active' : ''}
              onClick={() => setActiveTab('analyze')}
            >
              Files
            </button>
            <button
              className={activeTab === 'live' ? 'active' : ''}
              onClick={() => setActiveTab('live')}
            >
              Live BLE
            </button>
          </div>
        </div>
        <div className="topbar-actions">
          <input
            ref={fileInputRef}
            type="file"
            accept=".fit,.tcx,.gpx,.csv"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) {
                setActiveTab('analyze');
                handleFiles(e.target.files);
              }
              e.target.value = '';
            }}
          />
          <button className="btn btn-primary" onClick={() => fileInputRef.current?.click()}>
            + Add FIT / TCX / GPX / CSV
          </button>
          {activities.length > 0 && activeTab === 'analyze' && (
            <>
              <button className="btn" onClick={handleCopyMarkdown}>
                {copiedMd ? 'Copied!' : 'Copy Markdown'}
              </button>
              <button className="btn" onClick={handleExportCsv}>
                Export CSV
              </button>
              <button className="btn btn-danger-ghost" onClick={handleClearAll}>
                Clear
              </button>
            </>
          )}
        </div>
      </header>

      {errorMsg && (
        <div className="banner banner-error">
          <span>{errorMsg}</span>
          <button className="banner-close" onClick={() => setErrorMsg(null)}>
            ×
          </button>
        </div>
      )}

      {statusMsg && (
        <div className="banner banner-info">
          <span>{statusMsg}</span>
          <button className="banner-close" onClick={() => setStatusMsg(null)}>
            ×
          </button>
        </div>
      )}

      {fellBackToElapsed && (
        <div className="banner banner-warn">
          Files are more than 24 hours apart — automatically switched to Elapsed (Start = 0s) alignment.
        </div>
      )}

      {activeTab === 'live' ? (
        <LiveTestPanel
          onFinishRecording={handleFinishLiveRecording}
          onSwitchToFiles={() => setActiveTab('analyze')}
        />
      ) : activities.length === 0 ? (
        <main className="empty-state">
          <div
            className="dropzone"
            onClick={() => fileInputRef.current?.click()}
            role="button"
            tabIndex={0}
          >
            <div className="dropzone-title">Drop .fit, .tcx, .gpx, or .csv files here</div>
            <div className="dropzone-sub">
              Runs locally in your browser. Nothing is uploaded.
            </div>
            <div className="dropzone-actions" onClick={(e) => e.stopPropagation()}>
              <button className="btn btn-primary" onClick={() => fileInputRef.current?.click()}>
                Choose files
              </button>
              <button className="btn" onClick={() => setActiveTab('live')}>
                Live BLE test
              </button>
            </div>
          </div>
        </main>
      ) : (
        <main className="workspace">
          {/* Smoothing auto-detection banner */}
          {(() => {
            const smoothed = statsList
              .filter((s) => s.smoothingDetected)
              .map((s) => activities.find((a) => a.id === s.activityId)?.name)
              .filter(Boolean);
            if (smoothed.length === 0) return null;
            return (
              <div className="banner banner-warn" style={{ margin: 0 }}>
                <span>
                  <strong>ERG / Power Smoothing detected</strong> on{' '}
                  <strong>{smoothed.join(', ')}</strong> — second-to-second variance is artificially
                  flattened (e.g. Wahoo ERG Power Smoothing), which distorts R² and RMSE.
                </span>
              </div>
            );
          })()}

          {/* Compact comparison summary strip */}
          {(() => {
            const cmp = statsList.find((s) => s.activityId !== activeRefId && s.overlapSamples >= 10);
            const cmpAct = cmp ? activities.find((a) => a.id === cmp.activityId) : null;
            if (!cmp || !cmpAct) return null;
            return (
              <div className="summary-strip">
                <div className="summary-item">
                  <span className="dot" style={{ background: cmpAct.color }} />
                  <strong>{cmpAct.name} vs Ref</strong>
                </div>
                <div className="summary-item">
                  <span className="summary-label">Bias</span>
                  <span className="summary-val">
                    {fmtSigned(cmp.meanBiasW, 1, 'W')} ({fmtSigned(cmp.meanBiasPct, 2, '%')})
                  </span>
                </div>
                <div className="summary-item">
                  <span className="summary-label">R²</span>
                  <span className="summary-val">{fmt(cmp.rSquared, 4)}</span>
                </div>
                <div className="summary-item">
                  <span className="summary-label">RMSE</span>
                  <span className="summary-val">{fmt(cmp.rmseW, 1, 'W')}</span>
                </div>
                {cmp.slope != null && cmp.intercept != null && (
                  <div className="summary-item">
                    <span className="summary-label">Fit</span>
                    <span className="summary-val">
                      {cmp.slope.toFixed(3)}x {cmp.intercept >= 0 ? '+' : '−'}{' '}
                      {Math.abs(cmp.intercept).toFixed(1)}W
                    </span>
                  </div>
                )}
                <div className="summary-item">
                  <span className="summary-label">Drift</span>
                  <span className="summary-val">{fmtSigned(cmp.driftWPerHour, 1, ' W/h')}</span>
                </div>
                {cmp.within2Pct != null && cmp.within5Pct != null && (
                  <div className="summary-item">
                    <span className="summary-label">Within ±2% / ±5%</span>
                    <span className="summary-val">
                      {cmp.within2Pct.toFixed(0)}% / {cmp.within5Pct.toFixed(0)}%
                    </span>
                  </div>
                )}
              </div>
            );
          })()}

          {/* Loaded Tracks & Alignment Table */}
          <section className="card">
            <div className="section-header">
              <h3>Loaded Tracks ({activities.length})</h3>
              <div className="inline-controls">
                {activities.length >= 2 && (
                  <button className="btn btn-sm btn-primary" onClick={handleAutoAlignAll}>
                    Auto-Align All vs Ref
                  </button>
                )}
              </div>
            </div>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th style={{ width: 32 }}>Show</th>
                    <th style={{ width: 44 }}>Ref</th>
                    <th>Track Name (editable)</th>
                    <th>Source / Format</th>
                    <th className="num">Duration</th>
                    <th className="num">Records</th>
                    <th className="num">Time Offset (s)</th>
                    <th className="num" title="What-if scaling &amp; zero-offset simulation (e.g. +2.5% drivetrain loss)">
                      Scale % / Offset W
                    </th>
                    <th style={{ width: 148 }}>Actions</th>
                    <th style={{ width: 32 }}></th>
                  </tr>
                </thead>
                <tbody>
                  {activities.map((a, idx) => (
                    <tr key={a.id} className={!a.visible ? 'row-dim' : ''}>
                      <td>
                        <input
                          type="checkbox"
                          checked={a.visible}
                          onChange={(e) => updateActivity(a.id, { visible: e.target.checked })}
                        />
                      </td>
                      <td>
                        <input
                          type="radio"
                          name="refTrack"
                          checked={a.id === activeRefId}
                          onChange={() => setRefId(a.id)}
                          title="Set as Reference (Baseline)"
                        />
                      </td>
                      <td>
                        <div className="track-name-cell">
                          <span
                            className="dot"
                            style={{ background: a.color || TRACK_COLORS[idx % TRACK_COLORS.length] }}
                          />
                          <input
                            type="text"
                            className="inline-input"
                            value={a.name}
                            onChange={(e) => updateActivity(a.id, { name: e.target.value })}
                          />
                        </div>
                      </td>
                      <td className="muted">{a.creator}</td>
                      <td className="num mono">{formatDuration(a.durationSec)}</td>
                      <td className="num mono">
                        {a.rawRecordCount.toLocaleString()}
                        {a.missingSeconds > 0 && (
                          <span className="pill-warn" title="Missing 1s timestamps in file">
                            −{a.missingSeconds}s
                          </span>
                        )}
                      </td>
                      <td className="num">
                        <div className="offset-controls">
                          <button
                            className="btn-xs"
                            onClick={() => updateActivity(a.id, { offsetSec: a.offsetSec - 10 })}
                          >
                            −10
                          </button>
                          <button
                            className="btn-xs"
                            onClick={() => updateActivity(a.id, { offsetSec: a.offsetSec - 1 })}
                          >
                            −1
                          </button>
                          <input
                            type="number"
                            className="offset-input mono"
                            value={a.offsetSec}
                            onChange={(e) =>
                              updateActivity(a.id, { offsetSec: Math.round(Number(e.target.value) || 0) })
                            }
                          />
                          <button
                            className="btn-xs"
                            onClick={() => updateActivity(a.id, { offsetSec: a.offsetSec + 1 })}
                          >
                            +1
                          </button>
                          <button
                            className="btn-xs"
                            onClick={() => updateActivity(a.id, { offsetSec: a.offsetSec + 10 })}
                          >
                            +10
                          </button>
                        </div>
                      </td>
                      <td className="num">
                        <div className="offset-controls">
                          <input
                            type="number"
                            step={0.5}
                            min={50}
                            max={150}
                            className="offset-input mono"
                            style={{ width: 58 }}
                            value={a.scalePct}
                            title="Scale factor in % (100 = raw, 102.5 = +2.5%)"
                            onChange={(e) =>
                              updateActivity(a.id, {
                                scalePct: Math.max(50, Math.min(150, Number(e.target.value) || 100)),
                              })
                            }
                          />
                          <span className="muted">%</span>
                          <input
                            type="number"
                            step={1}
                            className="offset-input mono"
                            style={{ width: 48 }}
                            value={a.powerOffsetW}
                            title="Constant power offset in Watts (0 = raw)"
                            onChange={(e) =>
                              updateActivity(a.id, {
                                powerOffsetW: Math.round(Number(e.target.value) || 0),
                              })
                            }
                          />
                          <span className="muted">W</span>
                          {(a.scalePct !== 100 || a.powerOffsetW !== 0) && (
                            <button
                              className="btn-xs"
                              title="Reset to raw (100%, 0W)"
                              onClick={() => updateActivity(a.id, { scalePct: 100, powerOffsetW: 0 })}
                            >
                              ↺
                            </button>
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="inline-controls">
                          {a.id === activeRefId ? (
                            <span className="pill-ref">Baseline</span>
                          ) : (
                            <button
                              className="btn btn-xs-text"
                              onClick={() => handleAutoAlignTrack(a.id)}
                            >
                              Auto-Align
                            </button>
                          )}
                          <button
                            className="btn btn-xs-text"
                            title="Export this track (current zoom/offset/scale) as a .FIT file"
                            onClick={() => handleExportFit(a)}
                          >
                            .FIT
                          </button>
                        </div>
                      </td>
                      <td>
                        <button
                          className="btn-icon"
                          title="Remove track"
                          onClick={() => removeActivity(a.id)}
                        >
                          ×
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* Controls Toolbar */}
          <section className="card toolbar">
            <div className="toolbar-group">
              <span className="toolbar-label">Alignment</span>
              <div className="segmented">
                <button
                  className={alignMode === 'timestamp' ? 'active' : ''}
                  onClick={() => {
                    setAlignMode('timestamp');
                    setZoomRange(null);
                  }}
                >
                  UTC Timestamp
                </button>
                <button
                  className={alignMode === 'elapsed' ? 'active' : ''}
                  onClick={() => {
                    setAlignMode('elapsed');
                    setZoomRange(null);
                  }}
                >
                  Elapsed (0s)
                </button>
              </div>
            </div>

            <div className="toolbar-group">
              <span className="toolbar-label">Chart Smoothing</span>
              <div className="segmented">
                {SMOOTH_OPTIONS.map((s) => (
                  <button
                    key={s}
                    className={smoothSec === s ? 'active' : ''}
                    onClick={() => setSmoothSec(s)}
                  >
                    {s === 1 ? 'Raw' : `${s}s`}
                  </button>
                ))}
              </div>
            </div>

            <div className="toolbar-group">
              <span className="toolbar-label">Delta</span>
              <div className="segmented">
                <button
                  className={deltaMode === 'abs' ? 'active' : ''}
                  onClick={() => setDeltaMode('abs')}
                >
                  Watts
                </button>
                <button
                  className={deltaMode === 'pct' ? 'active' : ''}
                  onClick={() => setDeltaMode('pct')}
                >
                  %
                </button>
              </div>
              {deltaMode === 'pct' && (
                <label className="min-w-label" title="Ignore seconds where reference power is below this threshold for % calculation">
                  ≥
                  <input
                    type="number"
                    className="offset-input mono"
                    style={{ width: 52 }}
                    value={minPctPower}
                    min={1}
                    max={300}
                    onChange={(e) => setMinPctPower(Math.max(1, Number(e.target.value) || 50))}
                  />
                  W
                </label>
              )}
              <label
                className="check-pill"
                title="Exclude rapid power transitions (|ΔP| > 15 W/s) from accuracy metrics so 1s lag does not skew RMSE/R²"
              >
                <input
                  type="checkbox"
                  checked={steadyStateOnly}
                  onChange={(e) => setSteadyStateOnly(e.target.checked)}
                />
                Steady-State
              </label>
            </div>

            <div className="toolbar-group">
              <span className="toolbar-label">Charts</span>
              <div className="check-group">
                {(
                  [
                    ['power', 'Power'],
                    ['delta', 'Delta'],
                    ['heartRate', 'HR'],
                    ['cadence', 'Cad'],
                    ['speed', 'Speed'],
                    ['altitude', 'Alt'],
                    ['leftBalance', 'L/R%'],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key} className="check-pill">
                    <input
                      type="checkbox"
                      checked={chartsVisible[key]}
                      onChange={(e) =>
                        setChartsVisible((prev) => ({ ...prev, [key]: e.target.checked }))
                      }
                    />
                    {label}
                  </label>
                ))}
              </div>
            </div>

            <div className="toolbar-group toolbar-right">
              {refActivity && refActivity.laps.length > 1 && (
                <select
                  className="select-sm"
                  defaultValue=""
                  onChange={(e) => handleSelectLap(e.target.value)}
                >
                  <option value="">Jump to Lap…</option>
                  {refActivity.laps.map((l) => (
                    <option key={l.index} value={String(l.index)}>
                      Lap {l.index} ({formatDuration(l.duration)}
                      {l.avgPower != null ? `, ${Math.round(l.avgPower)}W` : ''})
                    </option>
                  ))}
                </select>
              )}
              <span className="selection-badge mono">
                {formatDuration(startIdx)} – {formatDuration(endIdx)} ({formatDuration(endIdx - startIdx)})
              </span>
              {zoomRange && (
                <button className="btn btn-sm" onClick={() => setZoomRange(null)}>
                  Reset Zoom
                </button>
              )}
            </div>
          </section>

          {/* Synchronized Time-Series Charts */}
          <section className="charts-stack">
            {chartsVisible.power && powerSeries.length > 0 && (
              <SyncedChart
                title={`Power (${smoothSec === 1 ? 'Raw 1s' : `${smoothSec}s centered avg`})`}
                unit="W"
                x={aligned.x}
                series={powerSeries}
                syncKey="fit-sync"
                height={240}
                zoomRange={zoomRange}
                onZoomChange={setZoomRange}
              />
            )}

            {chartsVisible.delta && deltaSeries.length > 0 && (
              <SyncedChart
                title={`Power Difference vs Reference (${deltaMode === 'abs' ? 'Track − Ref' : '% diff'})`}
                unit={deltaMode === 'abs' ? 'W' : '%'}
                x={aligned.x}
                series={deltaSeries}
                syncKey="fit-sync"
                height={170}
                zoomRange={zoomRange}
                onZoomChange={setZoomRange}
                showZeroLine
              />
            )}

            {chartsVisible.heartRate && hrSeries.length > 0 && (
              <SyncedChart
                title="Heart Rate"
                unit="bpm"
                x={aligned.x}
                series={hrSeries}
                syncKey="fit-sync"
                height={160}
                zoomRange={zoomRange}
                onZoomChange={setZoomRange}
              />
            )}

            {chartsVisible.cadence && cadSeries.length > 0 && (
              <SyncedChart
                title="Cadence"
                unit="rpm"
                x={aligned.x}
                series={cadSeries}
                syncKey="fit-sync"
                height={150}
                zoomRange={zoomRange}
                onZoomChange={setZoomRange}
              />
            )}

            {chartsVisible.speed && speedSeries.length > 0 && (
              <SyncedChart
                title="Speed"
                unit="km/h"
                x={aligned.x}
                series={speedSeries}
                syncKey="fit-sync"
                height={150}
                zoomRange={zoomRange}
                onZoomChange={setZoomRange}
              />
            )}

            {chartsVisible.altitude && altSeries.length > 0 && (
              <SyncedChart
                title="Altitude"
                unit="m"
                x={aligned.x}
                series={altSeries}
                syncKey="fit-sync"
                height={140}
                zoomRange={zoomRange}
                onZoomChange={setZoomRange}
              />
            )}

            {chartsVisible.leftBalance && balSeries.length > 0 && (
              <SyncedChart
                title="Left Pedal Balance"
                unit="% L"
                x={aligned.x}
                series={balSeries}
                syncKey="fit-sync"
                height={140}
                zoomRange={zoomRange}
                onZoomChange={setZoomRange}
              />
            )}
          </section>

          {/* Summary & Statistical Comparison Table */}
          <section className="card">
            <div className="section-header">
              <h3>
                Summary &amp; Accuracy Metrics{' '}
                <span className="muted">
                  (raw 1s data · {zoomRange ? 'zoomed selection' : 'full ride'})
                </span>
              </h3>
            </div>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Track</th>
                    <th className="num">Valid s</th>
                    <th className="num">Dropouts</th>
                    <th className="num">Avg W</th>
                    <th className="num">Avg ≠0</th>
                    <th className="num">NP</th>
                    <th className="num">Max W</th>
                    <th className="num">Work kJ</th>
                    <th className="num">Avg HR</th>
                    <th className="num">Cad ≠0</th>
                    <th className="num">Mean Bias</th>
                    <th className="num">Median Bias</th>
                    <th className="num">MAE / RMSE</th>
                    <th className="num">R²</th>
                    <th className="num">Linear Fit (a·x + b)</th>
                    <th className="num">Drift</th>
                    <th className="num" title="% of active seconds (≥50W) within ±2% and ±5% of reference">
                      ±2% / ±5%
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {statsList.map((st) => {
                    const act = activities.find((a) => a.id === st.activityId);
                    if (!act) return null;
                    const isRef = act.id === activeRefId;
                    return (
                      <tr key={st.activityId}>
                        <td>
                          <span className="dot" style={{ background: act.color }} />
                          <strong>{act.name}</strong>
                          {isRef && <span className="pill-ref" style={{ marginLeft: 6 }}>Ref</span>}
                        </td>
                        <td className="num mono">{st.validSamples.toLocaleString()}</td>
                        <td className="num mono">
                          {st.dropouts > 0 ? (
                            <span className="pill-warn">{st.dropouts}s</span>
                          ) : (
                            '0'
                          )}
                        </td>
                        <td className="num mono">{fmt(st.avgPower, 1)}</td>
                        <td className="num mono">{fmt(st.avgPowerNonZero, 1)}</td>
                        <td className="num mono">{fmt(st.normalizedPower, 1)}</td>
                        <td className="num mono">{fmt(st.maxPower, 0)}</td>
                        <td className="num mono">{fmt(st.workKj, 0)}</td>
                        <td className="num mono">{fmt(st.avgHr, 1)}</td>
                        <td className="num mono">{fmt(st.avgCadenceNonZero, 1)}</td>
                        <td className="num mono">
                          {isRef ? (
                            <span className="muted">baseline</span>
                          ) : (
                            <>
                              <strong>{fmtSigned(st.meanBiasW, 2, 'W')}</strong>{' '}
                              <span
                                className={`diff-tag ${
                                  st.meanBiasPct != null && Math.abs(st.meanBiasPct) > 3
                                    ? 'diff-high'
                                    : st.meanBiasPct != null && Math.abs(st.meanBiasPct) > 1.5
                                    ? 'diff-med'
                                    : 'diff-ok'
                                }`}
                              >
                                {fmtSigned(st.meanBiasPct, 2, '%')}
                              </span>
                            </>
                          )}
                        </td>
                        <td className="num mono">{isRef ? '—' : fmtSigned(st.medianBiasW, 1, 'W')}</td>
                        <td className="num mono">
                          {isRef ? '—' : `${fmt(st.maeW, 1)} / ${fmt(st.rmseW, 1)} W`}
                        </td>
                        <td className="num mono">{isRef ? '—' : fmt(st.rSquared, 4)}</td>
                        <td className="num mono">
                          {isRef || st.slope == null || st.intercept == null
                            ? '—'
                            : `${st.slope.toFixed(3)}x ${st.intercept >= 0 ? '+' : '−'} ${Math.abs(
                                st.intercept
                              ).toFixed(1)}W`}
                        </td>
                        <td className="num mono">
                          {isRef ? '—' : fmtSigned(st.driftWPerHour, 1, ' W/h')}
                        </td>
                        <td className="num mono">
                          {isRef || st.within2Pct == null || st.within5Pct == null
                            ? '—'
                            : `${st.within2Pct.toFixed(0)}% / ${st.within5Pct.toFixed(0)}%`}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* Power Band & Cadence Band Breakdown */}
          {(bucketTables.length > 0 || cadenceBucketTables.length > 0) && (
            <section className="two-col">
              {bucketTables.length > 0 && (
                <div className="card">
                  <div className="section-header">
                    <h3>Accuracy by Power Band</h3>
                  </div>
                  <div className="buckets-grid">
                    {bucketTables.map(({ activity, buckets }) => (
                      <div key={activity.id} className="table-wrap">
                        <div className="subtable-title">
                          <span className="dot" style={{ background: activity.color }} />
                          {activity.name} vs Reference
                        </div>
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>Power Band</th>
                              <th className="num">Seconds</th>
                              <th className="num">Ref Avg</th>
                              <th className="num">Track Avg</th>
                              <th className="num">Bias (W)</th>
                              <th className="num">Bias (%)</th>
                            </tr>
                          </thead>
                          <tbody>
                            {buckets.map((b) => (
                              <tr key={b.label} className={b.count === 0 ? 'row-dim' : ''}>
                                <td className="mono">{b.label}</td>
                                <td className="num mono">{b.count}</td>
                                <td className="num mono">{fmt(b.refAvgW, 1, ' W')}</td>
                                <td className="num mono">{fmt(b.trackAvgW, 1, ' W')}</td>
                                <td className="num mono">{fmtSigned(b.biasW, 1, ' W')}</td>
                                <td className="num mono">
                                  {b.biasPct !== null ? (
                                    <span
                                      className={`diff-tag ${
                                        Math.abs(b.biasPct) > 3
                                          ? 'diff-high'
                                          : Math.abs(b.biasPct) > 1.5
                                          ? 'diff-med'
                                          : 'diff-ok'
                                      }`}
                                    >
                                      {fmtSigned(b.biasPct, 2, '%')}
                                    </span>
                                  ) : (
                                    '—'
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {cadenceBucketTables.length > 0 && (
                <div className="card">
                  <div className="section-header">
                    <h3>
                      Accuracy by Cadence Band{' '}
                      <span className="muted">(active ≥ {minPctPower}W)</span>
                    </h3>
                  </div>
                  <div className="buckets-grid">
                    {cadenceBucketTables.map(({ activity, buckets }) => (
                      <div key={activity.id} className="table-wrap">
                        <div className="subtable-title">
                          <span className="dot" style={{ background: activity.color }} />
                          {activity.name} vs Reference
                        </div>
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>Cadence Band</th>
                              <th className="num">Seconds</th>
                              <th className="num">Ref Avg</th>
                              <th className="num">Track Avg</th>
                              <th className="num">Bias (W)</th>
                              <th className="num">Bias (%)</th>
                            </tr>
                          </thead>
                          <tbody>
                            {buckets.map((b) => (
                              <tr key={b.label} className={b.count === 0 ? 'row-dim' : ''}>
                                <td className="mono">{b.label}</td>
                                <td className="num mono">{b.count}</td>
                                <td className="num mono">{fmt(b.refAvgW, 1, ' W')}</td>
                                <td className="num mono">{fmt(b.trackAvgW, 1, ' W')}</td>
                                <td className="num mono">{fmtSigned(b.biasW, 1, ' W')}</td>
                                <td className="num mono">
                                  {b.biasPct !== null ? (
                                    <span
                                      className={`diff-tag ${
                                        Math.abs(b.biasPct) > 3
                                          ? 'diff-high'
                                          : Math.abs(b.biasPct) > 1.5
                                          ? 'diff-med'
                                          : 'diff-ok'
                                      }`}
                                    >
                                      {fmtSigned(b.biasPct, 2, '%')}
                                    </span>
                                  ) : (
                                    '—'
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}

          {/* Power Zones & Training Impact (Z1-Z7, IF, TSS) */}
          <ZonesSection
            impacts={trainingImpacts}
            activities={activities}
            refId={activeRefId}
            ftp={ftp}
            onFtpChange={handleFtpChange}
          />

          {/* Scatter / Bland-Altman + MMP Curve */}
          <section className="two-col">
            <ScatterSection
              aligned={aligned}
              activities={activities}
              refId={activeRefId}
              statsById={statsById}
              startIdx={startIdx}
              endIdx={endIdx}
            />
            <MmpSection rows={mmpRows} activities={activities} refId={activeRefId} />
          </section>
        </main>
      )}
    </div>
  );
}
