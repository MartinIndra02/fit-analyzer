import { useEffect, useRef, useState } from 'react';
import type { ActivityFile, AlignedSeries, TrackSummaryStats } from '../types';

interface ScatterSectionProps {
  aligned: AlignedSeries;
  activities: ActivityFile[];
  refId: string;
  statsById: Record<string, TrackSummaryStats>;
  startIdx: number;
  endIdx: number;
}

export function ScatterSection({
  aligned,
  activities,
  refId,
  statsById,
  startIdx,
  endIdx,
}: ScatterSectionProps) {
  const nonRef = activities.filter((a) => a.visible && a.id !== refId && a.hasPower);
  const [selectedId, setSelectedId] = useState<string>('');
  const [plotMode, setPlotMode] = useState<'bland-altman' | 'identity'>('bland-altman');
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const activeTarget = nonRef.find((a) => a.id === selectedId) ?? nonRef[0];
  const refTrack = activities.find((a) => a.id === refId);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !activeTarget || !refTrack) return;

    const refP = aligned.tracks[refId]?.power;
    const tgtP = aligned.tracks[activeTarget.id]?.power;
    if (!refP || !tgtP) return;

    const dpr = window.devicePixelRatio || 1;
    const cssW = canvas.clientWidth || 600;
    const cssH = 260;
    canvas.width = Math.floor(cssW * dpr);
    canvas.height = Math.floor(cssH * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssW, cssH);

    const s = Math.max(0, startIdx);
    const e = Math.min(refP.length - 1, endIdx);

    const xs: number[] = [];
    const ys: number[] = [];
    let maxRef = 100;
    let maxTgt = 100;
    let minDiff = -15;
    let maxDiff = 15;

    for (let i = s; i <= e; i++) {
      const r = refP[i];
      const t = tgtP[i];
      if (r === null || t === null) continue;
      if (r === 0 && t === 0) continue;
      xs.push(r);
      const yVal = plotMode === 'bland-altman' ? t - r : t;
      ys.push(yVal);
      if (r > maxRef) maxRef = r;
      if (t > maxTgt) maxTgt = t;
      if (plotMode === 'bland-altman') {
        if (yVal < minDiff) minDiff = yVal;
        if (yVal > maxDiff) maxDiff = yVal;
      }
    }

    const pad = { top: 16, right: 20, bottom: 34, left: 52 };
    const pw = cssW - pad.left - pad.right;
    const ph = cssH - pad.top - pad.bottom;

    const xMax = Math.ceil(Math.max(maxRef, plotMode === 'identity' ? maxTgt : maxRef) / 50) * 50;
    const yMin = plotMode === 'bland-altman' ? Math.floor(Math.max(minDiff, -150) / 10) * 10 - 5 : 0;
    const yMax =
      plotMode === 'bland-altman' ? Math.ceil(Math.min(maxDiff, 150) / 10) * 10 + 5 : xMax;

    const toX = (v: number) => pad.left + (v / Math.max(1, xMax)) * pw;
    const toY = (v: number) => pad.top + ph - ((v - yMin) / Math.max(1, yMax - yMin)) * ph;

    // Grid & axes
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#64748b';
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';

    for (let i = 0; i <= 4; i++) {
      const yVal = yMin + ((yMax - yMin) * i) / 4;
      const py = toY(yVal);
      ctx.beginPath();
      ctx.moveTo(pad.left, py);
      ctx.lineTo(cssW - pad.right, py);
      ctx.stroke();
      ctx.textAlign = 'right';
      ctx.fillText(`${Math.round(yVal)}W`, pad.left - 6, py + 4);
    }

    for (let i = 0; i <= 5; i++) {
      const xVal = (xMax * i) / 5;
      const px = toX(xVal);
      ctx.beginPath();
      ctx.moveTo(px, pad.top);
      ctx.lineTo(px, cssH - pad.bottom);
      ctx.stroke();
      ctx.textAlign = 'center';
      ctx.fillText(`${Math.round(xVal)}W`, px, cssH - pad.bottom + 14);
    }

    // Axis labels
    ctx.textAlign = 'center';
    ctx.fillStyle = '#475569';
    ctx.fillText(`Reference: ${refTrack.name} (W)`, pad.left + pw / 2, cssH - 4);

    // Points
    ctx.fillStyle = `${activeTarget.color}44`;
    for (let i = 0; i < xs.length; i++) {
      const px = toX(xs[i]);
      const py = toY(ys[i]);
      if (py < pad.top || py > cssH - pad.bottom) continue;
      ctx.fillRect(px - 1.5, py - 1.5, 3, 3);
    }

    const st = statsById[activeTarget.id];

    if (plotMode === 'bland-altman') {
      // Zero line
      const y0 = toY(0);
      if (y0 >= pad.top && y0 <= cssH - pad.bottom) {
        ctx.strokeStyle = '#334155';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(pad.left, y0);
        ctx.lineTo(cssW - pad.right, y0);
        ctx.stroke();
      }
      // Mean bias + ±1.96 SD
      if (st?.meanBiasW != null) {
        const yMean = toY(st.meanBiasW);
        ctx.strokeStyle = '#dc2626';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(pad.left, yMean);
        ctx.lineTo(cssW - pad.right, yMean);
        ctx.stroke();

        if (st.sdDiffW != null) {
          ctx.strokeStyle = '#dc262688';
          ctx.setLineDash([5, 4]);
          for (const mult of [-1.96, 1.96]) {
            const yLoa = toY(st.meanBiasW + mult * st.sdDiffW);
            if (yLoa >= pad.top && yLoa <= cssH - pad.bottom) {
              ctx.beginPath();
              ctx.moveTo(pad.left, yLoa);
              ctx.lineTo(cssW - pad.right, yLoa);
              ctx.stroke();
            }
          }
          ctx.setLineDash([]);
        }
      }
    } else {
      // Identity y = x
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(toX(0), toY(0));
      ctx.lineTo(toX(xMax), toY(xMax));
      ctx.stroke();
      ctx.setLineDash([]);

      // Regression line y = slope*x + intercept
      if (st?.slope != null && st.intercept != null) {
        ctx.strokeStyle = '#dc2626';
        ctx.lineWidth = 1.75;
        ctx.beginPath();
        ctx.moveTo(toX(0), toY(st.intercept));
        ctx.lineTo(toX(xMax), toY(st.slope * xMax + st.intercept));
        ctx.stroke();
      }
    }
  }, [aligned, activeTarget, refTrack, refId, statsById, startIdx, endIdx, plotMode]);

  if (nonRef.length === 0 || !activeTarget) return null;
  const st = statsById[activeTarget.id];

  return (
    <div className="card">
      <div className="section-header">
        <h3>
          {plotMode === 'bland-altman'
            ? 'Bland-Altman Plot (Difference vs Reference Power)'
            : 'Identity Scatter & Linear Regression'}
        </h3>
        <div className="inline-controls">
          {nonRef.length > 1 && (
            <select
              value={activeTarget.id}
              onChange={(e) => setSelectedId(e.target.value)}
              className="select-sm"
            >
              {nonRef.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          )}
          <div className="segmented">
            <button
              className={plotMode === 'bland-altman' ? 'active' : ''}
              onClick={() => setPlotMode('bland-altman')}
            >
              Bland-Altman
            </button>
            <button
              className={plotMode === 'identity' ? 'active' : ''}
              onClick={() => setPlotMode('identity')}
            >
              Scatter (y = x)
            </button>
          </div>
        </div>
      </div>

      <canvas ref={canvasRef} className="scatter-canvas" />

      {st && (
        <div className="scatter-legend mono">
          {plotMode === 'bland-altman' ? (
            <>
              <span>
                Mean bias:{' '}
                <strong>
                  {st.meanBiasW != null ? `${st.meanBiasW >= 0 ? '+' : ''}${st.meanBiasW.toFixed(2)} W` : '—'}
                </strong>
              </span>
              <span>
                ±1.96 SD (95% LoA):{' '}
                <strong>
                  {st.meanBiasW != null && st.sdDiffW != null
                    ? `[${(st.meanBiasW - 1.96 * st.sdDiffW).toFixed(1)}, ${(
                        st.meanBiasW +
                        1.96 * st.sdDiffW
                      ).toFixed(1)}] W`
                    : '—'}
                </strong>
              </span>
              <span>
                Drift:{' '}
                <strong>
                  {st.driftWPerHour != null
                    ? `${st.driftWPerHour >= 0 ? '+' : ''}${st.driftWPerHour.toFixed(2)} W/h`
                    : '—'}
                </strong>
              </span>
            </>
          ) : (
            <>
              <span>
                Fit:{' '}
                <strong>
                  {st.slope != null && st.intercept != null
                    ? `y = ${st.slope.toFixed(4)}x ${st.intercept >= 0 ? '+' : '−'} ${Math.abs(
                        st.intercept
                      ).toFixed(2)} W`
                    : '—'}
                </strong>
              </span>
              <span>
                R²: <strong>{st.rSquared != null ? st.rSquared.toFixed(4) : '—'}</strong>
              </span>
              <span>
                RMSE: <strong>{st.rmseW != null ? `${st.rmseW.toFixed(2)} W` : '—'}</strong>
              </span>
            </>
          )}
        </div>
      )}
    </div>
  );
}
