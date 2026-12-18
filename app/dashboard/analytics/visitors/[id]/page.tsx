// /dashboard/analytics/visitors/<id>: one visitor, all-time. What is known
// about them (device, place, network, language, when they first came) and each
// visit with the pages read, outbound clicks, copied text and the recording.
import { Fragment } from 'react';
import { notFound } from 'next/navigation';
import { requireDashboardSession } from '@/lib/dashboard/session';
import { pageTitles, titleOf } from '@/lib/dashboard/page-titles';
import { posthogQueryEnv } from '@/lib/env';
import { POSTHOG_APP_URL } from '@/lib/posthog/query';
import { formatDuration } from '@/lib/posthog/format';
import { fetchVisitor, type Step, type Visit, type Visitor } from '@/lib/visitors/census';
import {
  deviceWords,
  networkKindWords,
  placeOf,
  tagOf,
  visitorName,
} from '@/lib/visitors/labels';
import { visitorIdSchema } from '@/lib/validation';
import { Card, NotConnected } from '@/components/dashboard/analytics/report';
import { Empty, Failed, MUTED } from '@/components/dashboard/analytics/ui';
import {
  LINE_LINK,
  counted,
  tagClass,
  visitorTitle,
} from '@/components/dashboard/analytics/visitors';

// Read fresh on every visit, and the nonce CSP needs a per-request render.
export const dynamic = 'force-dynamic';
// Six queries together (up to 10 s) and one network lookup (up to 4 s).
export const maxDuration = 60;

export const metadata = { title: 'visitor' };

const H1 = 'font-medium text-2xl tracking-tight';
const NOTE = `truncate text-[13px] ${MUTED}`;
const MONTHS = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
];

/**
 * `today`, `16 dec`, or `16 dec 2025` in another year: from the wall-clock text
 * of PostHog's timestamps, which carry the project's offset.
 */
function dayWords(iso: string, now: string): string {
  if (iso.slice(0, 10) === now.slice(0, 10)) return 'today';
  const day = `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;
  return iso.slice(0, 4) === now.slice(0, 4) ? day : `${day} ${iso.slice(0, 4)}`;
}

/** A page's time read as `m:ss`. */
function clockWords(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * The chip in a WebGL renderer string: `ANGLE (Qualcomm, Adreno (TM) 740,
 * OpenGL ES 3.2)` → `adreno 740`, `ANGLE (Apple, ANGLE Metal Renderer: Apple M2,
 * Unspecified Version)` → `apple m2`.
 */
function gpuWords(raw: string): string {
  const angle = raw.match(/^ANGLE \((.*)\)$/);
  let chip = angle ? (angle[1].split(', ')[1] ?? angle[1]) : raw;
  chip = chip
    .replace(/^ANGLE [A-Za-z]+ Renderer: /, '')
    .replace(/\((TM|R)\)/gi, '')
    .replace(/\s*\(0x[0-9a-f]+\).*$/i, '')
    .replace(/\s+(Direct3D|OpenGL|Vulkan|Metal)\b.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (chip || raw).toLowerCase();
}

const joined = (parts: (string | number | null | undefined)[], by = ' · '): string =>
  parts.filter((p) => p !== null && p !== undefined && p !== '').join(by);

const PLACE_NOTE =
  'an internet address only points to an area; on mobile data it is usually the carrier’s hub, not the person.';

/**
 * The place shown (lib/visitors/labels.ts `placeOf`), then what each address
 * database says as it says it, and a note on how far to trust them.
 */
function placeFact(v: Visitor): Fact {
  const at = placeOf(v);
  const country = at.country ?? at.countryCode;
  const area = joined([at.region, country], ', ');
  const notes: string[] = [];
  const posthog = joined([v.city, v.region, v.country], ', ');
  if (posthog) {
    const radius =
      v.placeRadiusKm === null ? '' : ` (within about ${Math.round(v.placeRadiusKm)} km)`;
    notes.push(`posthog says: ${posthog}${radius}`.toLowerCase());
  }
  const said = v.network?.place;
  const proxycheck = said
    ? joined([said.city, said.region, said.country ?? said.countryCode], ', ')
    : '';
  if (proxycheck) notes.push(`proxycheck says: ${proxycheck}`.toLowerCase());
  if (notes.length > 0) notes.push(PLACE_NOTE);
  const words = at.city
    ? joined([at.city, area], ', ')
    : area
      ? `${area} · city unknown`
      : notes.length > 0
        ? 'city unknown'
        : '';
  return { term: 'place', words: words.toLowerCase(), notes };
}

type Fact = { term: string; words: string | null; notes?: string[] };

/** What is known about a visitor; unknown facts are left out. */
function factsOf(v: Visitor, now: string): Fact[] {
  const screen =
    v.screenWidth && v.screenHeight ? `${v.screenWidth} × ${v.screenHeight}` : null;
  const network = v.network
    ? joined([
        v.network.name,
        networkKindWords(v.network.kind),
        v.network.asn,
        v.network.org,
      ])
    : 'unknown';
  const facts: Fact[] = [
    {
      term: 'device',
      words: joined([
        deviceWords(v),
        joined([v.os, v.osVersion], ' ').toLowerCase(),
        joined([v.browser, v.browserVersion], ' ').toLowerCase(),
      ]),
    },
    {
      term: 'hardware',
      words: joined([
        v.facts.gpu && gpuWords(v.facts.gpu),
        v.facts.memoryGb && `${v.facts.memoryGb} gb`,
        screen,
      ]),
    },
    placeFact(v),
    { term: 'network', words: network },
    { term: 'address', words: v.ip },
    { term: 'id', words: v.id },
    {
      term: 'language and clock',
      words: joined([v.facts.languages ?? v.language, v.zone]).toLowerCase(),
    },
    {
      term: 'first seen',
      words: `${dayWords(v.firstSeen, now)}, came in ${v.sourceSite}`,
    },
    {
      term: 'visits',
      words: joined([
        v.sessions > 1
          ? `${counted(v.sessions, 'visit')} on ${counted(v.days, 'day')}`
          : counted(v.sessions, 'visit'),
        counted(v.views, 'page'),
      ]),
    },
  ];
  return facts.filter((f) => Boolean(f.words));
}

function StepItem({ step, titles }: { step: Step; titles: Map<string, string> }) {
  if (step.kind === 'out') return <li className={NOTE}>→ {step.host}</li>;
  if (step.kind === 'copy') return <li className={NOTE}>copied “{step.text}”</li>;
  const percent =
    step.depth === null ? null : Math.min(100, Math.max(0, Math.round(step.depth * 100)));
  return (
    <li>
      <div className="flex justify-between gap-3">
        <span className="min-w-0 truncate text-gray-900 dark:text-zinc-100">
          {titleOf(titles, step.path)}
        </span>
        <span className="shrink-0 tabular-nums text-gray-800 dark:text-zinc-300">
          {step.seconds === null ? (
            <span className={MUTED}>left at once</span>
          ) : (
            <>
              {clockWords(step.seconds)}
              {percent !== null && (
                <span className={`text-xs ${MUTED}`}>{` · read ${percent}%`}</span>
              )}
            </>
          )}
        </span>
      </div>
      {step.seconds !== null && percent !== null && (
        <div
          aria-hidden
          className="mt-1 h-1 rounded-xs bg-blue-600 dark:bg-blue-400"
          style={{ width: `${Math.max(percent, 1)}%` }}
        />
      )}
    </li>
  );
}

function Visits({
  visits,
  titles,
  now,
  replay,
}: {
  visits: Visit[];
  titles: Map<string, string>;
  now: string;
  replay: string;
}) {
  if (visits.length === 0) return <Empty>no visits recorded.</Empty>;
  return (
    <ol className="divide-y divide-gray-100 dark:divide-zinc-800">
      {visits.map((visit) => (
        <li key={visit.sessionId} className="py-3.5 first:pt-0 last:pb-0">
          <div className="mb-2 flex min-h-11 flex-wrap items-center gap-x-2 text-sm">
            <span className="font-medium tabular-nums text-gray-900 dark:text-zinc-100">
              {`${dayWords(visit.start, now)} ${visit.start.slice(11, 16)}`}
            </span>
            <span className={MUTED}>
              {joined([
                visit.source,
                visit.seconds < 1 ? 'under a second' : formatDuration(visit.seconds),
              ])}
            </span>
            {visit.recording && (
              <a
                href={`${replay}/${encodeURIComponent(visit.sessionId)}`}
                className={`ml-auto ${MUTED} ${LINE_LINK}`}
              >
                recording
              </a>
            )}
          </div>
          <ol className="grid grid-cols-1 gap-2.5 text-sm">
            {visit.steps.map((step, i) => (
              // By position: a page can be read twice in one visit.
              <StepItem key={i} step={step} titles={titles} />
            ))}
          </ol>
        </li>
      ))}
    </ol>
  );
}

export default async function VisitorPage({
  params,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ range?: string | string[]; me?: string | string[] }>;
}) {
  const { id } = await params;
  await requireDashboardSession(
    `/dashboard/analytics/visitors/${encodeURIComponent(id)}`
  );
  if (!visitorIdSchema.safeParse(id).success) notFound();
  const env = posthogQueryEnv();
  if (!env) {
    return (
      <div data-wide>
        <h1 className={H1}>visitor</h1>
        <NotConnected />
      </div>
    );
  }

  let found: { visitor: Visitor; visits: Visit[]; now: string } | null;
  let titles: Map<string, string>;
  try {
    [found, titles] = await Promise.all([fetchVisitor(env, id), pageTitles()]);
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : 'unknown';
    console.error(`analytics: visitor failed (${detail})`);
    return (
      <div data-wide>
        <h1 className={H1}>visitor</h1>
        <div className="mt-6">
          <Failed />
        </div>
      </div>
    );
  }
  if (!found) notFound();
  const { visitor, visits, now } = found;
  const automated = visitor.verdict.kind === 'automated';
  const tag = automated ? 'automated' : tagOf(visitor);

  return (
    <div data-wide>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h1 className={`min-w-0 break-words ${H1}`}>
          {visitorTitle(visitor, placeOf(visitor).countryCode)}
        </h1>
        {tag && (
          <span className={tagClass(tag === 'you' || tag === 'probably you')}>{tag}</span>
        )}
      </div>
      <p className={`mt-1 text-sm ${MUTED}`}>{visitorName(visitor.id)}</p>
      {automated && <p className={`text-sm ${MUTED}`}>{visitor.verdict.why}</p>}
      <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-12">
        <Card title="what we know" span={4}>
          <dl className="grid grid-cols-1 gap-x-5 text-sm sm:grid-cols-[max-content_1fr] sm:gap-y-2">
            {factsOf(visitor, now).map(({ term, words, notes }) => (
              <Fragment key={term}>
                <dt className={`mt-2.5 text-xs first:mt-0 sm:mt-0 sm:text-sm ${MUTED}`}>
                  {term}
                </dt>
                <dd className="min-w-0 wrap-anywhere text-gray-800 dark:text-zinc-300">
                  {words}
                  {notes?.map((note) => (
                    <span key={note} className={`mt-1 block text-[13px] ${MUTED}`}>
                      {note}
                    </span>
                  ))}
                </dd>
              </Fragment>
            ))}
          </dl>
        </Card>
        <Card title="their visits" span={8}>
          <Visits
            visits={visits}
            titles={titles}
            now={now}
            replay={`${POSTHOG_APP_URL}/project/${env.projectId}/replay`}
          />
        </Card>
      </div>
    </div>
  );
}
