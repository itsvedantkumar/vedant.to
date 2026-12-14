import Link from 'next/link';
import { formatDate } from '@/lib/date';
import { FOCUS_RING } from '@/lib/styles';

/**
 * One row of a dated list (home, /blog, /daily): the short date in a fixed
 * column, then the title or a preview. `truncate` cuts a preview to one line.
 */
export function ListRow({
  href,
  date,
  truncate = false,
  children,
}: {
  href: string;
  date: string;
  truncate?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      className={`flex flex-row items-baseline gap-4 group ${FOCUS_RING}`}
    >
      <span className="text-gray-500 dark:text-zinc-400 tabular-nums text-sm w-[100px] shrink-0">
        {formatDate(date, 'short')}
      </span>
      <span
        className={`text-gray-900 dark:text-zinc-100 group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors duration-150${truncate ? ' truncate min-w-0' : ''}`}
      >
        {children}
      </span>
    </Link>
  );
}
