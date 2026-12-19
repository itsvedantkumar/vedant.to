// Placeholders at the analytics cards' real spans and about their real heights,
// so nothing jumps when the numbers land: the route's loading screen shows all
// of them at once, the page one per card while that card's answer is on its way.

const PULSE = 'animate-pulse rounded-lg bg-gray-100 dark:bg-zinc-900';

/** Each card's column span from `lg` and about its height, by card. */
const SIZES = {
  overview: 'h-[372px] lg:col-span-8',
  live: 'h-[372px] lg:col-span-4',
  group: 'h-48 lg:col-span-3',
  latest: 'h-80 lg:col-span-4',
  sources: 'h-80 lg:col-span-4',
  pages: 'h-80 lg:col-span-4',
  tech: 'h-80 lg:col-span-4',
  places: 'h-80 lg:col-span-8',
  flow: 'h-[560px] lg:col-span-12',
  problems: 'h-32 lg:col-span-12',
};

export type CardSize = keyof typeof SIZES;

/** The thirteen cards in the page's order. */
export const CARD_ORDER: CardSize[] = [
  'overview',
  'live',
  'group',
  'group',
  'group',
  'group',
  'latest',
  'sources',
  'pages',
  'tech',
  'places',
  'flow',
  'problems',
];

export function CardSkeleton({ size }: { size: CardSize }) {
  return <div aria-hidden className={`${PULSE} ${SIZES[size]}`} />;
}

/**
 * The left-out line's place under the range picker, held while the visitors
 * read is on its way (see `ReadLines` in ./report).
 */
export function LinesSkeleton() {
  return (
    <div aria-hidden className="mt-5">
      <div className="mt-1 mb-1 flex h-11 items-center">
        <div className={`h-3 w-64 max-w-full ${PULSE}`} />
      </div>
    </div>
  );
}
