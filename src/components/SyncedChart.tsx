import { useEffect, useRef } from 'react';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import { formatDuration } from '../analysis/engine';

export interface ChartSeriesSpec {
  label: string;
  color: string;
  values: (number | null)[];
  width?: number;
  dash?: number[];
}

interface SyncedChartProps {
  title: string;
  unit: string;
  x: number[];
  series: ChartSeriesSpec[];
  syncKey: string;
  height?: number;
  zoomRange: [number, number] | null;
  onZoomChange: (range: [number, number] | null) => void;
  showZeroLine?: boolean;
}

const syncGroups = new Map<string, uPlot.SyncPubSub>();
function getSyncGroup(key: string): uPlot.SyncPubSub {
  let g = syncGroups.get(key);
  if (!g) {
    g = uPlot.sync(key);
    syncGroups.set(key, g);
  }
  return g;
}

export function SyncedChart({
  title,
  unit,
  x,
  series,
  syncKey,
  height = 220,
  zoomRange,
  onZoomChange,
  showZeroLine = false,
}: SyncedChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const plotRef = useRef<uPlot | null>(null);
  const onZoomRef = useRef(onZoomChange);
  onZoomRef.current = onZoomChange;
  const suppressZoomEventRef = useRef(false);

  // Create / recreate chart when data or series definitions change
  useEffect(() => {
    const el = containerRef.current;
    if (!el || x.length === 0 || series.length === 0) return;

    const width = Math.max(300, el.clientWidth);
    const sync = getSyncGroup(syncKey);

    const data: uPlot.AlignedData = [
      x,
      ...series.map((s) => s.values),
    ];

    const uSeries: uPlot.Series[] = [
      {
        label: 'Time',
        value: (_u, v) => (v == null ? '—' : formatDuration(v)),
      },
      ...series.map((s) => ({
        label: s.label,
        stroke: s.color,
        width: s.width ?? 1.5,
        dash: s.dash,
        spanGaps: false,
        points: { show: false },
        value: (_u: uPlot, v: number | null) =>
          v == null ? '—' : `${Number(v.toFixed(1))} ${unit}`,
      })),
    ];

    const opts: uPlot.Options = {
      width,
      height,
      cursor: {
        sync: {
          key: sync.key,
          setSeries: true,
        },
        drag: {
          x: true,
          y: false,
          uni: 50,
        },
      },
      scales: {
        x: {
          time: false,
        },
        y: {
          auto: true,
        },
      },
      axes: [
        {
          values: (_u, splits) => splits.map((v) => formatDuration(v)),
          stroke: '#64748b',
          grid: { stroke: '#e2e8f0', width: 1 },
          ticks: { stroke: '#cbd5e1', width: 1 },
          font: '11px ui-monospace, SFMono-Regular, Menlo, monospace',
        },
        {
          stroke: '#64748b',
          grid: { stroke: '#e2e8f0', width: 1 },
          ticks: { stroke: '#cbd5e1', width: 1 },
          size: 56,
          font: '11px ui-monospace, SFMono-Regular, Menlo, monospace',
          values: (_u, splits) => splits.map((v) => `${Number(v.toFixed(1))}`),
        },
      ],
      series: uSeries,
      legend: {
        show: true,
        live: true,
      },
      hooks: {
        draw: showZeroLine
          ? [
              (u) => {
                const y0 = u.valToPos(0, 'y', true);
                if (y0 >= u.bbox.top && y0 <= u.bbox.top + u.bbox.height) {
                  const ctx = u.ctx;
                  ctx.save();
                  ctx.strokeStyle = '#334155';
                  ctx.lineWidth = 1;
                  ctx.setLineDash([4, 4]);
                  ctx.beginPath();
                  ctx.moveTo(u.bbox.left, y0);
                  ctx.lineTo(u.bbox.left + u.bbox.width, y0);
                  ctx.stroke();
                  ctx.restore();
                }
              },
            ]
          : [],
        setSelect: [
          (u) => {
            if (u.select.width > 4) {
              const minX = Math.max(0, Math.floor(u.posToVal(u.select.left, 'x')));
              const maxX = Math.min(
                x.length - 1,
                Math.ceil(u.posToVal(u.select.left + u.select.width, 'x'))
              );
              u.setSelect({ left: 0, width: 0, top: 0, height: 0 }, false);
              if (maxX - minX >= 5) {
                onZoomRef.current([minX, maxX]);
              }
            }
          },
        ],
      },
    };

    const plot = new uPlot(opts, data, el);
    plotRef.current = plot;

    // Apply current zoom range if active
    if (zoomRange) {
      suppressZoomEventRef.current = true;
      plot.setScale('x', { min: zoomRange[0], max: zoomRange[1] });
      suppressZoomEventRef.current = false;
    }

    const onDblClick = () => {
      onZoomRef.current(null);
    };
    plot.over.addEventListener('dblclick', onDblClick);

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        if (w > 200 && plotRef.current) {
          plotRef.current.setSize({ width: w, height });
        }
      }
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      plot.over.removeEventListener('dblclick', onDblClick);
      plot.destroy();
      plotRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [x, series, height, unit, syncKey, showZeroLine]);

  // Update zoom scale without recreating chart
  useEffect(() => {
    const plot = plotRef.current;
    if (!plot || x.length === 0) return;
    suppressZoomEventRef.current = true;
    if (zoomRange) {
      plot.setScale('x', { min: zoomRange[0], max: zoomRange[1] });
    } else {
      plot.setScale('x', { min: x[0], max: x[x.length - 1] });
    }
    suppressZoomEventRef.current = false;
  }, [zoomRange, x]);

  return (
    <div className="card chart-card">
      <div className="chart-header">
        <span className="chart-title">
          {title} <span className="muted">({unit})</span>
        </span>
        <span className="chart-hint">Drag to zoom · Double-click to reset</span>
      </div>
      <div ref={containerRef} className="chart-container" />
    </div>
  );
}
