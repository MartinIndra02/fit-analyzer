import type { ActivityFile, TrackTrainingImpact } from '../types';
import { formatDuration } from '../analysis/engine';

interface ZonesSectionProps {
  impacts: TrackTrainingImpact[];
  activities: ActivityFile[];
  refId: string;
  ftp: number;
  onFtpChange: (ftp: number) => void;
}

const ZONE_COLORS = [
  '#94a3b8', // Z1 Recovery
  '#3b82f6', // Z2 Endurance
  '#22c55e', // Z3 Tempo
  '#eab308', // Z4 Threshold
  '#f97316', // Z5 VO2max
  '#ef4444', // Z6 Anaerobic
  '#9333ea', // Z7 Neuromuscular
];

export function ZonesSection({
  impacts,
  activities,
  refId,
  ftp,
  onFtpChange,
}: ZonesSectionProps) {
  if (impacts.length === 0) return null;
  const refImpact = impacts.find((i) => i.activityId === refId) ?? impacts[0];

  return (
    <section className="card">
      <div className="section-header">
        <h3>
          Power Zones &amp; Training Impact{' '}
          <span className="muted">(Coggan Z1–Z7 · IF · TSS)</span>
        </h3>
        <div className="inline-controls">
          <label className="min-w-label">
            FTP
            <input
              type="number"
              className="offset-input mono"
              style={{ width: 64 }}
              min={50}
              max={600}
              step={5}
              value={ftp}
              onChange={(e) => onFtpChange(Math.max(50, Math.min(600, Number(e.target.value) || 250)))}
            />
            W
          </label>
        </div>
      </div>

      {/* Stacked Zone Distribution Bars per Track */}
      <div className="zones-bars">
        {impacts.map((imp) => {
          const act = activities.find((a) => a.id === imp.activityId);
          if (!act) return null;
          const isRef = act.id === refId;
          const tssDiff =
            !isRef && imp.tss !== null && refImpact?.tss !== null
              ? imp.tss - refImpact.tss
              : null;

          return (
            <div key={imp.activityId} className="zone-track-row">
              <div className="zone-track-meta">
                <span>
                  <span className="dot" style={{ background: act.color }} />
                  <strong>{act.name}</strong>
                  {isRef && (
                    <span className="pill-ref" style={{ marginLeft: 6 }}>
                      Ref
                    </span>
                  )}
                </span>
                <span className="mono muted">
                  {imp.focus} · IF {imp.intensityFactor !== null ? imp.intensityFactor.toFixed(2) : '—'} ·{' '}
                  <strong>{imp.tss !== null ? `${imp.tss.toFixed(1)} TSS` : '—'}</strong>
                  {tssDiff !== null && (
                    <span
                      className={`diff-tag ${
                        Math.abs(tssDiff) > 5 ? 'diff-high' : Math.abs(tssDiff) > 2 ? 'diff-med' : 'diff-ok'
                      }`}
                    >
                      {tssDiff >= 0 ? '+' : ''}
                      {tssDiff.toFixed(1)} TSS
                    </span>
                  )}
                </span>
              </div>

              <div className="zone-bar" title="Coggan Z1–Z7 time distribution">
                {imp.zones.map((z, idx) =>
                  z.pct > 0 ? (
                    <div
                      key={z.zone}
                      className="zone-bar-seg"
                      style={{ width: `${z.pct}%`, background: ZONE_COLORS[idx] }}
                      title={`${z.zone} ${z.name}: ${formatDuration(z.seconds)} (${z.pct.toFixed(1)}%)`}
                    />
                  ) : null
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Detailed Z1–Z7 Comparison Table */}
      <div className="table-wrap" style={{ marginTop: 10 }}>
        <table className="data-table">
          <thead>
            <tr>
              <th>Zone</th>
              <th className="num">Range</th>
              {impacts.map((imp) => {
                const act = activities.find((a) => a.id === imp.activityId);
                if (!act) return null;
                return (
                  <th key={imp.activityId} className="num">
                    <span className="dot" style={{ background: act.color }} />
                    {act.name}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {refImpact.zones.map((rz, idx) => {
              const minW = Math.round((rz.minPct / 100) * ftp);
              const maxW = Number.isFinite(rz.maxPct) ? Math.round((rz.maxPct / 100) * ftp) : null;
              return (
                <tr key={rz.zone}>
                  <td>
                    <span className="dot" style={{ background: ZONE_COLORS[idx] }} />
                    <strong className="mono">{rz.zone}</strong>{' '}
                    <span className="muted">{rz.name}</span>
                  </td>
                  <td className="num mono muted">
                    {maxW !== null ? `${minW}–${maxW} W` : `≥ ${minW} W`}
                  </td>
                  {impacts.map((imp) => {
                    const z = imp.zones[idx];
                    const diffPct =
                      imp.activityId !== refId ? z.pct - rz.pct : null;
                    return (
                      <td key={imp.activityId} className="num mono">
                        {formatDuration(z.seconds)}{' '}
                        <span className="muted">({z.pct.toFixed(1)}%)</span>
                        {diffPct !== null && Math.abs(diffPct) >= 0.5 && (
                          <span className="muted" style={{ marginLeft: 4 }}>
                            {diffPct >= 0 ? '+' : ''}
                            {diffPct.toFixed(1)}%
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
    </section>
  );
}
