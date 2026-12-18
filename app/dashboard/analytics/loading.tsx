// Shown at once while the analytics page asks PostHog: the thirteen cards at
// their real spans and about their real heights, so the grid does not jump in.
const CARDS = [
  'h-[372px] lg:col-span-8',
  'h-[372px] lg:col-span-4',
  'h-48 lg:col-span-3',
  'h-48 lg:col-span-3',
  'h-48 lg:col-span-3',
  'h-48 lg:col-span-3',
  'h-80 lg:col-span-4',
  'h-80 lg:col-span-4',
  'h-80 lg:col-span-4',
  'h-80 lg:col-span-4',
  'h-80 lg:col-span-8',
  'h-[560px] lg:col-span-12',
  'h-32 lg:col-span-12',
];

export default function AnalyticsLoading() {
  return (
    <div data-wide>
      <div className="flex min-h-11 items-center">
        <h1 className="font-medium text-2xl tracking-tight">analytics</h1>
      </div>
      <div role="status" className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-12">
        <span className="sr-only">loading the numbers…</span>
        {CARDS.map((card, i) => (
          <div
            key={i}
            aria-hidden
            className={`animate-pulse rounded-lg bg-gray-100 dark:bg-zinc-900 ${card}`}
          />
        ))}
      </div>
    </div>
  );
}
