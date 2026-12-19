import Link from 'next/link';
import { liveView, titleOf } from '@/lib/dashboard/page-titles';
import { formatCount } from '@/lib/posthog/format';
import {
  mapPlaces,
  mapTech,
  type FlowRow,
  type Live,
  type Overview,
  type PageRow,
  type Problems,
  type Sources,
  type Tech,
} from '@/lib/posthog/query';
import { FOCUS_RING } from '@/lib/styles';
import type { AnalyticsRange } from '@/lib/validation';
import type { ServerSince, Visitor } from '@/lib/visitors/census';
import {
  placeOf,
  viewOf,
  type Group,
  type GroupDim,
  type View,
} from '@/lib/visitors/labels';
import { Donut, FlowChart, WorldMap } from './charts';
import { LiveCard } from './live-card';
import { TrendCard, type PeriodWords } from './trend-card';
import { BarList, Empty, Failed, H2, H3, MUTED } from './ui';
import { LeftOut, SeenLine, VisitorRows, counted } from './visitors';

const BODY = 'leading-relaxed text-gray-800 dark:text-zinc-300';
const STANDALONE_LINK = `text-gray-500 dark:text-zinc-400 hover:text-blue-600 dark:hover:text-blue-400 transition-colors ${FOCUS_RING}`;

export type ReportData = {
  overview: PromiseSettledResult<Overview>;
  live: PromiseSettledResult<Live>;
  sources: PromiseSettledResult<Sources>;
  pages: PromiseSettledResult<PageRow[]>;
  flow: PromiseSettledResult<FlowRow[]>;
  problems: PromiseSettledResult<Problems>;
  /** The census: everyone seen, judged; it feeds the left-out line and seven cards. */
  visitors: PromiseSettledResult<Visitor[]>;
};

const WORDS: Record<AnalyticsRange, PeriodWords> = {
  today: { now: 'today', before: 'yesterday by this time' },
  '7d': { now: 'last 7 days', before: 'the 7 days before' },
  '30d': { now: 'last 30 days', before: 'the 30 days before' },
  '90d': { now: 'last 90 days', before: 'the 90 days before' },
  '12m': { now: 'last 12 months', before: 'the 12 months before' },
};

/** Column spans on the 12-column grid from `lg`; one column below it. */
const SPAN = {
  3: 'lg:col-span-3',
  4: 'lg:col-span-4',
  8: 'lg:col-span-8',
  12: 'lg:col-span-12',
};

/** The group cards, in order, by the dimension each counts. */
const GROUP_CARDS: { dim: GroupDim; title: string }[] = [
  { dim: 'loyalty', title: 'how often they come' },
  { dim: 'reads', title: 'what they come for' },
  { dim: 'depth', title: 'how well they read' },
  { dim: 'network', title: 'what network they’re on' },
];

const VISITORS_PATH = '/dashboard/analytics/visitors';

/** On the cards whose numbers come from the page script's events alone. */
const SCRIPT_ONLY = 'script readers only';

export function NotConnected() {
  return (
    <div className="mt-6 space-y-2">
      <p className={BODY}>analytics isn’t connected yet.</p>
      <p className={MUTED}>
        once the PostHog key is added, visitor numbers show up here on their own.
      </p>
    </div>
  );
}

export function Card({
  title,
  span,
  hideTitle = false,
  note,
  children,
}: {
  title: React.ReactNode;
  span: keyof typeof SPAN;
  /** For a card whose content heads itself (the headline numbers). */
  hideTitle?: boolean;
  /** A small muted line under the content, on who the card counts. */
  note?: string;
  children: React.ReactNode;
}) {
  return (
    <section
      className={`min-w-0 rounded-lg border border-gray-200 p-4 dark:border-zinc-800 ${SPAN[span]}`}
    >
      <h2 className={hideTitle ? 'sr-only' : `mb-3 flex items-center gap-2 ${H2}`}>
        {title}
      </h2>
      {children}
      {note && <p className={`mt-3 text-right text-xs ${MUTED}`}>{note}</p>}
    </section>
  );
}

/**
 * Readers a fingerprint links to someone counted before them (newest first):
 * people the counts hold twice. Links only reach ids in `rows`.
 */
function countedAgain(rows: readonly Visitor[]): number {
  const seen = new Set<string>();
  let again = 0;
  for (const v of rows) {
    if (v.sameAs.some((s) => seen.has(s.id))) again++;
    seen.add(v.id);
  }
  return again;
}

/** A card's content, or its error line when its query failed. */
function settled<T>(
  result: PromiseSettledResult<T>,
  render: (value: T) => React.ReactNode
): React.ReactNode {
  return result.status === 'fulfilled' ? render(result.value) : <Failed />;
}

function SourcesList({ sources }: { sources: Sources }) {
  if (sources.channels.length === 0) return <Empty />;
  return (
    <>
      <BarList unit="visits" rows={sources.channels} />
      {sources.sites.length > 0 && (
        <>
          <h3 className={H3}>top sites</h3>
          <BarList unit="visits" rows={sources.sites} />
        </>
      )}
    </>
  );
}

function TechList({ tech }: { tech: Tech }) {
  if (tech.devices.length === 0) return <Empty />;
  return (
    <>
      <Donut parts={tech.devices} />
      <h3 className={H3}>browser</h3>
      <BarList unit="visitors" rows={tech.browsers} />
      <h3 className={H3}>system</h3>
      <BarList unit="visitors" rows={tech.systems} />
    </>
  );
}

/** One group card's rows, each opening the visitors list on that group. */
function GroupList({ groups, query }: { groups: Group[]; query: string }) {
  if (groups.length === 0) return <Empty />;
  return (
    <BarList
      unit="people"
      rows={groups.map((group) => ({
        label: group.label,
        count: group.people,
        href: `${VISITORS_PATH}${query}&group=${group.dim}:${group.value}`,
      }))}
    />
  );
}

/** The network group card: kinds, then the commonest network names. */
function NetworkList({ view, query }: { view: View; query: string }) {
  const kinds = view.groups.network;
  if (kinds.length === 0) return <Empty />;
  if (kinds.every((group) => group.value === 'unknown')) {
    return <Empty>no network details yet.</Empty>;
  }
  return (
    <>
      <GroupList groups={kinds} query={query} />
      {view.networks.length > 0 && (
        <p className={`mt-3 text-sm ${MUTED}`}>
          {`top networks: ${view.networks
            .map(({ label, count }) => `${label} ${formatCount(count)}`)
            .join(' · ')}`}
        </p>
      )}
    </>
  );
}

function LatestVisitors({
  view,
  titles,
  now,
  query,
}: {
  view: View;
  titles: Map<string, string>;
  now: string;
  query: string;
}) {
  if (view.total === 0) return <Empty />;
  return (
    <>
      <VisitorRows rows={view.rows.slice(0, 5)} titles={titles} now={now} query={query} />
      <Link
        href={`${VISITORS_PATH}${query}`}
        prefetch={false}
        className={`inline-flex min-h-11 items-center pt-1 text-sm ${STANDALONE_LINK}`}
      >
        {`all ${counted(view.total, 'visitor')} →`}
      </Link>
    </>
  );
}

function ProblemStats({ problems }: { problems: Problems }) {
  const { errors, rageClicks, deadClicks } = problems;
  if (errors + rageClicks + deadClicks === 0) return <Empty>no problems found.</Empty>;
  const stats = [
    { n: errors, caption: 'times a page broke' },
    { n: rageClicks, caption: 'angry clicks' },
    { n: deadClicks, caption: 'clicks on something that did nothing' },
  ];
  return (
    <dl className="grid gap-4 sm:grid-cols-3">
      {stats.map(({ n, caption }) => (
        <div key={caption} className="flex flex-col-reverse">
          <dt className={`text-sm ${MUTED}`}>{caption}</dt>
          <dd className="text-2xl font-medium tabular-nums tracking-tight text-gray-900 dark:text-zinc-100">
            {formatCount(n)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * The analytics dashboard: the left-out line, then thirteen cards. Six come
 * from their own settled queries, seven from the census of visitors.
 */
export function AnalyticsReport({
  range,
  mine,
  data,
  now,
  serverSince,
  titles,
  posthogUrl,
}: {
  range: AnalyticsRange;
  /** The owner's own visitors are counted (`?me=1`). */
  mine: boolean;
  data: ReportData;
  /** PostHog's clock from the census, for "2h ago". */
  now: string;
  /** When the server began counting readers (the census's); null without one. */
  serverSince: ServerSince | null;
  /** Page path -> what a person would call it (post title, daily date). */
  titles: Map<string, string>;
  posthogUrl: string;
}) {
  const { overview, live, sources, pages, flow, problems, visitors } = data;
  const view: PromiseSettledResult<View> =
    visitors.status === 'fulfilled'
      ? { status: 'fulfilled', value: viewOf(visitors.value, { mine }) }
      : visitors;
  const query = `?range=${range}${mine ? '&me=1' : ''}`;
  const again = view.status === 'fulfilled' ? countedAgain(view.value.rows) : 0;
  return (
    <>
      {view.status === 'fulfilled' && (
        // LeftOut pulls itself up 8 px and leaves 8 px below: 12 px from the
        // range picker, 24 px to the cards.
        <div className="mt-5">
          <LeftOut
            left={view.value.left}
            mine={mine}
            href={`/dashboard/analytics?range=${range}${mine ? '' : '&me=1'}`}
          />
          <SeenLine
            rows={view.value.rows}
            since={serverSince}
            href={`${VISITORS_PATH}${query}`}
          />
        </div>
      )}
      <div
        className={`${view.status === 'fulfilled' ? 'mt-4' : 'mt-6'} grid grid-cols-1 gap-4 lg:grid-cols-12`}
      >
        <Card
          title="people who visited"
          span={8}
          hideTitle={overview.status === 'fulfilled'}
        >
          {settled(overview, (value) => (
            <TrendCard overview={value} words={WORDS[range]} note={SCRIPT_ONLY} />
          ))}
          {again > 0 && (
            <p className={`mt-2 text-[13px] ${MUTED}`}>
              {again === 1
                ? '1 is probably a person already counted'
                : `${formatCount(again)} are probably people already counted`}
            </p>
          )}
        </Card>
        <Card
          span={4}
          title={
            <>
              <span
                aria-hidden
                className="size-2 rounded-full bg-green-700 dark:bg-green-400"
              />
              right now
            </>
          }
        >
          {/* Keyed by audience: a client navigation that flips `include mine`
              starts a fresh poll instead of keeping the old audience's. */}
          <LiveCard
            key={mine ? 'mine' : 'others'}
            initial={live.status === 'fulfilled' ? liveView(live.value, titles) : null}
            mine={mine}
          />
        </Card>
        {GROUP_CARDS.map(({ dim, title }) => (
          <Card
            key={dim}
            title={title}
            span={3}
            note={dim === 'depth' ? SCRIPT_ONLY : undefined}
          >
            {settled(view, (value) =>
              dim === 'network' ? (
                <NetworkList view={value} query={query} />
              ) : (
                <GroupList groups={value.groups[dim]} query={query} />
              )
            )}
          </Card>
        ))}
        <Card title="latest visitors" span={4}>
          {settled(view, (value) => (
            <LatestVisitors view={value} titles={titles} now={now} query={query} />
          ))}
        </Card>
        <Card title="where they came from" span={4}>
          {settled(sources, (value) => (
            <SourcesList sources={value} />
          ))}
        </Card>
        <Card title="what they read" span={4}>
          {settled(pages, (value) =>
            value.length === 0 ? (
              <Empty />
            ) : (
              <BarList
                unit="visitors"
                rows={value.map((page) => ({
                  label: titleOf(titles, page.path),
                  count: page.visitors,
                  note: page.depth === null ? undefined : `read ${page.depth}%`,
                }))}
              />
            )
          )}
        </Card>
        <Card title="what they used" span={4}>
          {settled(view, (value) => (
            <TechList
              tech={mapTech(value.rows.map((v) => [v.deviceType, v.browser, v.os, 1]))}
            />
          ))}
        </Card>
        <Card title="where they are" span={8}>
          {settled(view, (value) => {
            // The shown place: only a known city reaches the top cities.
            const places = mapPlaces(
              value.rows.map((v) => {
                const at = placeOf(v);
                return [at.countryCode, at.country, at.city, 1];
              })
            );
            return places.countries.length === 0 ? (
              <Empty />
            ) : (
              <WorldMap places={places} />
            );
          })}
        </Card>
        <Card title="how they moved through the site" span={12} note={SCRIPT_ONLY}>
          {settled(flow, (value) => (
            <FlowChart rows={value} titles={titles} />
          ))}
        </Card>
        <Card title="problems readers hit" span={12}>
          {settled(problems, (value) => (
            <ProblemStats problems={value} />
          ))}
        </Card>
      </div>
      <p className="mt-12 text-sm">
        <a href={posthogUrl} className={STANDALONE_LINK}>
          open in PostHog
        </a>
      </p>
    </>
  );
}
