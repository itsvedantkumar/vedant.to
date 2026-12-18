import Link from 'next/link';
import { formatDate } from '@/lib/date';
import { FOCUS_RING } from '@/lib/styles';
import {
  describeChange,
  type DayCount,
  type Days,
  type DeviceShare,
  type LabelCount,
  type PageRow,
  type Problems,
  type Totals,
} from '@/lib/posthog/query';
import type { AnalyticsRange } from '@/lib/validation';

const H2 = 'font-medium text-gray-800 dark:text-zinc-200';
const BODY = 'leading-relaxed text-gray-800 dark:text-zinc-300';
const MUTED = 'text-gray-500 dark:text-zinc-400';
const STANDALONE_LINK = `text-gray-500 dark:text-zinc-400 hover:text-blue-600 dark:hover:text-blue-400 transition-colors ${FOCUS_RING}`;

export const SECTION_ERROR = 'PostHog didn’t answer, try again in a minute.';

const RANGES: { range: AnalyticsRange; label: string }[] = [
  { range: '7d', label: '7 days' },
  { range: '30d', label: '30 days' },
  { range: '90d', label: '90 days' },
];

export type ReportData = {
  totals: PromiseSettledResult<Totals>;
  perDay: PromiseSettledResult<DayCount[]>;
  pages: PromiseSettledResult<PageRow[]>;
  sources: PromiseSettledResult<LabelCount[]>;
  countries: PromiseSettledResult<LabelCount[]>;
  devices: PromiseSettledResult<DeviceShare[]>;
  problems: PromiseSettledResult<Problems>;
};

const count = (n: number) => n.toLocaleString('en-US');
const people = (n: number) => `${count(n)} ${n === 1 ? 'person' : 'people'}`;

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

export function RangePicker({ current }: { current: AnalyticsRange }) {
  return (
    <nav aria-label="time range" className="mt-2 flex gap-4 text-sm">
      <span className={MUTED}>last</span>
      {RANGES.map(({ range, label }) =>
        range === current ? (
          <span
            key={range}
            aria-current="page"
            className="font-medium text-gray-900 dark:text-zinc-100"
          >
            {label}
          </span>
        ) : (
          <Link key={range} href={`?range=${range}`} className={STANDALONE_LINK}>
            {label}
          </Link>
        )
      )}
    </nav>
  );
}

/** A section's own failure line: one query down never takes the page with it. */
function Failed() {
  return <p className="mt-2 text-red-600 dark:text-red-400">{SECTION_ERROR}</p>;
}

function Section({
  title,
  result,
  children,
}: {
  title: string;
  result: PromiseSettledResult<unknown>;
  children: React.ReactNode;
}) {
  return (
    <section className="mt-10">
      <h2 className={H2}>{title}</h2>
      {result.status === 'fulfilled' ? children : <Failed />}
    </section>
  );
}

function Visitors({ totals, days }: { totals: Totals; days: Days }) {
  return (
    <p className={`mt-2 ${BODY}`}>
      <span className="text-2xl font-medium tabular-nums text-gray-900 dark:text-zinc-100">
        {count(totals.visitors)}
      </span>
      {` ${totals.visitors === 1 ? 'person' : 'people'} visited in the last ${days} days and opened ${count(totals.views)} ${totals.views === 1 ? 'page' : 'pages'}; `}
      {describeChange(totals.visitors, totals.prevVisitors, days)}
    </p>
  );
}

const shortDay = (day: string) => formatDate(day, 'short').replace(/, \d{4}$/, '');

function PerDay({ result }: { result: PromiseSettledResult<DayCount[]> }) {
  if (result.status === 'rejected') return <Failed />;
  const perDay = result.value;
  if (perDay.length === 0) return null;
  const max = Math.max(...perDay.map((d) => d.visitors));
  const busiest = perDay.find((d) => d.visitors === max) ?? perDay[0];
  const first = shortDay(perDay[0].day);
  const last = shortDay(perDay[perDay.length - 1].day);
  return (
    <figure className="mt-4">
      <div
        role="img"
        aria-label={`people per day from ${first} to ${last}; the busiest day was ${shortDay(busiest.day)} with ${people(busiest.visitors)}`}
        className="flex h-16 items-end gap-px"
      >
        {perDay.map((d) => (
          <div
            key={d.day}
            title={`${shortDay(d.day)}: ${people(d.visitors)}`}
            className={`flex-1 ${d.visitors ? 'rounded-t-xs bg-blue-600 dark:bg-blue-400' : 'h-px bg-gray-200 dark:bg-zinc-800'}`}
            style={
              d.visitors
                ? { height: `${Math.max((d.visitors / max) * 100, 4)}%` }
                : undefined
            }
          />
        ))}
      </div>
      <figcaption className={`mt-1 flex justify-between text-xs tabular-nums ${MUTED}`}>
        <span>{first}</span>
        <span>{last}</span>
      </figcaption>
    </figure>
  );
}

function Empty() {
  return <p className={`mt-2 ${MUTED}`}>nobody yet.</p>;
}

function Pages({ pages, titles }: { pages: PageRow[]; titles: Map<string, string> }) {
  if (pages.length === 0) return <Empty />;
  return (
    <ol className="mt-2 space-y-3">
      {/* Title on its own line: beside the counts, a phone left it ~10 characters. */}
      {pages.map((page) => (
        <li key={page.path}>
          <span className="block text-gray-900 dark:text-zinc-100">
            {titles.get(page.path) ?? page.path}
          </span>
          <span className={`block text-sm tabular-nums ${MUTED}`}>
            {people(page.visitors)}
            {page.depth === null ? '' : ` · read ${page.depth}% on average`}
          </span>
        </li>
      ))}
    </ol>
  );
}

function Counts({ rows }: { rows: LabelCount[] }) {
  if (rows.length === 0) return <Empty />;
  return (
    <ol className="mt-2 space-y-2">
      {rows.map((row) => (
        <li key={row.label} className="flex items-baseline justify-between gap-4">
          <span className="min-w-0 truncate text-gray-900 dark:text-zinc-100">
            {row.label}
          </span>
          <span className={`shrink-0 text-sm tabular-nums ${MUTED}`}>
            {people(row.visitors)}
          </span>
        </li>
      ))}
    </ol>
  );
}

function Devices({ devices }: { devices: DeviceShare[] }) {
  if (devices.length === 0) return <Empty />;
  return (
    <p className={`mt-2 tabular-nums ${BODY}`}>
      {devices.map((d) => `${d.label} ${d.share}%`).join(' · ')}
    </p>
  );
}

function ProblemList({ problems }: { problems: Problems }) {
  const { errors, rageClicks, deadClicks } = problems;
  if (errors + rageClicks + deadClicks === 0) {
    return <p className={`mt-2 ${MUTED}`}>no problems found.</p>;
  }
  return (
    <ul className={`mt-2 space-y-1 ${BODY}`}>
      <li>
        {`${count(errors)} ${errors === 1 ? 'time' : 'times'} a page broke with an error`}
      </li>
      <li>
        {`${count(rageClicks)} angry ${rageClicks === 1 ? 'click' : 'clicks'} (the same spot clicked over and over)`}
      </li>
      <li>
        {`${count(deadClicks)} ${deadClicks === 1 ? 'click' : 'clicks'} on something that did nothing`}
      </li>
    </ul>
  );
}

/** Every section of the analytics page, each from its own settled query. */
export function AnalyticsReport({
  days,
  data,
  titles,
  posthogUrl,
}: {
  days: Days;
  data: ReportData;
  /** Page path -> what a person would call it (post title, daily date). */
  titles: Map<string, string>;
  posthogUrl: string;
}) {
  const { totals, pages, sources, countries, devices, problems } = data;
  return (
    <>
      <Section title="people who visited" result={totals}>
        {totals.status === 'fulfilled' && <Visitors totals={totals.value} days={days} />}
      </Section>
      <PerDay result={data.perDay} />
      <Section title="what they read" result={pages}>
        {pages.status === 'fulfilled' && <Pages pages={pages.value} titles={titles} />}
      </Section>
      <Section title="where they came from" result={sources}>
        {sources.status === 'fulfilled' && <Counts rows={sources.value} />}
      </Section>
      <Section title="where they are" result={countries}>
        {countries.status === 'fulfilled' && <Counts rows={countries.value} />}
      </Section>
      <Section title="what they used" result={devices}>
        {devices.status === 'fulfilled' && <Devices devices={devices.value} />}
      </Section>
      <Section title="problems readers hit" result={problems}>
        {problems.status === 'fulfilled' && <ProblemList problems={problems.value} />}
      </Section>
      <p className="mt-12 text-sm">
        <a href={posthogUrl} className={STANDALONE_LINK}>
          open in PostHog
        </a>
      </p>
    </>
  );
}
