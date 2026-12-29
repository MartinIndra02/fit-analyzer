import { useEffect, useRef, useState } from 'react';
import type { ActivityFile } from '../types';
import { TRACK_COLORS } from '../parsers/parseActivity';
import {
  connectHeartRateSensor,
  connectPowerSensor,
  isWebBluetoothSupported,
  type ConnectedBleSensor,
  type ConnectionState,
  type LiveSensorReading,
} from '../ble/bleManager';
import { formatDuration } from '../analysis/engine';

interface LiveTestPanelProps {
  onFinishRecording: (activities: ActivityFile[]) => void;
  onSwitchToFiles: () => void;
}

interface RecordedBuffer {
  timestamps: number[];
  power: Record<string, (number | null)[]>;
  cadence: Record<string, (number | null)[]>;
  leftBalance: Record<string, (number | null)[]>;
  heartRate: (number | null)[];
}

interface SavedCheckpoint {
  savedAt: number;
  sensors: { id: string; name: string; color: string; supportsErg: boolean }[];
  buffer: RecordedBuffer;
}

interface TestStep {
  mode: 'slope' | 'erg';
  value: number;
  sec: number;
  cue: string;
}

interface TestPreset {
  name: string;
  mode: 'slope' | 'erg';
  steps: TestStep[];
}

const CHECKPOINT_KEY = 'fit-analyzer-live-checkpoint-v1';

const TEST_PRESETS: TestPreset[] = [
  {
    name: 'Validation (Slope · 5m)',
    mode: 'slope',
    steps: [
      { mode: 'slope', value: 1, sec: 60, cue: 'Easy spin' },
      { mode: 'slope', value: 3, sec: 75, cue: 'Tempo — steady gear' },
      { mode: 'slope', value: 6, sec: 75, cue: 'Threshold climb' },
      { mode: 'slope', value: 2, sec: 30, cue: 'Hard surge / sprint' },
      { mode: 'slope', value: 0, sec: 60, cue: 'Easy spin down' },
    ],
  },
  {
    name: '4-Step Climb (Slope · 4m)',
    mode: 'slope',
    steps: [
      { mode: 'slope', value: 1, sec: 60, cue: '1% grade' },
      { mode: 'slope', value: 3, sec: 60, cue: '3% grade' },
      { mode: 'slope', value: 5, sec: 60, cue: '5% grade' },
      { mode: 'slope', value: 7, sec: 60, cue: '7% grade' },
    ],
  },
  {
    name: '4-Step ERG (150→300W · 4m)',
    mode: 'erg',
    steps: [
      { mode: 'erg', value: 150, sec: 60, cue: '150 W steady' },
      { mode: 'erg', value: 200, sec: 60, cue: '200 W steady' },
      { mode: 'erg', value: 250, sec: 60, cue: '250 W steady' },
      { mode: 'erg', value: 300, sec: 60, cue: '300 W steady' },
    ],
  },
];

const STALE_MS = 2500;

function playBeep(freq: number, durationMs = 110, volume = 0.08): void {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.value = volume;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    window.setTimeout(() => {
      osc.stop();
      ctx.close().catch(() => {});
    }, durationMs);
  } catch {
    // AudioContext blocked or unavailable
  }
}

function buildActivitiesFromBuffer(
  sensorMetas: { id: string; name: string; color: string; supportsErg: boolean }[],
  buf: RecordedBuffer
): ActivityFile[] {
  const n = buf.timestamps.length;
  if (n < 5) return [];
  const startTime = buf.timestamps[0];
  const endTime = buf.timestamps[n - 1];
  const timestamps = new Float64Array(buf.timestamps);
  const hasHr = buf.heartRate.some((v) => v !== null);

  return sensorMetas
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
        scalePct: 100,
        powerOffsetW: 0,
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
}

export function LiveTestPanel({ onFinishRecording, onSwitchToFiles }: LiveTestPanelProps) {
  const [stage, setStage] = useState<'pairing' | 'test'>('pairing');
  const [browserNote, setBrowserNote] = useState<{
    kind: 'unsupported' | 'brave' | 'ios' | 'linux';
    title: string;
    detail: string;
  } | null>(null);

  // Explicit pairing slots
  const [primarySensor, setPrimarySensor] = useState<ConnectedBleSensor | null>(null);
  const [secondarySensor, setSecondarySensor] = useState<ConnectedBleSensor | null>(null);
  const [extraSensors, setExtraSensors] = useState<ConnectedBleSensor[]>([]);
  const [hrSensor, setHrSensor] = useState<ConnectedBleSensor | null>(null);

  const [connectingSlot, setConnectingSlot] = useState<'primary' | 'secondary' | 'extra' | 'hr' | null>(null);
  const [calibratingId, setCalibratingId] = useState<string | null>(null);
  const [calibMessages, setCalibMessages] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [bleError, setBleError] = useState<string | null>(null);
  const [recoveredCheckpoint, setRecoveredCheckpoint] = useState<SavedCheckpoint | null>(null);

  // Recording state
  const [isRecording, setIsRecording] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [smoothingWarnSensor, setSmoothingWarnSensor] = useState<string | null>(null);

  // Trainer control state
  const [trainerMode, setTrainerMode] = useState<'slope' | 'erg'>('slope');
  const [slopeGrade, setSlopeGrade] = useState<number>(2);
  const [ergWatts, setErgWatts] = useState<number>(150);
  const [trainerStatus, setTrainerStatus] = useState<string | null>(null);
  const [activePresetIdx, setActivePresetIdx] = useState<number | null>(null);
  const [presetStepIdx, setPresetStepIdx] = useState<number>(0);
  const [presetStepRemaining, setPresetStepRemaining] = useState<number>(0);

  const soundRef = useRef(soundEnabled);
  soundRef.current = soundEnabled;

  const slotsRef = useRef<{
    primary: ConnectedBleSensor | null;
    secondary: ConnectedBleSensor | null;
    extras: ConnectedBleSensor[];
    hr: ConnectedBleSensor | null;
  }>({ primary: null, secondary: null, extras: [], hr: null });
  slotsRef.current = {
    primary: primarySensor,
    secondary: secondarySensor,
    extras: extraSensors,
    hr: hrSensor,
  };

  const bufferRef = useRef<RecordedBuffer>({
    timestamps: [],
    power: {},
    cadence: {},
    leftBalance: {},
    heartRate: [],
  });
  const liveCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const supported = isWebBluetoothSupported();
  const pairedPowerSensors = [
    ...[primarySensor, secondarySensor].filter((s): s is ConnectedBleSensor => s !== null),
    ...extraSensors,
  ];
  const ergSensor = pairedPowerSensors.find((s) => s.supportsErg && s.connected) ?? null;

  // Check for recovered checkpoint on mount
  useEffect(() => {
    try {
      const raw = localStorage.getItem(CHECKPOINT_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as SavedCheckpoint;
        if (parsed?.buffer?.timestamps?.length >= 5) {
          setRecoveredCheckpoint(parsed);
        } else {
          localStorage.removeItem(CHECKPOINT_KEY);
        }
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  // Detect browser / platform Web Bluetooth quirks proactively
  useEffect(() => {
    let cancelled = false;
    const ua = navigator.userAgent || '';
    const isIos =
      /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isFirefox = /Firefox\//.test(ua);
    const isSafari = /Safari\//.test(ua) && !/Chrome\/|Chromium\/|Edg\//.test(ua);
    const isLinux = /Linux/.test(ua) && !/Android/.test(ua);

    if (isIos) {
      setBrowserNote({
        kind: 'ios',
        title: 'Web Bluetooth is not supported on iOS Safari/Chrome',
        detail:
          'Apple restricts Web Bluetooth in iOS browsers. Use Chrome or Edge on desktop/Android (or Bluefy on iOS) for live pairing — or analyze .fit/.tcx/.gpx files in the Files tab.',
      });
      return;
    }

    if (!supported) {
      const name = isFirefox ? 'Firefox' : isSafari ? 'Safari' : 'This browser';
      setBrowserNote({
        kind: 'unsupported',
        title: `${name} does not support Web Bluetooth`,
        detail:
          'Open this page in Google Chrome or Microsoft Edge for live BLE sensor pairing. The Files tab (.fit / .tcx / .gpx analyzer) works in every browser.',
      });
      return;
    }

    const navBrave = (navigator as Navigator & { brave?: { isBrave?: () => Promise<boolean> } }).brave;
    if (navBrave?.isBrave) {
      navBrave
        .isBrave()
        .then((isBrave) => {
          if (!cancelled && isBrave) {
            setBrowserNote({
              kind: 'brave',
              title: 'Brave disables Web Bluetooth by default',
              detail:
                'Pairing will fail with "globally disabled" unless you enable "Web Bluetooth API" in brave://flags — or open this page in Chrome or Edge.',
            });
          }
        })
        .catch(() => {});
    } else if (isLinux) {
      setBrowserNote({
        kind: 'linux',
        title: 'Linux detected',
        detail:
          'If pairing fails on Linux, enable chrome://flags/#enable-web-bluetooth and restart your browser.',
      });
    }

    return () => {
      cancelled = true;
    };
  }, [supported]);

  // Screen Wake Lock while on live test screen so laptop/phone doesn't sleep & throttle 1Hz timer
  useEffect(() => {
    if (stage !== 'test') return;
    const navWake = navigator as Navigator & {
      wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> };
    };
    if (!navWake.wakeLock) return;

    let sentinel: { release(): Promise<void> } | null = null;
    const acquire = async () => {
      try {
        sentinel = await navWake.wakeLock!.request('screen');
      } catch {
        // ignore if denied
      }
    };
    acquire();

    const onVis = () => {
      if (document.visibilityState === 'visible') acquire();
    };
    document.addEventListener('visibilitychange', onVis);

    return () => {
      document.removeEventListener('visibilitychange', onVis);
      sentinel?.release().catch(() => {});
    };
  }, [stage]);

  // Warn before accidentally closing/refreshing tab during an active recording
  useEffect(() => {
    if (!isRecording && elapsedSec < 5) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isRecording, elapsedSec]);

  // Disconnect on unmount
  useEffect(() => {
    return () => {
      for (const s of [
        slotsRef.current.primary,
        slotsRef.current.secondary,
        ...slotsRef.current.extras,
        slotsRef.current.hr,
      ]) {
        try {
          s?.disconnect();
        } catch {
          // ignore
        }
      }
    };
  }, []);

  // Periodic UI refresh for stale signal detection
  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);

  // 1Hz recording loop + 10s localStorage checkpoint + live ERG smoothing detector
  useEffect(() => {
    if (!isRecording) return;

    const timer = window.setInterval(() => {
      const nowMs = Date.now();
      const tsSec = Math.floor(nowMs / 1000);
      const buf = bufferRef.current;

      if (buf.timestamps.length > 0 && buf.timestamps[buf.timestamps.length - 1] >= tsSec) {
        return;
      }

      buf.timestamps.push(tsSec);
      const { primary, secondary, extras, hr } = slotsRef.current;
      const allPwr = [primary, secondary, ...extras].filter(
        (s): s is ConnectedBleSensor => s !== null
      );
      const hrFresh = hr && hr.connected && nowMs - hr.reading.lastPacketMs <= STALE_MS;
      buf.heartRate.push(hrFresh ? hr.reading.heartRate : null);

      for (const s of allPwr) {
        if (!buf.power[s.id]) {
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

      const len = buf.timestamps.length;
      setElapsedSec(len);

      // Auto-checkpoint every 10s
      if (len % 10 === 0 && len >= 10) {
        try {
          const ckpt: SavedCheckpoint = {
            savedAt: nowMs,
            sensors: allPwr.map((s) => ({
              id: s.id,
              name: s.name,
              color: s.color,
              supportsErg: s.supportsErg,
            })),
            buffer: buf,
          };
          localStorage.setItem(CHECKPOINT_KEY, JSON.stringify(ckpt));
        } catch {
          // quota exceeded or disabled
        }
      }

      // Live ERG Power Smoothing check over last 15s
      if (len >= 15 && primary && allPwr.length >= 2) {
        const refSlice = (buf.power[primary.id] ?? []).slice(-15).filter((v): v is number => v !== null && v >= 80);
        if (refSlice.length >= 12) {
          const refMean = refSlice.reduce((a, b) => a + b, 0) / refSlice.length;
          const refSd = Math.sqrt(
            refSlice.reduce((a, b) => a + (b - refMean) ** 2, 0) / refSlice.length
          );
          let detected: string | null = null;
          if (refSd > 4.5) {
            for (const other of allPwr) {
              if (other.id === primary.id) continue;
              const oSlice = (buf.power[other.id] ?? [])
                .slice(-15)
                .filter((v): v is number => v !== null && v >= 80);
              if (oSlice.length >= 12) {
                const oMean = oSlice.reduce((a, b) => a + b, 0) / oSlice.length;
                const oSd = Math.sqrt(
                  oSlice.reduce((a, b) => a + (b - oMean) ** 2, 0) / oSlice.length
                );
                if (oSd < 1.3) {
                  detected = other.name;
                  break;
                }
              }
            }
          }
          setSmoothingWarnSensor(detected);
        }
      }
    }, 250);

    return () => window.clearInterval(timer);
  }, [isRecording]);

  // Automated structured test driver + 3-2-1 audio cues
  useEffect(() => {
    if (activePresetIdx === null || !ergSensor) return;
    const preset = TEST_PRESETS[activePresetIdx];
    if (!preset) return;

    const timer = window.setInterval(() => {
      setPresetStepRemaining((rem) => {
        if (rem > 1) {
          const nextRem = rem - 1;
          if (soundRef.current && nextRem <= 3 && nextRem >= 1) {
            playBeep(660, 80, 0.06);
          }
          return nextRem;
        }
        const nextIdx = presetStepIdx + 1;
        if (nextIdx >= preset.steps.length) {
          setActivePresetIdx(null);
          setTrainerStatus('Test finished');
          if (soundRef.current) {
            playBeep(880, 120, 0.08);
            window.setTimeout(() => playBeep(1100, 180, 0.08), 150);
          }
          return 0;
        }
        setPresetStepIdx(nextIdx);
        const step = preset.steps[nextIdx];
        if (soundRef.current) playBeep(920, 140, 0.08);
        if (step.mode === 'slope') {
          setTrainerMode('slope');
          setSlopeGrade(step.value);
          ergSensor.setSimGrade?.(step.value).catch(() => {});
          setTrainerStatus(`Step ${nextIdx + 1}/${preset.steps.length}: ${step.value}% · ${step.cue}`);
        } else {
          setTrainerMode('erg');
          setErgWatts(step.value);
          ergSensor.setErgWatts?.(step.value).catch(() => {});
          setTrainerStatus(`Step ${nextIdx + 1}/${preset.steps.length}: ${step.value} W · ${step.cue}`);
        }
        return step.sec;
      });
    }, 1000);

    return () => window.clearInterval(timer);
  }, [activePresetIdx, presetStepIdx, ergSensor]);

  // Draw live 90-second rolling power chart
  useEffect(() => {
    if (stage !== 'test') return;
    const canvas = liveCanvasRef.current;
    if (!canvas) return;
    const buf = bufferRef.current;
    const n = buf.timestamps.length;
    if (n < 2) return;

    const dpr = window.devicePixelRatio || 1;
    const cssW = canvas.clientWidth || 640;
    const cssH = 170;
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
    for (const s of pairedPowerSensors) {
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

    ctx.strokeStyle = '#e4e4e7';
    ctx.fillStyle = '#71717a';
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

    for (const s of pairedPowerSensors) {
      const arr = buf.power[s.id];
      if (!arr) continue;
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.id === primarySensor?.id ? 2 : 1.5;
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
  }, [stage, elapsedSec, pairedPowerSensors, primarySensor]);

  const updateSlotReading = (
    slot: 'primary' | 'secondary' | 'extra' | 'hr',
    sensorId: string,
    reading: LiveSensorReading
  ) => {
    const updater = (prev: ConnectedBleSensor | null) =>
      prev && prev.id === sensorId
        ? { ...prev, reading, connected: true, connectionState: 'connected' as ConnectionState }
        : prev;
    if (slot === 'primary') setPrimarySensor(updater);
    else if (slot === 'secondary') setSecondarySensor(updater);
    else if (slot === 'extra') {
      setExtraSensors((prev) =>
        prev.map((s) =>
          s.id === sensorId ? { ...s, reading, connected: true, connectionState: 'connected' } : s
        )
      );
    } else setHrSensor(updater);
  };

  const updateSlotState = (
    slot: 'primary' | 'secondary' | 'extra' | 'hr',
    sensorId: string,
    state: ConnectionState
  ) => {
    if (state !== 'connected' && soundRef.current) {
      playBeep(320, 120, 0.08);
    }
    const connected = state === 'connected';
    const updater = (prev: ConnectedBleSensor | null) =>
      prev && prev.id === sensorId ? { ...prev, connected, connectionState: state } : prev;
    if (slot === 'primary') setPrimarySensor(updater);
    else if (slot === 'secondary') setSecondarySensor(updater);
    else if (slot === 'extra') {
      setExtraSensors((prev) =>
        prev.map((s) => (s.id === sensorId ? { ...s, connected, connectionState: state } : s))
      );
    } else setHrSensor(updater);
  };

  const handlePairSlot = async (slot: 'primary' | 'secondary' | 'extra' | 'hr') => {
    setBleError(null);
    setConnectingSlot(slot);
    try {
      if (slot === 'hr') {
        hrSensor?.disconnect();
        const sensor = await connectHeartRateSensor(
          (id, r) => updateSlotReading('hr', id, r),
          (id, st) => updateSlotState('hr', id, st)
        );
        setHrSensor(sensor);
      } else {
        const color =
          slot === 'primary'
            ? TRACK_COLORS[0]
            : slot === 'secondary'
            ? TRACK_COLORS[1]
            : TRACK_COLORS[(2 + extraSensors.length) % TRACK_COLORS.length];

        if (slot === 'primary') primarySensor?.disconnect();
        if (slot === 'secondary') secondarySensor?.disconnect();

        const sensor = await connectPowerSensor(
          color,
          (id, r) => updateSlotReading(slot, id, r),
          (id, st) => updateSlotState(slot, id, st)
        );

        const existingIds = new Set(
          pairedPowerSensors
            .filter(
              (s) =>
                s.connected &&
                (slot === 'extra' ||
                  (slot === 'primary'
                    ? s.id !== primarySensor?.id
                    : s.id !== secondarySensor?.id))
            )
            .map((s) => s.deviceId)
        );
        if (existingIds.has(sensor.deviceId)) {
          sensor.disconnect();
          setBleError(`"${sensor.name}" is already paired. Choose a different power source.`);
          return;
        }

        if (slot === 'primary') setPrimarySensor(sensor);
        else if (slot === 'secondary') setSecondarySensor(sensor);
        else setExtraSensors((prev) => [...prev, sensor]);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('cancelled')) {
        setBleError(msg);
      }
    } finally {
      setConnectingSlot(null);
    }
  };

  const handleZeroOffset = async (sensor: ConnectedBleSensor) => {
    if (!sensor.calibrateZeroOffset) return;
    setCalibratingId(sensor.id);
    setCalibMessages((prev) => ({
      ...prev,
      [sensor.id]: { ok: true, text: 'Calibrating… keep pedals still' },
    }));
    const res = await sensor.calibrateZeroOffset();
    setCalibMessages((prev) => ({
      ...prev,
      [sensor.id]: { ok: res.ok, text: res.message },
    }));
    setCalibratingId(null);
  };

  const handleUnpairExtra = (id: string) => {
    const target = extraSensors.find((s) => s.id === id);
    target?.disconnect();
    setExtraSensors((prev) => prev.filter((s) => s.id !== id));
  };

  const handleUnpairSlot = (slot: 'primary' | 'secondary' | 'hr') => {
    if (slot === 'primary') {
      primarySensor?.disconnect();
      setPrimarySensor(null);
    } else if (slot === 'secondary') {
      secondarySensor?.disconnect();
      setSecondarySensor(null);
    } else {
      hrSensor?.disconnect();
      setHrSensor(null);
    }
  };

  const handleSwapSlots = () => {
    if (!primarySensor && !secondarySensor) return;
    const p = primarySensor ? { ...primarySensor, color: TRACK_COLORS[1] } : null;
    const s = secondarySensor ? { ...secondarySensor, color: TRACK_COLORS[0] } : null;
    setPrimarySensor(s);
    setSecondarySensor(p);
  };

  const handleApplySlope = async (gradePct: number) => {
    if (!ergSensor?.setSimGrade) return;
    const clamped = Math.max(-5, Math.min(15, Math.round(gradePct * 10) / 10));
    setTrainerMode('slope');
    setSlopeGrade(clamped);
    try {
      await ergSensor.setSimGrade(clamped);
      setTrainerStatus(`Slope ${clamped}%`);
    } catch (err) {
      setBleError(`Slope command failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleApplyErg = async (watts: number) => {
    if (!ergSensor?.setErgWatts) return;
    const clamped = Math.max(50, Math.min(1200, Math.round(watts)));
    setTrainerMode('erg');
    setErgWatts(clamped);
    try {
      await ergSensor.setErgWatts(clamped);
      setTrainerStatus(`ERG ${clamped} W`);
    } catch (err) {
      setBleError(`ERG command failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleResetRecording = () => {
    setIsRecording(false);
    setActivePresetIdx(null);
    setSmoothingWarnSensor(null);
    bufferRef.current = {
      timestamps: [],
      power: {},
      cadence: {},
      leftBalance: {},
      heartRate: [],
    };
    for (const s of pairedPowerSensors) {
      bufferRef.current.power[s.id] = [];
      bufferRef.current.cadence[s.id] = [];
      bufferRef.current.leftBalance[s.id] = [];
    }
    setElapsedSec(0);
    try {
      localStorage.removeItem(CHECKPOINT_KEY);
    } catch {
      // ignore
    }
  };

  const handleStartOrResume = () => {
    if (elapsedSec === 0) {
      bufferRef.current = {
        timestamps: [],
        power: {},
        cadence: {},
        leftBalance: {},
        heartRate: [],
      };
      for (const s of pairedPowerSensors) {
        bufferRef.current.power[s.id] = [];
        bufferRef.current.cadence[s.id] = [];
        bufferRef.current.leftBalance[s.id] = [];
      }
    }
    setIsRecording(true);
  };

  const handleStartPreset = async (idx: number) => {
    const preset = TEST_PRESETS[idx];
    if (!preset || !ergSensor) return;
    if (!isRecording) handleStartOrResume();
    const first = preset.steps[0];
    setActivePresetIdx(idx);
    setPresetStepIdx(0);
    setPresetStepRemaining(first.sec);
    if (first.mode === 'slope') {
      await handleApplySlope(first.value);
      setTrainerStatus(`Step 1/${preset.steps.length}: ${first.value}% · ${first.cue}`);
    } else {
      await handleApplyErg(first.value);
      setTrainerStatus(`Step 1/${preset.steps.length}: ${first.value} W · ${first.cue}`);
    }
  };

  const handleStopAndAnalyze = () => {
    setIsRecording(false);
    setActivePresetIdx(null);
    const buf = bufferRef.current;
    if (buf.timestamps.length < 5) {
      setBleError('Record at least 5 seconds of data before analyzing.');
      return;
    }

    const activities = buildActivitiesFromBuffer(
      pairedPowerSensors.map((s) => ({
        id: s.id,
        name: s.name,
        color: s.color,
        supportsErg: s.supportsErg,
      })),
      buf
    );

    if (activities.length === 0) {
      setBleError('No valid power samples were recorded.');
      return;
    }

    try {
      localStorage.removeItem(CHECKPOINT_KEY);
    } catch {
      // ignore
    }
    onFinishRecording(activities);
  };

  const handleLoadRecovered = () => {
    if (!recoveredCheckpoint) return;
    const acts = buildActivitiesFromBuffer(recoveredCheckpoint.sensors, recoveredCheckpoint.buffer);
    try {
      localStorage.removeItem(CHECKPOINT_KEY);
    } catch {
      // ignore
    }
    setRecoveredCheckpoint(null);
    if (acts.length > 0) {
      onFinishRecording(acts);
    }
  };

  const computeLiveAvgBias = (sensorId: string): { biasW: number; biasPct: number } | null => {
    if (!primarySensor) return null;
    const buf = bufferRef.current;
    const refArr = buf.power[primarySensor.id];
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

  const isFreshSensor = (s: ConnectedBleSensor | null) =>
    Boolean(s && s.connected && nowTick - s.reading.lastPacketMs <= STALE_MS);

  const errorBanner = bleError && (
    <div className="banner banner-error" style={{ margin: 0 }}>
      <div>
        <strong>{bleError}</strong>
        {bleError.toLowerCase().includes('globally disabled') && (
          <ol className="ble-help-list">
            <li>
              <strong>Brave</strong> blocks Web Bluetooth on Windows by default. Search for{' '}
              <span className="code-chip">Web Bluetooth API</span> in{' '}
              <span className="code-chip">brave://flags</span> (not the Linux-only flag) — or open
              this site in <strong>Edge</strong> or <strong>Chrome</strong>.
            </li>
          </ol>
        )}
      </div>
      <button className="banner-close" onClick={() => setBleError(null)}>
        ×
      </button>
    </div>
  );

  /* ── STAGE 1: DEDICATED PAIRING SCREEN ── */
  if (stage === 'pairing') {
    const renderPowerSlot = (
      slot: 'primary' | 'secondary',
      title: string,
      subtitle: string,
      sensor: ConnectedBleSensor | null
    ) => {
      const fresh = isFreshSensor(sensor);
      const isConnecting = connectingSlot === slot;
      const calMsg = sensor ? calibMessages[sensor.id] : null;
      return (
        <div className={`pair-slot ${sensor?.connected ? 'pair-slot-connected' : ''}`}>
          <div className="pair-slot-head">
            <div>
              <div className="pair-slot-title">
                <span
                  className="dot"
                  style={{ background: slot === 'primary' ? TRACK_COLORS[0] : TRACK_COLORS[1] }}
                />
                {title}
              </div>
              <div className="pair-slot-sub">{subtitle}</div>
            </div>
            {sensor?.connected && <span className="pair-badge-ok">Paired</span>}
          </div>

          {!sensor ? (
            <div className="pair-slot-body pair-slot-empty">
              <button
                className="btn btn-primary"
                disabled={!supported || connectingSlot !== null}
                onClick={() => handlePairSlot(slot)}
              >
                {isConnecting ? 'Searching…' : `Pair ${title}`}
              </button>
            </div>
          ) : (
            <div className="pair-slot-body">
              <div className="pair-device-row">
                <input
                  type="text"
                  className="inline-input"
                  value={sensor.name}
                  onChange={(e) => {
                    const name = e.target.value;
                    if (slot === 'primary') setPrimarySensor((p) => (p ? { ...p, name } : p));
                    else setSecondarySensor((p) => (p ? { ...p, name } : p));
                  }}
                />
                <div className="inline-controls">
                  {sensor.supportsErg && <span className="pill-ref">FTMS</span>}
                  {sensor.batteryPct !== null && (
                    <span className="muted mono">{sensor.batteryPct}%</span>
                  )}
                </div>
              </div>

              <div className="pair-live-preview mono">
                <span className="pair-watts">
                  {fresh && sensor.reading.power !== null ? `${sensor.reading.power} W` : '— W'}
                </span>
                <span className="muted">
                  {fresh && sensor.reading.cadence !== null
                    ? `${sensor.reading.cadence} rpm`
                    : 'Spin cranks to verify signal'}
                </span>
              </div>

              {calMsg && (
                <div className={calMsg.ok ? 'status-ok' : 'status-stale'} style={{ fontSize: 11 }}>
                  {calMsg.text}
                </div>
              )}

              <div className="pair-slot-footer">
                <span className={fresh ? 'status-ok' : 'status-stale'}>
                  <span
                    className={`led ${
                      sensor.connectionState === 'disconnected'
                        ? 'led-off'
                        : fresh
                        ? 'led-live'
                        : 'led-stale'
                    }`}
                  />
                  {sensor.connectionState === 'reconnecting'
                    ? 'Reconnecting…'
                    : !sensor.connected
                    ? 'Disconnected'
                    : fresh
                    ? 'Signal OK'
                    : 'Waiting for data'}
                </span>
                <div className="inline-controls">
                  {sensor.supportsCalibration && sensor.connected && (
                    <button
                      className="btn btn-sm"
                      disabled={calibratingId !== null}
                      onClick={() => handleZeroOffset(sensor)}
                      title="Run BLE zero-offset calibration (stop pedaling first)"
                    >
                      {calibratingId === sensor.id ? 'Calibrating…' : 'Zero-Offset'}
                    </button>
                  )}
                  <button
                    className="btn btn-sm"
                    disabled={connectingSlot !== null}
                    onClick={() => handlePairSlot(slot)}
                  >
                    Change
                  </button>
                  <button
                    className="btn btn-sm btn-danger-ghost"
                    onClick={() => handleUnpairSlot(slot)}
                  >
                    Unpair
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    };

    const pairedCount = pairedPowerSensors.filter((s) => s.connected).length;

    return (
      <div className="pairing-screen">
        <div className="pairing-container">
          <div className="pairing-header">
            <div>
              <h2>Pair Sensors</h2>
              <p className="muted" style={{ margin: '4px 0 0' }}>
                Connect your power sources over Bluetooth, spin the pedals to verify signal, then
                start the test.
              </p>
            </div>
            {(primarySensor || secondarySensor) && (
              <button className="btn btn-sm" onClick={handleSwapSlots}>
                Swap Primary / Secondary
              </button>
            )}
          </div>

          {recoveredCheckpoint && (
            <div className="banner banner-info" style={{ margin: 0 }}>
              <span>
                Recovered interrupted BLE test ({formatDuration(recoveredCheckpoint.buffer.timestamps.length)}
                , {recoveredCheckpoint.sensors.length} sensor
                {recoveredCheckpoint.sensors.length > 1 ? 's' : ''}).
              </span>
              <div className="inline-controls">
                <button className="btn btn-sm btn-primary" onClick={handleLoadRecovered}>
                  Open in Analyzer
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => {
                    try {
                      localStorage.removeItem(CHECKPOINT_KEY);
                    } catch {
                      // ignore
                    }
                    setRecoveredCheckpoint(null);
                  }}
                >
                  Discard
                </button>
              </div>
            </div>
          )}

          {browserNote && (
            <div
              className={`banner ${
                browserNote.kind === 'unsupported' || browserNote.kind === 'ios'
                  ? 'banner-error'
                  : 'banner-warn'
              }`}
              style={{ margin: 0 }}
            >
              <div>
                <strong>{browserNote.title}</strong>
                <div style={{ marginTop: 3 }}>{browserNote.detail}</div>
              </div>
              {(browserNote.kind === 'unsupported' || browserNote.kind === 'ios') && (
                <button className="btn btn-sm" onClick={onSwitchToFiles}>
                  Go to File Analyzer
                </button>
              )}
            </div>
          )}

          {errorBanner}

          <div className="pair-grid">
            {renderPowerSlot(
              'primary',
              'Primary Power (Ref)',
              'e.g. Magene PES, Assioma, Garmin Rally',
              primarySensor
            )}
            {renderPowerSlot(
              'secondary',
              'Secondary Power',
              'e.g. Wahoo KICKR, Tacx, Elite (FTMS auto-detected)',
              secondarySensor
            )}
          </div>

          {/* Optional Extra Power Sources */}
          <div className={`pair-hr-row ${extraSensors.length > 0 ? 'pair-slot-connected' : ''}`}>
            <div className="inline-controls">
              <strong>Additional Power Sources</strong>
              <span className="muted">(optional · e.g. 3-way pedals + crank + trainer)</span>
            </div>
            <button
              className="btn btn-sm"
              disabled={!supported || connectingSlot !== null}
              onClick={() => handlePairSlot('extra')}
            >
              {connectingSlot === 'extra' ? 'Searching…' : '+ Add power source'}
            </button>
          </div>

          {extraSensors.map((s) => {
            const fresh = isFreshSensor(s);
            return (
              <div
                key={s.id}
                className={`pair-hr-row ${s.connected ? 'pair-slot-connected' : ''}`}
              >
                <div className="inline-controls">
                  <span className="dot" style={{ background: s.color }} />
                  <strong>{s.name}</strong>
                  <span className="mono">
                    {fresh && s.reading.power !== null ? `${s.reading.power} W` : '— W'}
                  </span>
                  {fresh && s.reading.cadence !== null && (
                    <span className="muted mono">{s.reading.cadence} rpm</span>
                  )}
                  {s.supportsErg && <span className="pill-ref">FTMS</span>}
                </div>
                <div className="inline-controls">
                  {s.supportsCalibration && s.connected && (
                    <button
                      className="btn btn-sm"
                      disabled={calibratingId !== null}
                      onClick={() => handleZeroOffset(s)}
                    >
                      {calibratingId === s.id ? 'Calibrating…' : 'Zero-Offset'}
                    </button>
                  )}
                  <button
                    className="btn btn-sm btn-danger-ghost"
                    onClick={() => handleUnpairExtra(s.id)}
                  >
                    Unpair
                  </button>
                </div>
              </div>
            );
          })}

          {/* Optional HR Slot */}
          <div className={`pair-hr-row ${hrSensor?.connected ? 'pair-slot-connected' : ''}`}>
            <div className="inline-controls">
              <strong>Heart Rate Monitor</strong>
              <span className="muted">(optional)</span>
              {hrSensor && (
                <>
                  <span>·</span>
                  <span>{hrSensor.name}</span>
                  <span className="mono">
                    {isFreshSensor(hrSensor) && hrSensor.reading.heartRate !== null
                      ? `${hrSensor.reading.heartRate} bpm`
                      : '— bpm'}
                  </span>
                </>
              )}
            </div>
            <div className="inline-controls">
              {!hrSensor ? (
                <button
                  className="btn btn-sm"
                  disabled={!supported || connectingSlot !== null}
                  onClick={() => handlePairSlot('hr')}
                >
                  {connectingSlot === 'hr' ? 'Searching…' : 'Pair HR'}
                </button>
              ) : (
                <button
                  className="btn btn-sm btn-danger-ghost"
                  onClick={() => handleUnpairSlot('hr')}
                >
                  Unpair
                </button>
              )}
            </div>
          </div>

          <div className="pairing-footer">
            <span className="muted">
              {pairedCount === 0 && 'Pair at least 1 power source (2+ for comparison).'}
              {pairedCount === 1 && '1 power source paired — pair another for comparison, or continue.'}
              {pairedCount >= 2 && `${pairedCount} power sources paired and ready.`}
            </span>
            <button
              className="btn btn-primary"
              disabled={pairedCount === 0}
              onClick={() => setStage('test')}
            >
              Continue to Live Test →
            </button>
          </div>

          <details className="ble-troubleshoot">
            <summary>Browser support &amp; pairing tips</summary>
            <ul>
              <li>
                <strong>Supported browsers:</strong> Chrome and Edge on Windows, macOS, Android, and
                Chromebook. Safari, Firefox, and iOS browsers do not support Web Bluetooth; Brave
                disables it by default.
              </li>
              <li>
                <strong>Sensor not showing up?</strong> Spin the cranks 2–3 times to wake power
                meters, and disconnect them from Zwift, MyWhoosh, or phone apps first (many BLE
                sensors only allow 1–2 simultaneous connections).
              </li>
              <li>
                <strong>No Bluetooth on this device?</strong> Record on your bike computer + trainer
                app and drop both <code>.fit</code> files into the{' '}
                <button type="button" className="link-btn" onClick={onSwitchToFiles}>
                  Files tab
                </button>{' '}
                instead.
              </li>
            </ul>
          </details>
        </div>
      </div>
    );
  }

  /* ── STAGE 2: LIVE TEST SCREEN ── */
  const refFreshPower = isFreshSensor(primarySensor) ? primarySensor!.reading.power : null;

  return (
    <div className="workspace">
      {errorBanner}

      {smoothingWarnSensor && (
        <div className="banner banner-warn" style={{ margin: 0 }}>
          <span>
            <strong>ERG Power Smoothing detected on {smoothingWarnSensor}</strong> — trainer power is
            artificially flattened. Disable ERG Power Smoothing in the trainer app or switch to{' '}
            <strong>Slope (%)</strong> mode for raw 1s comparison.
          </span>
          <button className="banner-close" onClick={() => setSmoothingWarnSensor(null)}>
            ×
          </button>
        </div>
      )}

      <div className="card toolbar">
        <div className="toolbar-group">
          <button
            className="btn btn-sm"
            disabled={isRecording}
            onClick={() => setStage('pairing')}
            title={isRecording ? 'Pause recording to change sensors' : 'Back to sensor pairing'}
          >
            ← Sensors
          </button>
          <span className="selection-badge mono">{formatDuration(elapsedSec)}</span>
          <label className="check-pill" title="Audio beeps for test countdowns & signal drops">
            <input
              type="checkbox"
              checked={soundEnabled}
              onChange={(e) => setSoundEnabled(e.target.checked)}
            />
            Beeps
          </label>
        </div>

        <div className="toolbar-group toolbar-right">
          {!isRecording ? (
            <>
              <button className="btn btn-primary" onClick={handleStartOrResume}>
                {elapsedSec > 0 ? 'Resume' : 'Start Recording'}
              </button>
              {elapsedSec > 0 && (
                <button className="btn btn-sm btn-danger-ghost" onClick={handleResetRecording}>
                  Reset
                </button>
              )}
            </>
          ) : (
            <button className="btn btn-danger-ghost" onClick={() => setIsRecording(false)}>
              Pause
            </button>
          )}
          {elapsedSec >= 5 && (
            <button className="btn btn-primary" onClick={handleStopAndAnalyze}>
              Stop &amp; Analyze ({elapsedSec}s)
            </button>
          )}
        </div>
      </div>

      {/* Live Sensor Readouts */}
      <div className="sensor-grid">
        {pairedPowerSensors.map((s) => {
          const fresh = isFreshSensor(s);
          const liveW = fresh ? s.reading.power : null;
          const isRef = s.id === primarySensor?.id;
          const liveDiffW =
            !isRef && liveW !== null && refFreshPower !== null ? liveW - refFreshPower : null;
          const liveDiffPct =
            liveDiffW !== null && refFreshPower !== null && refFreshPower >= 30
              ? (liveDiffW / refFreshPower) * 100
              : null;
          const runningBias = !isRef && elapsedSec >= 3 ? computeLiveAvgBias(s.id) : null;

          return (
            <div key={s.id} className="sensor-card">
              <div className="sensor-card-top">
                <div className="track-name-cell">
                  <span className="dot" style={{ background: s.color }} />
                  <strong>{s.name}</strong>
                  {isRef && (
                    <span className="pill-ref" style={{ marginLeft: 6 }}>
                      Ref
                    </span>
                  )}
                </div>
                <span className={fresh ? 'status-ok' : 'status-stale'}>
                  <span
                    className={`led ${
                      s.connectionState === 'disconnected'
                        ? 'led-off'
                        : fresh
                        ? 'led-live'
                        : 'led-stale'
                    }`}
                  />
                  {s.connectionState === 'reconnecting'
                    ? 'Reconnecting…'
                    : !s.connected
                    ? 'Disconnected'
                    : fresh
                    ? 'Live'
                    : 'No signal'}
                </span>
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
                <span>Cad: {fresh && s.reading.cadence !== null ? `${s.reading.cadence} rpm` : '—'}</span>
                {s.reading.leftBalance !== null && (
                  <span>
                    L/R: {s.reading.leftBalance.toFixed(0)}/{(100 - s.reading.leftBalance).toFixed(0)}%
                  </span>
                )}
                {s.batteryPct !== null && <span>Bat: {s.batteryPct}%</span>}
              </div>

              {runningBias && (
                <div className="sensor-bias mono">
                  Session bias:{' '}
                  <strong>
                    {runningBias.biasW >= 0 ? '+' : ''}
                    {runningBias.biasW.toFixed(1)}W ({runningBias.biasPct >= 0 ? '+' : ''}
                    {runningBias.biasPct.toFixed(2)}%)
                  </strong>
                </div>
              )}
            </div>
          );
        })}

        {hrSensor && (
          <div className="sensor-card">
            <div className="sensor-card-top">
              <strong>{hrSensor.name}</strong>
              <span className="muted">HR</span>
            </div>
            <div className="sensor-readout mono">
              <span className="big-watts">
                {isFreshSensor(hrSensor) ? hrSensor.reading.heartRate ?? '—' : '—'}
              </span>
              <span className="watts-unit">bpm</span>
            </div>
          </div>
        )}
      </div>

      {/* FTMS Trainer Control */}
      {ergSensor && (
        <section className="card">
          <div className="section-header">
            <div className="inline-controls">
              <h3>Trainer Control · {ergSensor.name}</h3>
              <div className="segmented">
                <button
                  className={trainerMode === 'slope' ? 'active' : ''}
                  onClick={() => {
                    setActivePresetIdx(null);
                    handleApplySlope(slopeGrade);
                  }}
                >
                  Slope (%)
                </button>
                <button
                  className={trainerMode === 'erg' ? 'active' : ''}
                  onClick={() => {
                    setActivePresetIdx(null);
                    handleApplyErg(ergWatts);
                  }}
                >
                  ERG (W)
                </button>
              </div>
            </div>
            {trainerStatus && <span className="selection-badge mono">{trainerStatus}</span>}
          </div>

          <div className="toolbar" style={{ padding: 0, background: 'transparent' }}>
            {trainerMode === 'slope' ? (
              <div className="toolbar-group">
                <span className="toolbar-label">Grade</span>
                {[0, 1, 2, 3, 5, 7].map((g) => (
                  <button
                    key={g}
                    className={`btn btn-sm ${slopeGrade === g ? 'btn-primary' : ''}`}
                    onClick={() => {
                      setActivePresetIdx(null);
                      handleApplySlope(g);
                    }}
                  >
                    {g}%
                  </button>
                ))}
                <button
                  className="btn-xs"
                  onClick={() => {
                    setActivePresetIdx(null);
                    handleApplySlope(slopeGrade - 0.5);
                  }}
                >
                  −0.5
                </button>
                <input
                  type="number"
                  step={0.5}
                  className="offset-input mono"
                  value={slopeGrade}
                  onChange={(e) => setSlopeGrade(Number(e.target.value) || 0)}
                />
                <button
                  className="btn-xs"
                  onClick={() => {
                    setActivePresetIdx(null);
                    handleApplySlope(slopeGrade + 0.5);
                  }}
                >
                  +0.5
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => {
                    setActivePresetIdx(null);
                    handleApplySlope(slopeGrade);
                  }}
                >
                  Set
                </button>
              </div>
            ) : (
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
                  −10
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
                  +10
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
            )}

            <div className="toolbar-group">
              <span className="toolbar-label">Tests</span>
              {TEST_PRESETS.map((p, idx) => (
                <button
                  key={p.name}
                  className={`btn btn-sm ${activePresetIdx === idx ? 'btn-primary' : ''}`}
                  onClick={() => handleStartPreset(idx)}
                >
                  {p.name}
                </button>
              ))}
              {activePresetIdx !== null && (
                <>
                  <span className="selection-badge mono">
                    Step {presetStepIdx + 1}/{TEST_PRESETS[activePresetIdx].steps.length} ·{' '}
                    {formatDuration(presetStepRemaining)}
                  </span>
                  <button
                    className="btn btn-sm btn-danger-ghost"
                    onClick={() => {
                      setActivePresetIdx(null);
                      setTrainerStatus('Test stopped');
                    }}
                  >
                    Stop test
                  </button>
                </>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Live Rolling Chart */}
      <section className="card">
        <div className="section-header">
          <h3>Live Power (last 90s)</h3>
          <span className="muted mono">{elapsedSec}s recorded</span>
        </div>
        <canvas ref={liveCanvasRef} className="live-canvas" />
      </section>
    </div>
  );
}
