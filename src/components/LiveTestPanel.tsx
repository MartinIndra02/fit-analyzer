import { useEffect, useRef, useState } from 'react';
import type { ActivityFile } from '../types';
import { TRACK_COLORS } from '../parsers/parseActivity';
import {
  connectHeartRateSensor,
  connectPowerSensor,
  isWebBluetoothSupported,
  type ConnectedBleSensor,
  type LiveSensorReading,
} from '../ble/bleManager';
import { formatDuration } from '../analysis/engine';

interface LiveTestPanelProps {
  onFinishRecording: (activities: ActivityFile[]) => void;
}

interface RecordedBuffer {
  timestamps: number[];
  power: Record<string, (number | null)[]>;
  cadence: Record<string, (number | null)[]>;
  leftBalance: Record<string, (number | null)[]>;
  heartRate: (number | null)[];
}

const STEP_PRESETS: { name: string; steps: { watts: number; sec: number }[] }[] = [
  {
    name: '4-Step Calibration (150→300W · 4 min)',
    steps: [
      { watts: 150, sec: 60 },
      { watts: 200, sec: 60 },
      { watts: 250, sec: 60 },
      { watts: 300, sec: 60 },
    ],
  },
  {
    name: '5-Step Extended (120→320W · 7.5 min)',
    steps: [
      { watts: 120, sec: 90 },
      { watts: 170, sec: 90 },
      { watts: 220, sec: 90 },
      { watts: 270, sec: 90 },
      { watts: 320, sec: 90 },
    ],
  },
];

const STALE_MS = 2500;

export function LiveTestPanel({ onFinishRecording }: LiveTestPanelProps) {
  const [sensors, setSensors] = useState<ConnectedBleSensor[]>([]);
  const [refSensorId, setRefSensorId] = useState<string>('');
  const [bleError, setBleError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);

  // Recording state
  const [isRecording, setIsRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [nowTick, setNowTick] = useState(() => Date.now());

  // ERG control state
  const [ergWatts, setErgWatts] = useState<number>(150);
  const [ergStatus, setErgStatus] = useState<string | null>(null);
  const [activePresetIdx, setActivePresetIdx] = useState<number | null>(null);
  const [presetStepIdx, setPresetStepIdx] = useState<number>(0);
  const [presetStepRemaining, setPresetStepRemaining] = useState<number>(0);

  const sensorsRef = useRef<ConnectedBleSensor[]>([]);
  sensorsRef.current = sensors;

  const bufferRef = useRef<RecordedBuffer>({
    timestamps: [],
    power: {},
    cadence: {},
    leftBalance: {},
    heartRate: [],
  });
  const liveCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const supported = isWebBluetoothSupported();
  const powerSensors = sensors.filter((s) => s.kind === 'power');
  const hrSensor = sensors.find((s) => s.kind === 'hr');
  const ergSensor = powerSensors.find((s) => s.supportsErg && s.connected);
  const activeRefId = powerSensors.some((s) => s.id === refSensorId)
    ? refSensorId
    : powerSensors[0]?.id ?? '';

  // Cleanup BLE connections on unmount
  useEffect(() => {
    return () => {
      for (const s of sensorsRef.current) {
        try {
          s.disconnect();
        } catch {
          // ignore
        }
      }
    };
  }, []);

  // Periodic UI refresh for stale indicators & live sparkline
  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);

  // 1Hz recording sampler
  useEffect(() => {
    if (!isRecording) return;

    const timer = window.setInterval(() => {
      const nowMs = Date.now();
      const tsSec = Math.floor(nowMs / 1000);
      const buf = bufferRef.current;

      // Avoid duplicate second ticks
      if (buf.timestamps.length > 0 && buf.timestamps[buf.timestamps.length - 1] >= tsSec) {
        return;
      }

      buf.timestamps.push(tsSec);
      const currentSensors = sensorsRef.current;
      const curHr = currentSensors.find((s) => s.kind === 'hr');
      const hrFresh = curHr && curHr.connected && nowMs - curHr.reading.lastPacketMs <= STALE_MS;
      buf.heartRate.push(hrFresh ? curHr.reading.heartRate : null);

      for (const s of currentSensors) {
        if (s.kind !== 'power') continue;
        if (!buf.power[s.id]) {
          // Backfill nulls if sensor connected mid-recording
          const padLen = buf.timestamps.length - 1;
          buf.power[s.id] = new Array(padLen).fill(null);
          buf.cadence[s.id] = new Array(padLen).fill(null);
          buf.leftBalance[s.id] = new Array(padLen).fill(null);
        }
        const fresh = s.connected && nowMs - s.reading.lastPacketMs <= STALE_MS;
        buf.power[s.id].push(fresh ? s.reading.power : null);
        buf.cadence[s.id].push(fresh ? s.reading.cadence : null);
        buf.leftBalance[s.id].push(fresh ? s.reading.leftBalance : null);
      }

      setElapsedSec(buf.timestamps.length);
    }, 250);

    return () => window.clearInterval(timer);
  }, [isRecording]);

  // Automated ERG step test driver
  useEffect(() => {
    if (activePresetIdx === null || !ergSensor?.setErgWatts) return;
    const preset = STEP_PRESETS[activePresetIdx];
    if (!preset) return;

    const timer = window.setInterval(() => {
      setPresetStepRemaining((rem) => {
        if (rem > 1) return rem - 1;
        const nextIdx = presetStepIdx + 1;
        if (nextIdx >= preset.steps.length) {
          setActivePresetIdx(null);
          setErgStatus('Step test finished!');
          return 0;
        }
        setPresetStepIdx(nextIdx);
        const nextW = preset.steps[nextIdx].watts;
        setErgWatts(nextW);
        ergSensor.setErgWatts?.(nextW).catch(() => {});
        setErgStatus(`Step ${nextIdx + 1}/${preset.steps.length}: ${nextW} W`);
        return preset.steps[nextIdx].sec;
      });
    }, 1000);

    return () => window.clearInterval(timer);
  }, [activePresetIdx, presetStepIdx, ergSensor]);

  // Draw live 90-second rolling power chart
  useEffect(() => {
    const canvas = liveCanvasRef.current;
    if (!canvas) return;
    const buf = bufferRef.current;
    const n = buf.timestamps.length;
    if (n < 2) return;

    const dpr = window.devicePixelRatio || 1;
    const cssW = canvas.clientWidth || 640;
    const cssH = 160;
    canvas.width = Math.floor(cssW * dpr);
    canvas.height = Math.floor(cssH * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssW, cssH);

    const windowSec = 90;
    const startIdx = Math.max(0, n - windowSec);
    const count = n - startIdx;

    let maxW = 150;
    for (const s of powerSensors) {
      const arr = buf.power[s.id];
      if (!arr) continue;
      for (let i = startIdx; i < n; i++) {
        const v = arr[i];
        if (v !== null && v > maxW) maxW = v;
      }
    }
    const yMax = Math.ceil((maxW + 20) / 50) * 50;

    const pad = { top: 10, right: 12, bottom: 20, left: 42 };
    const pw = cssW - pad.left - pad.right;
    const ph = cssH - pad.top - pad.bottom;

    ctx.strokeStyle = '#e2e8f0';
    ctx.fillStyle = '#64748b';
    ctx.font = '10px ui-monospace, monospace';
    for (let k = 0; k <= 3; k++) {
      const yv = (yMax * k) / 3;
      const py = pad.top + ph - (yv / yMax) * ph;
      ctx.beginPath();
      ctx.moveTo(pad.left, py);
      ctx.lineTo(cssW - pad.right, py);
      ctx.stroke();
      ctx.textAlign = 'right';
      ctx.fillText(`${Math.round(yv)}W`, pad.left - 5, py + 3);
    }

    for (const s of powerSensors) {
      const arr = buf.power[s.id];
      if (!arr) continue;
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.id === activeRefId ? 2 : 1.5;
      ctx.beginPath();
      let started = false;
      for (let i = startIdx; i < n; i++) {
        const v = arr[i];
        if (v === null) {
          started = false;
          continue;
        }
        const px = pad.left + ((i - startIdx) / Math.max(1, count - 1)) * pw;
        const py = pad.top + ph - (v / yMax) * ph;
        if (!started) {
          ctx.moveTo(px, py);
          started = true;
        } else {
          ctx.lineTo(px, py);
        }
      }
      ctx.stroke();
    }
  }, [elapsedSec, powerSensors, activeRefId]);

  const handleReadingUpdate = (sensorId: string, reading: LiveSensorReading) => {
    setSensors((prev) =>
      prev.map((s) => (s.id === sensorId ? { ...s, reading, connected: true } : s))
    );
  };

  const handleDisconnected = (sensorId: string) => {
    setSensors((prev) =>
      prev.map((s) => (s.id === sensorId ? { ...s, connected: false } : s))
    );
  };

  const handleAddPower = async () => {
    setBleError(null);
    setConnecting(true);
    try {
      const color = TRACK_COLORS[powerSensors.length % TRACK_COLORS.length];
      const sensor = await connectPowerSensor(color, handleReadingUpdate, handleDisconnected);
      setSensors((prev) => {
        if (prev.some((s) => s.deviceId === sensor.deviceId && s.connected)) {
          sensor.disconnect();
          return prev;
        }
        return [...prev, sensor];
      });
      if (!activeRefId) setRefSensorId(sensor.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('cancelled')) {
        setBleError(msg);
      }
    } finally {
      setConnecting(false);
    }
  };

  const handleAddHr = async () => {
    setBleError(null);
    setConnecting(true);
    try {
      const sensor = await connectHeartRateSensor(handleReadingUpdate, handleDisconnected);
      setSensors((prev) => [...prev.filter((s) => s.kind !== 'hr'), sensor]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('cancelled')) {
        setBleError(msg);
      }
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnectSensor = (id: string) => {
    const s = sensors.find((x) => x.id === id);
    s?.disconnect();
    setSensors((prev) => prev.filter((x) => x.id !== id));
  };

  const handleApplyErg = async (watts: number) => {
    if (!ergSensor?.setErgWatts) return;
    const clamped = Math.max(50, Math.min(1200, Math.round(watts)));
    setErgWatts(clamped);
    try {
      await ergSensor.setErgWatts(clamped);
      setErgStatus(`ERG target set to ${clamped} W on ${ergSensor.name}`);
    } catch (err) {
      setBleError(`ERG command failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleStartPreset = async (idx: number) => {
    const preset = STEP_PRESETS[idx];
    if (!preset || !ergSensor?.setErgWatts) return;
    if (!isRecording) {
      handleStartRecording();
    }
    setActivePresetIdx(idx);
    setPresetStepIdx(0);
    setPresetStepRemaining(preset.steps[0].sec);
    await handleApplyErg(preset.steps[0].watts);
    setErgStatus(`Step 1/${preset.steps.length}: ${preset.steps[0].watts} W`);
  };

  const handleStartRecording = () => {
    bufferRef.current = {
      timestamps: [],
      power: {},
      cadence: {},
      leftBalance: {},
      heartRate: [],
    };
    for (const s of powerSensors) {
      bufferRef.current.power[s.id] = [];
      bufferRef.current.cadence[s.id] = [];
      bufferRef.current.leftBalance[s.id] = [];
    }
    setElapsedSec(0);
    setIsRecording(true);
  };

  const handleStopAndAnalyze = () => {
    setIsRecording(false);
    setActivePresetIdx(null);
    const buf = bufferRef.current;
    const n = buf.timestamps.length;
    if (n < 5) {
      setBleError('Record at least 5 seconds of data before analyzing.');
      return;
    }

    const startTime = buf.timestamps[0];
    const endTime = buf.timestamps[n - 1];
    const timestamps = new Float64Array(buf.timestamps);
    const hasHr = buf.heartRate.some((v) => v !== null);

    const activities: ActivityFile[] = powerSensors
      .filter((s) => buf.power[s.id] && buf.power[s.id].some((v) => v !== null))
      .map((s) => {
        const pArr = buf.power[s.id];
        const cArr = buf.cadence[s.id] ?? new Array(n).fill(null);
        const bArr = buf.leftBalance[s.id] ?? new Array(n).fill(null);
        const missingSeconds = pArr.filter((v) => v === null).length;

        return {
          id: `live-${s.id}-${startTime}`,
          name: s.name,
          fileName: `${s.name}.live`,
          format: 'demo',
          color: s.color,
          offsetSec: 0,
          visible: true,
          startTime,
          endTime,
          durationSec: n - 1,
          grid: {
            timestamps,
            power: [...pArr],
            heartRate: [...buf.heartRate],
            cadence: [...cArr],
            speed: new Array(n).fill(null),
            altitude: new Array(n).fill(null),
            leftBalance: [...bArr],
            temperature: new Array(n).fill(null),
          },
          rawRecordCount: n - missingSeconds,
          missingSeconds,
          hasPower: true,
          hasHr,
          hasCadence: cArr.some((v) => v !== null),
          hasSpeed: false,
          hasAltitude: false,
          hasBalance: bArr.some((v) => v !== null),
          creator: `Live BLE (${s.supportsErg ? 'FTMS Trainer' : 'Power Meter'})`,
          devices: [],
          laps: [],
        };
      });

    if (activities.length === 0) {
      setBleError('No valid power samples were recorded.');
      return;
    }

    // Put reference sensor first so it becomes baseline in Analyzer
    activities.sort((a, b) => {
      if (a.id.includes(activeRefId)) return -1;
      if (b.id.includes(activeRefId)) return 1;
      return 0;
    });

    onFinishRecording(activities);
  };

  // Compute live running average bias for each non-ref sensor
  const computeLiveAvgBias = (sensorId: string): { biasW: number; biasPct: number } | null => {
    const buf = bufferRef.current;
    const refArr = buf.power[activeRefId];
    const tgtArr = buf.power[sensorId];
    if (!refArr || !tgtArr) return null;
    let sumRef = 0;
    let sumTgt = 0;
    let cnt = 0;
    for (let i = 0; i < Math.min(refArr.length, tgtArr.length); i++) {
      const r = refArr[i];
      const t = tgtArr[i];
      if (r !== null && t !== null && r >= 20) {
        sumRef += r;
        sumTgt += t;
        cnt++;
      }
    }
    if (cnt < 3 || sumRef === 0) return null;
    return {
      biasW: (sumTgt - sumRef) / cnt,
      biasPct: ((sumTgt - sumRef) / sumRef) * 100,
    };
  };

  const refSensor = powerSensors.find((s) => s.id === activeRefId);
  const refFreshPower =
    refSensor && refSensor.connected && nowTick - refSensor.reading.lastPacketMs <= STALE_MS
      ? refSensor.reading.power
      : null;

  return (
    <div className="workspace">
      {!supported && (
        <div className="banner banner-error" style={{ margin: 0 }}>
          Web Bluetooth is not available in this browser. Open this site in{' '}
          <strong>Chrome</strong> or <strong>Edge</strong> (desktop or Android) over HTTPS to connect BLE power meters.
        </div>
      )}

      {bleError && (
        <div className="banner banner-error" style={{ margin: 0 }}>
          <div>
            <strong>{bleError}</strong>
            {bleError.toLowerCase().includes('globally disabled') && (
              <ol className="ble-help-list">
                <li>
                  <strong>Brave</strong> blocks Web Bluetooth on Windows by default. Search for{' '}
                  <span className="code-chip">Web Bluetooth API</span> in{' '}
                  <span className="code-chip">brave://flags</span> (not the Linux-only flag) — or
                  open this site in <strong>Edge</strong> or <strong>Chrome</strong>.
                </li>
                <li>
                  Or open this page in <strong>Google Chrome</strong> or <strong>Microsoft Edge</strong>{' '}
                  (Web Bluetooth works out of the box there).
                </li>
              </ol>
            )}
          </div>
          <button className="banner-close" onClick={() => setBleError(null)}>
            ×
          </button>
        </div>
      )}

      <section className="card">
        <div className="section-header">
          <h3>Live Dual-Power BLE Test</h3>
          <div className="inline-controls">
            <button
              className="btn btn-primary"
              disabled={!supported || connecting}
              onClick={handleAddPower}
            >
              + Connect Power Meter (BLE)
            </button>
            <button
              className="btn"
              disabled={!supported || connecting}
              onClick={handleAddHr}
            >
              + Connect HR Strap
            </button>
          </div>
        </div>

        <p className="muted" style={{ margin: '0 0 10px' }}>
          Pair two BLE power sources directly (e.g. <strong>Magene PES</strong> + <strong>Wahoo KICKR</strong>).
          Disconnect them from MyWhoosh/phone apps first if they only support 1 Bluetooth channel.
        </p>

        {powerSensors.length === 0 ? (
          <div className="live-empty">
            No power sensors connected yet. Click <strong>+ Connect Power Meter (BLE)</strong> to pair your first power meter, then click it again to pair the second one.
          </div>
        ) : (
          <div className="sensor-grid">
            {powerSensors.map((s) => {
              const isFresh = s.connected && nowTick - s.reading.lastPacketMs <= STALE_MS;
              const liveW = isFresh ? s.reading.power : null;
              const isRef = s.id === activeRefId;
              const liveDiffW =
                !isRef && liveW !== null && refFreshPower !== null ? liveW - refFreshPower : null;
              const liveDiffPct =
                liveDiffW !== null && refFreshPower !== null && refFreshPower >= 30
                  ? (liveDiffW / refFreshPower) * 100
                  : null;
              const runningBias = !isRef && isRecording ? computeLiveAvgBias(s.id) : null;

              return (
                <div key={s.id} className="sensor-card" style={{ borderTopColor: s.color }}>
                  <div className="sensor-card-top">
                    <div className="track-name-cell">
                      <span className="dot" style={{ background: s.color }} />
                      <input
                        type="text"
                        className="inline-input"
                        style={{ minWidth: 130 }}
                        value={s.name}
                        onChange={(e) =>
                          setSensors((prev) =>
                            prev.map((x) => (x.id === s.id ? { ...x, name: e.target.value } : x))
                          )
                        }
                      />
                    </div>
                    <div className="inline-controls">
                      <label className="check-pill">
                        <input
                          type="radio"
                          name="liveRef"
                          checked={isRef}
                          onChange={() => setRefSensorId(s.id)}
                        />
                        Ref
                      </label>
                      <button
                        className="btn-icon"
                        title="Disconnect"
                        onClick={() => handleDisconnectSensor(s.id)}
                      >
                        ×
                      </button>
                    </div>
                  </div>

                  <div className="sensor-readout mono">
                    <span className="big-watts">{liveW !== null ? liveW : '—'}</span>
                    <span className="watts-unit">W</span>
                    {liveDiffW !== null && (
                      <span
                        className={`diff-tag ${
                          liveDiffPct !== null && Math.abs(liveDiffPct) > 3
                            ? 'diff-high'
                            : liveDiffPct !== null && Math.abs(liveDiffPct) > 1.5
                            ? 'diff-med'
                            : 'diff-ok'
                        }`}
                      >
                        {liveDiffW >= 0 ? '+' : ''}
                        {liveDiffW}W
                        {liveDiffPct !== null
                          ? ` (${liveDiffPct >= 0 ? '+' : ''}${liveDiffPct.toFixed(1)}%)`
                          : ''}
                      </span>
                    )}
                  </div>

                  <div className="sensor-meta mono">
                    <span>Cad: {isFresh && s.reading.cadence !== null ? `${s.reading.cadence} rpm` : '—'}</span>
                    {s.reading.leftBalance !== null && (
                      <span>L/R: {s.reading.leftBalance.toFixed(0)}/{(100 - s.reading.leftBalance).toFixed(0)}%</span>
                    )}
                    {s.batteryPct !== null && <span>Bat: {s.batteryPct}%</span>}
                    {s.supportsErg && <span className="pill-ref">FTMS ERG</span>}
                    <span className={isFresh ? 'status-ok' : 'status-stale'}>
                      <span
                        className={`led ${
                          !s.connected ? 'led-off' : isFresh ? 'led-live' : 'led-stale'
                        }`}
                      />
                      {!s.connected ? 'Disconnected' : isFresh ? 'Live' : 'No signal'}
                    </span>
                  </div>

                  {runningBias && (
                    <div className="sensor-bias mono">
                      Session bias vs Ref:{' '}
                      <strong>
                        {runningBias.biasW >= 0 ? '+' : ''}
                        {runningBias.biasW.toFixed(1)} W ({runningBias.biasPct >= 0 ? '+' : ''}
                        {runningBias.biasPct.toFixed(2)}%)
                      </strong>
                    </div>
                  )}
                </div>
              );
            })}

            {hrSensor && (
              <div className="sensor-card" style={{ borderTopColor: '#e11d48' }}>
                <div className="sensor-card-top">
                  <strong>{hrSensor.name} (HR)</strong>
                  <button
                    className="btn-icon"
                    title="Disconnect"
                    onClick={() => handleDisconnectSensor(hrSensor.id)}
                  >
                    ×
                  </button>
                </div>
                <div className="sensor-readout mono">
                  <span className="big-watts">
                    {hrSensor.connected && nowTick - hrSensor.reading.lastPacketMs <= STALE_MS
                      ? hrSensor.reading.heartRate ?? '—'
                      : '—'}
                  </span>
                  <span className="watts-unit">bpm</span>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* FTMS ERG Control (auto-shown when a smart trainer like Wahoo KICKR is connected) */}
      {ergSensor && (
        <section className="card">
          <div className="section-header">
            <h3>Smart Trainer ERG Control ({ergSensor.name})</h3>
            {ergStatus && <span className="selection-badge mono">{ergStatus}</span>}
          </div>
          <div className="toolbar">
            <div className="toolbar-group">
              <span className="toolbar-label">Target W</span>
              {[120, 150, 200, 250, 300, 350].map((w) => (
                <button
                  key={w}
                  className={`btn btn-sm ${ergWatts === w ? 'btn-primary' : ''}`}
                  onClick={() => {
                    setActivePresetIdx(null);
                    handleApplyErg(w);
                  }}
                >
                  {w}W
                </button>
              ))}
              <button
                className="btn-xs"
                onClick={() => {
                  setActivePresetIdx(null);
                  handleApplyErg(ergWatts - 10);
                }}
              >
                −10W
              </button>
              <input
                type="number"
                className="offset-input mono"
                value={ergWatts}
                onChange={(e) => setErgWatts(Number(e.target.value) || 0)}
              />
              <button
                className="btn-xs"
                onClick={() => {
                  setActivePresetIdx(null);
                  handleApplyErg(ergWatts + 10);
                }}
              >
                +10W
              </button>
              <button
                className="btn btn-sm"
                onClick={() => {
                  setActivePresetIdx(null);
                  handleApplyErg(ergWatts);
                }}
              >
                Set
              </button>
            </div>

            <div className="toolbar-group">
              <span className="toolbar-label">Auto Step Test</span>
              {STEP_PRESETS.map((p, idx) => (
                <button
                  key={p.name}
                  className={`btn btn-sm ${activePresetIdx === idx ? 'btn-primary' : ''}`}
                  onClick={() => handleStartPreset(idx)}
                >
                  {p.name}
                </button>
              ))}
              {activePresetIdx !== null && (
                <span className="selection-badge mono">
                  Step {presetStepIdx + 1} · {formatDuration(presetStepRemaining)} left
                </span>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Recording Controls & Live Rolling Sparkline */}
      {powerSensors.length > 0 && (
        <section className="card">
          <div className="section-header">
            <h3>
              Recording{' '}
              <span className="mono" style={{ marginLeft: 8 }}>
                {formatDuration(elapsedSec)}
              </span>
            </h3>
            <div className="inline-controls">
              {!isRecording ? (
                <button className="btn btn-primary" onClick={handleStartRecording}>
                  Start 1Hz Recording
                </button>
              ) : (
                <button className="btn btn-danger-ghost" onClick={() => setIsRecording(false)}>
                  Pause
                </button>
              )}
              {elapsedSec >= 5 && (
                <button className="btn btn-primary" onClick={handleStopAndAnalyze}>
                  Stop &amp; Open Full Analysis ({elapsedSec}s)
                </button>
              )}
            </div>
          </div>
          <canvas ref={liveCanvasRef} className="live-canvas" />
        </section>
      )}
    </div>
  );
}
