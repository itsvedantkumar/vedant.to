// /dashboard/analytics/visitors/<id>: one visitor, all-time, everything known
// about them (lib/visitors/detail.ts) in the order the owner asks it: where
// they are, on what device and network and how they first came, then where
// each source puts their address (behind a tap), who owns it, every address
// and TLS fingerprint seen, their browser fingerprint and the other ids that
// are probably them, every other property they sent, then each visit with
// the pages read, outbound clicks, copied text and the recording. What they
// are (`visitor_kind`) was decided at the visit and is only shown here.
import { Fragment } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireDashboardSession } from '@/lib/dashboard/session';
import { pageTitles, titleOf } from '@/lib/dashboard/page-titles';
import { posthogQueryEnv } from '@/lib/env';
import { POSTHOG_APP_URL } from '@/lib/posthog/query';
import { formatCount, formatDuration } from '@/lib/posthog/format';
import type { Step, Visit, Visitor } from '@/lib/visitors/read';
import {
  visitorDetail,
  type AddressSeen,
  type Ja4Seen,
  type OwnerReport,
  type PlaceReport,
  type Property,
  type PropertyGroup,
  type VisitorDetail,
} from '@/lib/visitors/detail';
import {
  deviceWords,
  networkKindWords,
  osVersionOf,
  placeOf,
  realAddressWords,
  tagOf,
} from '@/lib/visitors/labels';
import type { LinkWhy } from '@/lib/visitors/links';
import {
  analyticsRangeSchema,
  includeMineSchema,
  visitorIdSchema,
} from '@/lib/validation';
import { Card, NotConnected } from '@/components/dashboard/analytics/report';
import { Empty, Failed, H3, MUTED } from '@/components/dashboard/analytics/ui';
import {
  LINE_LINK,
  counted,
  tagClass,
  visitorTitle,
} from '@/components/dashboard/analytics/visitors';

// Read fresh on every visit, and the nonce CSP needs a per-request render.
export const dynamic = 'force-dynamic';
// The visitor's queries and the range's read together (up to 20 s), then
// owner lookups (up to 6 s a batch).
export const maxDuration = 60;

export const metadata = { title: 'visitor' };

const H1 = 'font-medium text-2xl tracking-tight';
const NOTE = `truncate text-[13px] ${MUTED}`;
const VALUE = 'min-w-0 wrap-anywhere text-gray-800 dark:text-zinc-300';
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

/** `first 3 dec 10:00 · last today 01:35`: when something was first and last seen. */
function spanWords(first: string, last: string, now: string): string {
  const at = (iso: string) => `${dayWords(iso, now)} ${iso.slice(11, 16)}`;
  return `first ${at(first)} · last ${at(last)}`;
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
 * The place shown (lib/visitors/labels.ts `placeOf`): the known city, else
 * `≈ <city>` when the address names one too rough to trust, else the area.
 */
function placeWords(v: Visitor): string {
  const at = placeOf(v);
  const area = joined([at.region, at.country ?? at.countryCode], ', ');
  let words = '';
  if (at.city) words = joined([at.city, area], ', ');
  else if (at.roughCity) words = `≈ ${joined([at.roughCity, area], ', ')}`;
  else if (area) words = `${area} · city unknown`;
  return words.toLowerCase();
}

type Fact = { term: string; words: string | null };

/**
 * What is known about a visitor at a glance, the four a person is recognised
 * by first (place, device, network, how they first came); unknown facts are
 * left out.
 */
function factsOf(v: Visitor, now: string): Fact[] {
  const screen =
    v.screenWidth && v.screenHeight ? `${v.screenWidth} × ${v.screenHeight}` : null;
  const network = v.network
    ? joined([
        v.network.name,
        networkKindWords(v.network.kind),
        v.network.asn,
        v.network.org,
        v.via && `through ${v.via.name}`,
      ])
    : 'unknown';
  const device = deviceWords(v);
  // Every Mac browser still calls the system Mac OS X; its version is macOS's.
  const os = joined([v.os === 'Mac OS X' ? 'macOS' : v.os, osVersionOf(v)], ' ');
  const browser = joined([v.browser, v.browserVersion], ' ');
  const facts: Fact[] = [
    { term: 'place', words: placeWords(v) },
    {
      term: 'device',
      // A part the device words already say (a blocked reader's `windows pc ·
      // chrome` holds `windows` and `chrome`) is not said twice.
      words: joined(
        [device, os.toLowerCase(), browser.toLowerCase()].filter(
          (part, i) => i === 0 || !device.includes(part)
        )
      ),
    },
    { term: 'network', words: network },
    {
      term: 'first seen',
      words: `${dayWords(v.firstSeen, now)}, came in ${v.sourceSite}`,
    },
    {
      term: 'hardware',
      words: joined([
        v.facts.gpu && gpuWords(v.facts.gpu),
        v.facts.memoryGb && `${v.facts.memoryGb} gb`,
        v.facts.cores && `${v.facts.cores} cores`,
        screen,
      ]),
    },
    // realAddressWords says `real address <ip>`: the term, then the address.
    { term: 'real address', words: realAddressWords(v) && v.realIp },
    { term: 'address', words: v.ip },
    {
      term: 'language and clock',
      words: joined([v.facts.languages ?? v.language, v.zone]).toLowerCase(),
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

/** Term and value rows, the term above the value on a phone and beside it from `sm`. */
function Facts({ facts }: { facts: Fact[] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-5 text-sm sm:grid-cols-[max-content_1fr] sm:gap-y-2">
      {facts.map(({ term, words }) => (
        <Fragment key={term}>
          <dt className={`mt-2.5 text-xs first:mt-0 sm:mt-0 sm:text-sm ${MUTED}`}>
            {term}
          </dt>
          <dd className={VALUE}>{words}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

/**
 * A group that opens on a tap: its name and how many it holds, then its
 * content. Only `open` ones start open.
 */
function Disclosure({
  label,
  n,
  open = false,
  children,
}: {
  label: string;
  n: number;
  open?: boolean;
  children: React.ReactNode;
}) {
  return (
    <details open={open} className="group">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm text-gray-900 dark:text-zinc-100 [&::-webkit-details-marker]:hidden">
        <span
          aria-hidden
          className={`w-3 text-xs transition-transform group-open:rotate-90 ${MUTED}`}
        >
          ▸
        </span>
        {label}
        <span className={`text-xs ${MUTED}`}>{formatCount(n)}</span>
      </summary>
      {children}
    </details>
  );
}

/**
 * Each source's place for an address, behind one tap (the place shown is
 * `placeOf`'s, in what we know): what it names, its point and radius, and a map.
 */
function Places({ places }: { places: PlaceReport[] }) {
  return (
    <Disclosure label="each source" n={places.length}>
      <ol className="grid gap-3 pb-3 text-sm">
        {places.map((p, i) => {
          const point = p.lat !== null && p.lon !== null ? `${p.lat}, ${p.lon}` : null;
          const radius =
            p.radiusKm !== null ? `within ${Math.round(p.radiusKm)} km` : null;
          return (
            // By position: proxycheck may name two addresses.
            <li key={i}>
              <p className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium text-gray-900 dark:text-zinc-100">
                  {p.source}
                </span>
                {p.address && (
                  <span className={`wrap-anywhere text-xs ${MUTED}`}>{p.address}</span>
                )}
              </p>
              <p className={VALUE}>
                {joined([p.city, p.region, p.country, p.postal], ', ').toLowerCase()}
              </p>
              {(point || radius || p.osm) && (
                <p className={`flex flex-wrap items-center gap-x-2 text-[13px] ${MUTED}`}>
                  {(point || radius) && <span>{joined([point, radius])}</span>}
                  {p.osm && (
                    <a href={p.osm} rel="noreferrer" className={LINE_LINK}>
                      openstreetmap
                    </a>
                  )}
                </p>
              )}
            </li>
          );
        })}
      </ol>
      <p className={`pb-3 text-[13px] ${MUTED}`}>{PLACE_NOTE}</p>
    </Disclosure>
  );
}

/** Who holds each address, as the registry and reverse DNS say. */
function Owners({ owners }: { owners: OwnerReport[] }) {
  return (
    <ol className="grid gap-4 text-sm">
      {owners.map(({ ip, real, owner }) => (
        <li key={ip}>
          <p className="wrap-anywhere font-medium text-gray-900 dark:text-zinc-100">
            {ip}
            {real && <span className={`font-normal ${MUTED}`}> · real address</span>}
          </p>
          <Facts
            facts={[
              { term: 'organisation', words: owner.org },
              { term: 'network name', words: owner.netName },
              { term: 'range', words: owner.range },
              { term: 'country', words: owner.country },
              { term: 'hostname', words: owner.hostname },
            ].filter((f) => Boolean(f.words))}
          />
        </li>
      ))}
    </ol>
  );
}

/** A value and when it was seen: an address or a TLS fingerprint. */
function SeenList({
  rows,
  now,
  unit,
}: {
  rows: (AddressSeen | Ja4Seen)[];
  now: string;
  unit: string;
}) {
  return (
    <ol className="grid gap-2 text-sm">
      {rows.map((row) => {
        const [value, n] = 'ip' in row ? [row.ip, row.events] : [row.value, row.count];
        return (
          <li key={value}>
            <p className={VALUE}>{value}</p>
            <p className={`text-[13px] ${MUTED}`}>
              {`${spanWords(row.first, row.last, now)} · ${counted(n, unit)}`}
            </p>
          </li>
        );
      })}
    </ol>
  );
}

const WHY_WORDS: Record<LinkWhy, string> = {
  'fingerprint+address': 'same fingerprint and address',
  'fingerprint+line': 'same fingerprint and home or office line',
};

/** The browser fingerprint and the other ids it links to this visitor. */
function SamePerson({ detail, query }: { detail: VisitorDetail; query: string }) {
  const { fpId, fpConfidence } = detail.visitor.facts;
  return (
    <div className="grid gap-2 text-sm">
      {fpId && (
        <p className={VALUE}>
          {joined([fpId, fpConfidence && `confidence ${fpConfidence}`])}
        </p>
      )}
      {detail.sameAs.length > 0 && (
        <div>
          <h3 className={`text-sm ${MUTED}`}>probably also</h3>
          <ul>
            {detail.sameAs.map(({ id, name, why }) => (
              <li key={id} className="flex flex-wrap items-center gap-x-2">
                <Link
                  href={`/dashboard/analytics/visitors/${encodeURIComponent(id)}${query}`}
                  prefetch={false}
                  className={`text-gray-900 dark:text-zinc-100 ${LINE_LINK}`}
                >
                  {name}
                </Link>
                <span className={`text-[13px] ${MUTED}`}>{WHY_WORDS[why]}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

const GROUP_WORDS: Record<PropertyGroup, string> = {
  device: 'device',
  display: 'display',
  network: 'network',
  fingerprint: 'fingerprint',
  prefs: 'preferences',
  intl: 'language and region',
  arrival: 'arrival',
  other: 'other',
};

/** Every person property, a group at a time; only the device group open. */
function Properties({ groups }: { groups: [PropertyGroup, Property[]][] }) {
  return (
    <div className="divide-y divide-gray-100 dark:divide-zinc-800">
      {groups.map(([group, properties]) => (
        <Disclosure
          key={group}
          label={GROUP_WORDS[group]}
          n={properties.length}
          open={group === 'device'}
        >
          <dl className="grid gap-1 pb-3 text-[13px]">
            {properties.map(({ key, value }) => (
              <div key={key} className="flex flex-wrap gap-x-2">
                <dt className={`wrap-anywhere ${MUTED}`}>{key}</dt>
                <dd className={VALUE}>{value}</dd>
              </div>
            ))}
          </dl>
        </Disclosure>
      ))}
    </div>
  );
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
          {visit.webrtcIps.length > 0 && (
            <p className={`-mt-1 mb-2 wrap-anywhere text-[13px] ${MUTED}`}>
              {`webrtc saw ${visit.webrtcIps.join(', ')}`}
            </p>
          )}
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
  searchParams,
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
  const query = await searchParams;
  // The range picks the read the links come from; the page is all-time.
  const range = analyticsRangeSchema.parse(query.range);
  const me = includeMineSchema.parse(query.me) ? '&me=1' : '';

  let detail: VisitorDetail | null;
  let titles: Map<string, string>;
  try {
    [detail, titles] = await Promise.all([visitorDetail(env, id, range), pageTitles()]);
  } catch (err) {
    const why = err instanceof Error ? `${err.name}: ${err.message}` : 'unknown';
    console.error(`analytics: visitor failed (${why})`);
    return (
      <div data-wide>
        <h1 className={H1}>visitor</h1>
        <div className="mt-6">
          <Failed />
        </div>
      </div>
    );
  }
  if (!detail) notFound();
  const { visitor, now } = detail;
  const tag = visitor.kind === 'automated' ? 'automated' : tagOf(visitor);
  const groups = (
    Object.entries(detail.properties) as [PropertyGroup, Property[]][]
  ).filter(([, properties]) => properties.length > 0);
  const fingerprint = visitor.facts.fpId !== null || detail.sameAs.length > 0;

  return (
    <div data-wide>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h1 className={`min-w-0 break-words ${H1}`}>
          {visitorTitle(visitor, placeOf(visitor).countryCode)}
        </h1>
        {tag && <span className={tagClass(tag)}>{tag}</span>}
        {visitor.script === 'blocked' && (
          <span className={tagClass('blocked')}>blocked</span>
        )}
      </div>
      <p className={`mt-1 wrap-anywhere text-sm ${MUTED}`}>
        {`${detail.name} · ${visitor.id}`}
      </p>
      <div className="mt-6 grid grid-cols-1 items-start gap-4 lg:grid-cols-12">
        <div className="flex min-w-0 flex-col gap-4 lg:col-span-4">
          <Card title="what we know" span={12}>
            <Facts facts={factsOf(visitor, now)} />
          </Card>
          {detail.places.length > 0 && (
            <Card title="where the address points" span={12}>
              <Places places={detail.places} />
            </Card>
          )}
          {detail.owners.length > 0 && (
            <Card title="who owns the address" span={12}>
              <Owners owners={detail.owners} />
            </Card>
          )}
          {(detail.addresses.length > 0 || detail.ja4.length > 0) && (
            <Card title="addresses seen" span={12}>
              <SeenList rows={detail.addresses} now={now} unit="event" />
              {detail.ja4.length > 0 && (
                <>
                  <h3 className={H3}>tls fingerprints</h3>
                  <SeenList rows={detail.ja4} now={now} unit="page load" />
                </>
              )}
            </Card>
          )}
          {fingerprint && (
            <Card title="fingerprint" span={12}>
              <SamePerson detail={detail} query={`?range=${range}${me}`} />
            </Card>
          )}
          {groups.length > 0 && (
            <Card title="everything else known" span={12}>
              <Properties groups={groups} />
            </Card>
          )}
        </div>
        <Card title="their visits" span={8}>
          <Visits
            visits={detail.visits}
            titles={titles}
            now={now}
            replay={`${POSTHOG_APP_URL}/project/${env.projectId}/replay`}
          />
        </Card>
      </div>
    </div>
  );
}
