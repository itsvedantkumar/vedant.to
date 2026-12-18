import { liveView, titleOf } from '@/lib/dashboard/page-titles';
import { formatCount } from '@/lib/posthog/format';
import type {
  FlowRow,
  Live,
  NewReturning,
  Overview,
  PageRow,
  Places,
  Problems,
  Sources,
  Tech,
} from '@/lib/posthog/query';
import { FOCUS_RING } from '@/lib/styles';
import type { AnalyticsRange } from '@/lib/validation';
import { Donut, FlowChart, WorldMap } from './charts';
import { LiveCard } from './live-card';
import { TrendCard, type PeriodWords } from './trend-card';
import { BarList, Empty, Failed, H2, H3, MUTED } from './ui';

const BODY = 'leading-relaxed text-gray-800 dark:text-zinc-300';
const STANDALONE_LINK = `text-gray-500 dark:text-zinc-400 hover:text-blue-600 dark:hover:text-blue-400 transition-colors ${FOCUS_RING}`;

export type ReportData = {
  overview: PromiseSettledResult<Overview>;
  live: PromiseSettledResult<Live>;
  sources: PromiseSettledResult<Sources>;
  pages: PromiseSettledResult<PageRow[]>;
  tech: PromiseSettledResult<Tech>;
  places: PromiseSettledResult<Places>;
  newReturning: PromiseSettledResult<NewReturning>;
  flow: PromiseSettledResult<FlowRow[]>;
  problems: PromiseSettledResult<Problems>;
};

const WORDS: Record<AnalyticsRange, PeriodWords> = {
  today: { now: 'today', before: 'yesterday by this time' },
  '7d': { now: 'last 7 days', before: 'the 7 days before' },
  '30d': { now: 'last 30 days', before: 'the 30 days before' },
  '90d': { now: 'last 90 days', before: 'the 90 days before' },
  '12m': { now: 'last 12 months', before: 'the 12 months before' },
};

/** Column spans on the 12-column grid from `lg`; one column below it. */
const SPAN = { 4: 'lg:col-span-4', 8: 'lg:col-span-8', 12: 'lg:col-span-12' };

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

function Card({
  title,
  span,
  hideTitle = false,
  children,
}: {
  title: React.ReactNode;
  span: keyof typeof SPAN;
  /** For a card whose content heads itself (the headline numbers). */
  hideTitle?: boolean;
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
    </section>
  );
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

function NewAndReturning({ counts }: { counts: NewReturning }) {
  const total = counts.fresh + counts.returning;
  if (total === 0) return <Empty />;
  const fresh = Math.round((counts.fresh / total) * 100);
  return (
    <Donut
      parts={[
        { label: 'new', share: fresh },
        { label: 'returning', share: 100 - fresh },
      ]}
    />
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

/** The analytics dashboard: nine cards, each from its own settled query. */
export function AnalyticsReport({
  range,
  data,
  titles,
  posthogUrl,
}: {
  range: AnalyticsRange;
  data: ReportData;
  /** Page path -> what a person would call it (post title, daily date). */
  titles: Map<string, string>;
  posthogUrl: string;
}) {
  const { overview, live, sources, pages, tech, places, newReturning, flow, problems } =
    data;
  return (
    <>
      <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-12">
        <Card
          title="people who visited"
          span={8}
          hideTitle={overview.status === 'fulfilled'}
        >
          {settled(overview, (value) => (
            <TrendCard overview={value} words={WORDS[range]} />
          ))}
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
          <LiveCard
            initial={live.status === 'fulfilled' ? liveView(live.value, titles) : null}
          />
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
          {settled(tech, (value) => (
            <TechList tech={value} />
          ))}
        </Card>
        <Card title="where they are" span={8}>
          {settled(places, (value) =>
            value.countries.length === 0 ? <Empty /> : <WorldMap places={value} />
          )}
        </Card>
        <Card title="new and returning" span={4}>
          {settled(newReturning, (value) => (
            <NewAndReturning counts={value} />
          ))}
        </Card>
        <Card title="how they moved through the site" span={12}>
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
