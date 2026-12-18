// The analytics page's drawings, as plain server-rendered SVG: no chart
// library and no hooks. Every PostHog value (paths, referrers, country names)
// reaches the page only as React text or a <title> child.
import { WORLD, WORLD_VIEWBOX } from '@/lib/geo/world';
import {
  layoutFlow,
  nodeLabel,
  topJourneys,
  type FlowChart as FlowLayout,
} from '@/lib/posthog/flow';
import { formatCount } from '@/lib/posthog/format';
import type { FlowRow, Places, Share } from '@/lib/posthog/query';
import { BarList, Empty, H3, MUTED } from './ui';

const CIRCUMFERENCE = 2 * Math.PI * 40;
/** One accent; parts differ by opacity, biggest first. */
const OPACITY = [1, 0.45, 0.2, 0.1];

/** A ring of whole-percent shares, with a legend beside it. */
export function Donut({ parts }: { parts: Share[] }) {
  const total = parts.reduce((sum, part) => sum + part.share, 0) || 1;
  const lengths = parts.map((part) => (part.share / total) * CIRCUMFERENCE);
  const starts = lengths.map((_, i) => lengths.slice(0, i).reduce((a, b) => a + b, 0));
  return (
    <div className="flex items-center gap-5">
      <svg
        role="img"
        aria-label={parts.map((part) => `${part.label} ${part.share}%`).join(', ')}
        viewBox="0 0 100 100"
        className="size-[110px] flex-none"
      >
        <g transform="rotate(-90 50 50)">
          {parts.map((part, i) => {
            const length = lengths[i];
            return (
              <circle
                key={part.label}
                r={40}
                cx={50}
                cy={50}
                fill="none"
                strokeWidth={14}
                strokeOpacity={OPACITY[Math.min(i, OPACITY.length - 1)]}
                strokeDasharray={`${length} ${CIRCUMFERENCE - length}`}
                strokeDashoffset={-starts[i]}
                className="stroke-blue-600 dark:stroke-blue-400"
              />
            );
          })}
        </g>
      </svg>
      <ul aria-hidden className="grid flex-1 gap-1.5 text-sm">
        {parts.map((part, i) => (
          <li key={part.label} className="flex items-center gap-2">
            <i
              className="size-2.5 rounded-xs bg-blue-600 dark:bg-blue-400"
              style={{ opacity: OPACITY[Math.min(i, OPACITY.length - 1)] }}
            />
            <span className="text-gray-900 dark:text-zinc-100">{part.label}</span>
            <span className="ml-auto tabular-nums text-gray-800 dark:text-zinc-300">
              {part.share}%
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Countries shaded by visitors, with the top countries and cities beside the map. */
export function WorldMap({ places }: { places: Places }) {
  const { countries, cities } = places;
  const byCode = new Map(countries.map((country) => [country.code, country]));
  const max = Math.max(...countries.map((country) => country.visitors), 1);
  const named = countries.filter((country) => country.code !== '');
  const top = named
    .slice(0, 3)
    .map((country) => country.name)
    .join(', ');
  return (
    <div className="grid items-start gap-5 md:grid-cols-[1.7fr_1fr]">
      <svg
        role="img"
        aria-label={top ? `map of visitors; most came from ${top}` : 'map of visitors'}
        viewBox={WORLD_VIEWBOX}
        className="block w-full"
      >
        {Object.entries(WORLD).map(([code, d]) => {
          const hit = byCode.get(code);
          return hit && hit.visitors > 0 ? (
            <path
              key={code}
              d={d}
              fillOpacity={0.25 + 0.75 * Math.sqrt(hit.visitors / max)}
              className="fill-blue-600 dark:fill-blue-400"
            >
              <title>{`${hit.name}: ${formatCount(hit.visitors)}`}</title>
            </path>
          ) : (
            <path key={code} d={d} className="fill-gray-200 dark:fill-zinc-800" />
          );
        })}
      </svg>
      <div>
        <BarList
          unit="visitors"
          rows={countries
            .slice(0, 6)
            .map((country) => ({ label: country.name, count: country.visitors }))}
        />
        {cities.length > 0 && (
          <p className={`mt-3 text-sm ${MUTED}`}>
            {`top cities: ${cities.map((city) => `${city.label} ${formatCount(city.count)}`).join(' · ')}`}
          </p>
        )}
      </div>
    </div>
  );
}

function FlowSvg({
  chart,
  label,
  font,
  shape,
}: {
  chart: FlowLayout;
  label: string;
  font: number;
  shape: 'wide' | 'narrow';
}) {
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${chart.width} ${chart.height}`}
      className="mt-3 block w-full"
    >
      {chart.bands.map((band, i) => (
        <path
          key={i}
          d={band.d}
          className={
            band.left
              ? 'fill-gray-400/20 dark:fill-zinc-500/20'
              : 'fill-blue-600/20 dark:fill-blue-400/20'
          }
        >
          <title>{band.title}</title>
        </path>
      ))}
      {chart.headings.map((heading) => (
        <text
          key={heading.text}
          x={heading.x}
          y={12}
          fontSize={font}
          className="fill-gray-500 dark:fill-zinc-400"
        >
          {heading.text}
        </text>
      ))}
      {chart.nodes.map((node) => {
        const { title, count } = nodeLabel(node.label, node.visits, shape);
        return (
          <g key={`${node.column}:${node.kind}:${node.label}`}>
            <rect
              x={node.x}
              y={node.y}
              width={8}
              height={node.height}
              rx={2}
              className={
                node.kind === 'left'
                  ? 'fill-gray-400 dark:fill-zinc-500'
                  : 'fill-blue-600 dark:fill-blue-400'
              }
            />
            {/* dy centres the line; WebKit does not pass dominant-baseline on to the tspan. */}
            <text
              x={node.x + 14}
              y={node.y + node.height / 2}
              dy="0.35em"
              fontSize={font}
              className="fill-gray-900 dark:fill-zinc-100"
            >
              {`${title} `}
              <tspan className="fill-gray-500 dark:fill-zinc-400">{count}</tspan>
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/** Came from → first → second → third page, then the most common journeys as a list. */
export function FlowChart({
  rows,
  titles,
}: {
  rows: FlowRow[];
  titles: Map<string, string>;
}) {
  const wide = layoutFlow(rows, titles, 'wide');
  const narrow = layoutFlow(rows, titles, 'narrow');
  if (!wide || !narrow) return <Empty />;
  const journeys = topJourneys(rows, titles);
  const visits = (n: number) => `${formatCount(n)} ${n === 1 ? 'visit' : 'visits'}`;
  const label = journeys[0]
    ? `most common journey: ${journeys[0].steps.join(' → ')}, ${visits(journeys[0].visits)}`
    : 'how visits moved through the site';
  return (
    <>
      <p className={`text-sm ${MUTED}`}>
        each band is a group of visits; thicker means more people. grey bands left the
        site.
      </p>
      <div className="hidden lg:block">
        <FlowSvg chart={wide} label={label} font={13} shape="wide" />
      </div>
      <div className="max-w-md lg:hidden">
        <FlowSvg chart={narrow} label={label} font={11} shape="narrow" />
      </div>
      <h3 className={H3}>most common journeys</h3>
      <ol className="text-sm">
        {journeys.map((journey, i) => (
          <li
            key={i}
            className="flex flex-col border-t border-gray-100 py-2 sm:flex-row sm:justify-between sm:gap-3 dark:border-zinc-800"
          >
            <span className="text-gray-900 dark:text-zinc-100">
              {journey.steps.join(' → ')}
            </span>
            <span className={`whitespace-nowrap tabular-nums ${MUTED}`}>
              {visits(journey.visits)}
            </span>
          </li>
        ))}
      </ol>
    </>
  );
}
