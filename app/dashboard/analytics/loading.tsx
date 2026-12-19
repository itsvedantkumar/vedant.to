// Shown at once while the analytics page checks the session: the left-out
// line's place and the thirteen cards at their real spans and about their real
// heights, the same placeholders the page streams its cards into, so the grid
// does not jump in.
import {
  CARD_ORDER,
  CardSkeleton,
  LinesSkeleton,
} from '@/components/dashboard/analytics/skeleton';

export default function AnalyticsLoading() {
  return (
    <div data-wide>
      <div className="flex min-h-11 items-center">
        <h1 className="font-medium text-2xl tracking-tight">analytics</h1>
      </div>
      <LinesSkeleton />
      <div role="status" className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-12">
        <span className="sr-only">loading the numbers…</span>
        {CARD_ORDER.map((size, i) => (
          <CardSkeleton key={i} size={size} />
        ))}
      </div>
    </div>
  );
}
