// Shown at once while the visitors list asks PostHog: the heading and a card of
// pulsing rows about the rows' height.
export default function VisitorsLoading() {
  return (
    <div data-wide>
      <div className="flex min-h-11 items-center">
        <h1 className="font-medium text-2xl tracking-tight">visitors</h1>
      </div>
      <div
        role="status"
        className="mt-6 grid gap-3.5 rounded-lg border border-gray-200 p-4 dark:border-zinc-800"
      >
        <span className="sr-only">loading the visitors…</span>
        {Array.from({ length: 5 }, (_, i) => (
          <div
            key={i}
            aria-hidden
            className="h-14 animate-pulse rounded-md bg-gray-100 dark:bg-zinc-900"
          />
        ))}
      </div>
    </div>
  );
}
