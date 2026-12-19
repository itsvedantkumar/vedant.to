'use client';

import { useState } from 'react';
import { changeOf } from '@/lib/posthog/format';
import type { Metric, MetricKey, Overview } from '@/lib/posthog/query';
import { FOCUS_RING } from '@/lib/styles';
import { chartScale, pickedOn, pointAt, valueOf, type Picked } from './trend-math';
import { Empty, MUTED } from './ui';

const NAMES: Record<MetricKey, string> = {
  visitors: 'visitors',
  views: 'page views',
  visits: 'visits',
  seconds: 'time per visit',
};

const WIDTH = 1000;
const HEIGHT = 220;
const ACCENT_TEXT = 'text-blue-600 dark:text-blue-400';

export type PeriodWords = { now: string; before: string };

/** ▲ 26% in green, ▼ 4% in red, or "no change"; with the same said in words. */
function Change({ metric, before }: { metric: Metric; before: string }) {
  const change = changeOf(metric.total, metric.before);
  if (!change) return null;
  if (change.direction === 'same') {
    return <span className={`text-xs ${MUTED}`}>no change</span>;
  }
  const up = change.direction === 'up';
  const less = metric.key === 'seconds' ? 'less' : 'fewer';
  return (
    <span
      className={`text-xs tabular-nums ${up ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}
    >
      <span aria-hidden>{`${up ? '▲' : '▼'} ${change.percent}%`}</span>
      <span className="sr-only">{`${change.percent}% ${up ? 'more' : less} than ${before}`}</span>
    </span>
  );
}

function points(series: number[], max: number): [number, number][] {
  const step = series.length > 1 ? WIDTH / (series.length - 1) : 0;
  return series.map((v, i) => [
    series.length > 1 ? i * step : WIDTH / 2,
    HEIGHT - (v / max) * HEIGHT,
  ]);
}

const line = (pts: [number, number][]) =>
  pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');

/** Up to five labels, evenly spread, first and last included. */
function axisLabels(labels: string[]): string[] {
  if (labels.length <= 5) return labels;
  const picked = [0, 1, 2, 3, 4].map((j) => Math.round((j * (labels.length - 1)) / 4));
  return picked.map((i) => labels[i]);
}

/**
 * Four headline numbers, each a toggle, over a line chart of the pressed one:
 * this period solid, the period before dashed. Hovering or touching the chart
 * shows one point's numbers for both periods.
 */
export function TrendCard({
  overview,
  words,
  note,
}: {
  overview: Overview;
  words: PeriodWords;
  /** Who the numbers count, said after the legend (`script readers only`). */
  note?: string;
}) {
  const [key, setKey] = useState<MetricKey>('visitors');
  // Kept with its labels: a new range keeps this state but not its dates.
  const [picked, setPicked] = useState<Picked | null>(null);
  const hover = pickedOn(picked, overview.labels);
  const metric = overview.metrics.find((m) => m.key === key) ?? overview.metrics[0];
  const n = overview.labels.length;
  const pointLabel = (i: number) =>
    overview.unit === 'week' ? `week of ${overview.labels[i]}` : overview.labels[i];

  function pick(clientX: number, box: DOMRect) {
    const at = pointAt(clientX, box.left, box.width, n);
    if (at !== null) setPicked({ labels: overview.labels, at });
  }

  return (
    <>
      <div
        role="group"
        aria-label="headline numbers"
        className="-mx-4 -mt-4 mb-4 grid grid-cols-2 border-b border-gray-200 sm:grid-cols-4 dark:border-zinc-800"
      >
        {overview.metrics.map((m) => {
          const pressed = m.key === metric?.key;
          return (
            <button
              key={m.key}
              type="button"
              aria-pressed={pressed}
              onClick={() => setKey(m.key)}
              className={`flex flex-col items-start border-t-[3px] px-4 py-3 text-left transition-colors ${pressed ? 'border-blue-600 dark:border-blue-400' : 'border-transparent hover:bg-gray-100 dark:hover:bg-zinc-900'} ${FOCUS_RING}`}
            >
              <span className={`text-sm ${MUTED}`}>{NAMES[m.key]}</span>
              <span
                className={`text-2xl font-medium tabular-nums tracking-tight ${pressed ? ACCENT_TEXT : 'text-gray-900 dark:text-zinc-100'}`}
              >
                {valueOf(m.key, m.total)}
              </span>
              <Change metric={m} before={words.before} />
            </button>
          );
        })}
      </div>
      {!metric || n === 0 ? (
        <Empty />
      ) : (
        <Chart
          metric={metric}
          labels={overview.labels}
          words={words}
          hover={hover}
          pointLabel={pointLabel}
          onPick={pick}
          onLeave={() => setPicked(null)}
          note={note}
        />
      )}
    </>
  );
}

function Chart({
  metric,
  labels,
  words,
  hover,
  pointLabel,
  onPick,
  onLeave,
  note,
}: {
  metric: Metric;
  labels: string[];
  words: PeriodWords;
  hover: number | null;
  pointLabel: (i: number) => string;
  onPick: (clientX: number, box: DOMRect) => void;
  onLeave: () => void;
  note?: string;
}) {
  const n = labels.length;
  const { top, ticks } = chartScale(
    metric.key,
    Math.max(...metric.now, ...metric.prev, 0)
  );
  const now = points(metric.now, top);
  const prev = points(metric.prev, top);
  const peak = metric.now.indexOf(Math.max(...metric.now));
  const name = NAMES[metric.key];
  const hoverX = hover === null ? 0 : n > 1 ? (hover / (n - 1)) * 100 : 50;
  const xLabels = axisLabels(labels);

  return (
    <>
      <div className="flex gap-2">
        <div
          aria-hidden
          className={`-my-[7px] flex h-[234px] min-w-5 flex-col justify-between text-right text-[11px] tabular-nums ${MUTED}`}
        >
          {ticks.map((t, i) => (
            <span key={i}>{t}</span>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <div
            className="relative h-[220px] touch-pan-y"
            onPointerDown={(e) =>
              onPick(e.clientX, e.currentTarget.getBoundingClientRect())
            }
            onPointerMove={(e) =>
              onPick(e.clientX, e.currentTarget.getBoundingClientRect())
            }
            // A lifted finger also "leaves"; keep the tapped point's numbers up to read.
            onPointerLeave={(e) => {
              if (e.pointerType !== 'touch') onLeave();
            }}
          >
            <svg
              role="img"
              aria-label={`${name}, ${words.now} against ${words.before}; the highest point was ${pointLabel(peak)} with ${valueOf(metric.key, metric.now[peak] ?? 0)}`}
              viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
              preserveAspectRatio="none"
              className="block h-full w-full overflow-visible"
            >
              {[0, 55, 110, 165, 220].map((y) => (
                <line
                  key={y}
                  x1={0}
                  x2={WIDTH}
                  y1={y}
                  y2={y}
                  vectorEffect="non-scaling-stroke"
                  className="stroke-gray-100 dark:stroke-zinc-800"
                />
              ))}
              {n > 1 && (
                <>
                  <polygon
                    points={`0,${HEIGHT} ${line(now)} ${WIDTH},${HEIGHT}`}
                    className="fill-blue-600/10 dark:fill-blue-400/10"
                  />
                  <polyline
                    points={line(prev)}
                    fill="none"
                    strokeWidth={1.5}
                    strokeDasharray="4 4"
                    vectorEffect="non-scaling-stroke"
                    className="stroke-gray-400 dark:stroke-zinc-500"
                  />
                  <polyline
                    points={line(now)}
                    fill="none"
                    strokeWidth={2}
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                    className="stroke-blue-600 dark:stroke-blue-400"
                  />
                </>
              )}
            </svg>
            {n === 1 && (
              // One point is a dot for each period; in HTML so the stretched SVG keeps it round.
              <>
                <Dot y={prev[0][1]} className="bg-gray-400 dark:bg-zinc-500" />
                <Dot y={now[0][1]} className="bg-blue-600 dark:bg-blue-400" />
              </>
            )}
            {hover !== null && (
              <>
                <div
                  aria-hidden
                  className="pointer-events-none absolute inset-y-0 w-px bg-gray-400 dark:bg-zinc-500"
                  style={{ left: `${hoverX}%` }}
                />
                <div
                  className="pointer-events-none absolute top-0 z-10 min-w-36 rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs shadow-sm dark:border-zinc-800 dark:bg-zinc-950"
                  style={
                    hoverX > 50
                      ? { right: `calc(${100 - hoverX}% + 8px)` }
                      : { left: `calc(${hoverX}% + 8px)` }
                  }
                >
                  <p className="font-medium text-gray-900 dark:text-zinc-100">
                    {pointLabel(hover)}
                  </p>
                  <p className="flex justify-between gap-3 tabular-nums text-gray-800 dark:text-zinc-300">
                    <span>{words.now}</span>
                    <span>{valueOf(metric.key, metric.now[hover] ?? 0)}</span>
                  </p>
                  <p className={`flex justify-between gap-3 tabular-nums ${MUTED}`}>
                    <span>{words.before}</span>
                    <span>{valueOf(metric.key, metric.prev[hover] ?? 0)}</span>
                  </p>
                </div>
              </>
            )}
          </div>
          <div
            aria-hidden
            className={`mt-1.5 flex text-[11px] tabular-nums ${n === 1 ? 'justify-center' : 'justify-between'} ${MUTED}`}
          >
            {xLabels.map((label, i) => (
              <span key={i}>{label}</span>
            ))}
          </div>
        </div>
      </div>
      <p
        className={`mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs ${MUTED}`}
      >
        <span className="flex items-center gap-1.5">
          <i
            aria-hidden
            className="w-4 border-t-2 border-blue-600 dark:border-blue-400"
          />
          {words.now}
        </span>
        <span className="flex items-center gap-1.5">
          <i
            aria-hidden
            className="w-4 border-t-2 border-dashed border-gray-400 dark:border-zinc-500"
          />
          {words.before}
        </span>
        {note && <span className="ml-auto">{note}</span>}
      </p>
    </>
  );
}

function Dot({ y, className }: { y: number; className: string }) {
  return (
    <span
      aria-hidden
      className={`absolute left-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ${className}`}
      style={{ top: `${(y / HEIGHT) * 100}%` }}
    />
  );
}
