import type { ActivityFile, MmpRow } from '../types';

interface MmpSectionProps {
  rows: MmpRow[];
  activities: ActivityFile[];
  refId: string;
}

export function MmpSection({ rows, activities, refId }: MmpSectionProps) {
  const visible = activities.filter((a) => a.visible && a.hasPower);
  if (rows.length === 0 || visible.length === 0) return null;

  // Build log-scale SVG chart
  const W = 720;
  const H = 220;
  const pad = { top: 16, right: 20, bottom: 32, left: 48 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const minSec = rows[0].durationSec;
  const maxSec = rows[rows.length - 1].durationSec;
  const logMin = Math.log10(Math.max(1, minSec));
  const logMax = Math.log10(Math.max(minSec + 1, maxSec));

  let maxW = 100;
  for (const r of rows) {
    for (const a of visible) {
      const v = r.values[a.id];
      if (v !== null && v !== undefined && v > maxW) maxW = v;
    }
  }
  const yMax = Math.ceil(maxW / 50) * 50;

  const xPos = (sec: number) =>
    pad.left + ((Math.log10(sec) - logMin) / Math.max(0.01, logMax - logMin)) * plotW;
  const yPos = (w: number) => pad.top + plotH - (w / yMax) * plotH;

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(yMax * f));

  return (
    <div className="card">
      <div className="section-header">
        <h3>Mean Maximal Power (Power Duration Curve)</h3>
      </div>

      <div className="mmp-chart-wrap">
        <svg viewBox={`0 0 ${W} ${H}`} className="mmp-svg" preserveAspectRatio="xMidYMid meet">
          {yTicks.map((yt) => (
            <g key={yt}>
              <line
                x1={pad.left}
                y1={yPos(yt)}
                x2={W - pad.right}
                y2={yPos(yt)}
                stroke="#e2e8f0"
                strokeWidth={1}
              />
              <text
                x={pad.left - 8}
                y={yPos(yt) + 4}
                textAnchor="end"
                fontSize={10}
                fill="#64748b"
                fontFamily="ui-monospace, monospace"
              >
                {yt}W
              </text>
            </g>
          ))}

          {rows.map((r) => (
            <g key={r.durationSec}>
              <line
                x1={xPos(r.durationSec)}
                y1={pad.top}
                x2={xPos(r.durationSec)}
                y2={H - pad.bottom}
                stroke="#f1f5f9"
                strokeWidth={1}
              />
              <text
                x={xPos(r.durationSec)}
                y={H - pad.bottom + 16}
                textAnchor="middle"
                fontSize={10}
                fill="#64748b"
                fontFamily="ui-monospace, monospace"
              >
                {r.label}
              </text>
            </g>
          ))}

          {visible.map((act) => {
            const pts = rows
              .map((r) => {
                const v = r.values[act.id];
                if (v === null || v === undefined) return null;
                return `${xPos(r.durationSec).toFixed(1)},${yPos(v).toFixed(1)}`;
              })
              .filter(Boolean);
            if (pts.length < 2) return null;
            return (
              <g key={act.id}>
                <polyline
                  fill="none"
                  stroke={act.color}
                  strokeWidth={2}
                  points={pts.join(' ')}
                />
                {rows.map((r) => {
                  const v = r.values[act.id];
                  if (v === null || v === undefined) return null;
                  return (
                    <circle
                      key={r.durationSec}
                      cx={xPos(r.durationSec)}
                      cy={yPos(v)}
                      r={2.8}
                      fill={act.color}
                    >
                      <title>{`${act.name} · ${r.label}: ${v.toFixed(1)} W`}</title>
                    </circle>
                  );
                })}
              </g>
            );
          })}
        </svg>
      </div>

      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>Duration</th>
              {visible.map((a) => (
                <th key={a.id} className="num">
                  <span className="dot" style={{ background: a.color }} />
                  {a.name}
                  {a.id === refId ? ' (Ref)' : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const refVal = row.values[refId];
              return (
                <tr key={row.durationSec}>
                  <td className="mono">{row.label}</td>
                  {visible.map((a) => {
                    const val = row.values[a.id];
                    if (val === null || val === undefined) {
                      return (
                        <td key={a.id} className="num muted">
                          —
                        </td>
                      );
                    }
                    const showDiff =
                      a.id !== refId && refVal !== null && refVal !== undefined && refVal > 0;
                    const diffW = showDiff ? val - refVal : 0;
                    const diffPct = showDiff ? (diffW / refVal) * 100 : 0;
                    return (
                      <td key={a.id} className="num mono">
                        {Math.round(val)} W
                        {showDiff && (
                          <span
                            className={`diff-tag ${
                              Math.abs(diffPct) > 3
                                ? 'diff-high'
                                : Math.abs(diffPct) > 1.5
                                ? 'diff-med'
                                : 'diff-ok'
                            }`}
                          >
                            {diffW >= 0 ? '+' : ''}
                            {diffW.toFixed(1)}W ({diffPct >= 0 ? '+' : ''}
                            {diffPct.toFixed(1)}%)
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
