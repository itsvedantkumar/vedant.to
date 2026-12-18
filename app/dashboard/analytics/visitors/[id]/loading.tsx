// Shown at once while a visitor's page asks PostHog: the two cards at their
// real spans and about their real heights.
export default function VisitorLoading() {
  return (
    <div data-wide>
      <div className="flex min-h-11 items-center">
        <h1 className="font-medium text-2xl tracking-tight">visitor</h1>
      </div>
      <div role="status" className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-12">
        <span className="sr-only">loading the visitor…</span>
        {['h-80 lg:col-span-4', 'h-96 lg:col-span-8'].map((card) => (
          <div
            key={card}
            aria-hidden
            className={`animate-pulse rounded-lg bg-gray-100 dark:bg-zinc-900 ${card}`}
          />
        ))}
      </div>
    </div>
  );
}
