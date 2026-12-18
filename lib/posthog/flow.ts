// The flow chart's geometry, from the visits' first pages (lib/posthog/query.ts
// `mapFlow`): which sources and pages get their own node, how tall each is, and
// the bands between them as SVG paths. Pure; the chart component only draws it.
import { titleOf } from '@/lib/dashboard/page-titles';
import { formatCount } from '@/lib/posthog/format';
import type { FlowRow } from '@/lib/posthog/query';

export type FlowNode = {
  column: number;
  label: string;
  kind: 'named' | 'other' | 'left';
  visits: number;
  x: number;
  y: number;
  height: number;
};
export type FlowBand = { d: string; left: boolean; title: string };
export type FlowChart = {
  width: number;
  height: number;
  headings: { x: number; text: string }[];
  nodes: FlowNode[];
  bands: FlowBand[];
};

/** `chars`: how many characters of label, space and count fit in the gutter. */
const SHAPES = {
  wide: { columns: 4, width: 1000, height: 400, gutter: 150, gap: 14, chars: 19 },
  narrow: { columns: 3, width: 340, height: 380, gutter: 96, gap: 12, chars: 13 },
};
const HEADINGS = ['came from', 'first page', 'second page', 'third page'];
const NODE_WIDTH = 8;
const HEADER = 34;
/** Named nodes per column; with `other` and `left the site`, at most six, so five gaps. */
const KEEP = 4;
const LEFT = 'left the site';

/** Column 0 is the source, columns 1 to 3 the visit's pages; null is a visit that left. */
const keyAt = (row: FlowRow, column: number): string | null =>
  column === 0 ? row.source : row.pages[column - 1];

const KIND_ORDER = { named: 0, other: 1, left: 2 };

export function layoutFlow(
  rows: FlowRow[],
  titles: Map<string, string>,
  shape: 'wide' | 'narrow'
): FlowChart | null {
  if (rows.length === 0) return null;
  const { columns, width, height, gutter, gap } = SHAPES[shape];

  // Per column, the keys with the most visits keep their name.
  const kept = Array.from({ length: columns }, (_, column) => {
    const visits = new Map<string, number>();
    for (const row of rows) {
      const key = keyAt(row, column);
      if (key !== null) visits.set(key, (visits.get(key) ?? 0) + row.visits);
    }
    return new Set(
      [...visits]
        .sort((a, b) => b[1] - a[1])
        .slice(0, KEEP)
        .map(([key]) => key)
    );
  });

  const nodes = new Map<string, FlowNode>();
  const nodeAt = (row: FlowRow, column: number): FlowNode => {
    const key = keyAt(row, column);
    let kind: FlowNode['kind'] = 'named';
    let label: string;
    if (key === null) {
      kind = 'left';
      label = LEFT;
    } else if (kept[column].has(key)) {
      label = column === 0 ? key : titleOf(titles, key);
    } else {
      kind = 'other';
      label = column === 0 ? 'other sources' : 'other pages';
    }
    // `n` + key for a named node cannot collide with `left` or `other`.
    const id = `${column}:${kind === 'named' ? `n${key}` : kind}`;
    let node = nodes.get(id);
    if (!node) {
      node = { column, label, kind, visits: 0, x: 0, y: 0, height: 0 };
      nodes.set(id, node);
    }
    return node;
  };

  // Every row runs 0 → 1 → 2; only a row with a second page goes on to 3.
  type Link = { from: FlowNode; to: FlowNode; visits: number };
  const links = new Map<FlowNode, Map<FlowNode, Link>>();
  let total = 0;
  for (const row of rows) {
    total += row.visits;
    const last = row.pages[1] === null ? 2 : columns - 1;
    let from = nodeAt(row, 0);
    from.visits += row.visits;
    for (let column = 1; column <= last; column++) {
      const to = nodeAt(row, column);
      to.visits += row.visits;
      const out = links.get(from) ?? new Map<FlowNode, Link>();
      const link = out.get(to) ?? { from, to, visits: 0 };
      link.visits += row.visits;
      out.set(to, link);
      links.set(from, out);
      from = to;
    }
  }

  const k = (height - HEADER - gap * 5) / total;
  const step = (width - gutter - NODE_WIDTH) / (columns - 1);
  const placed: FlowNode[] = [];
  for (let column = 0; column < columns; column++) {
    let y = HEADER;
    const stack = [...nodes.values()]
      .filter((n) => n.column === column)
      .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.visits - a.visits);
    for (const node of stack) {
      node.x = column * step;
      node.y = y;
      node.height = Math.max(node.visits * k, 2);
      y += node.height + gap;
      placed.push(node);
    }
  }

  // Bands stack down each source's right edge and each target's left edge.
  const outUsed = new Map<FlowNode, number>();
  const inUsed = new Map<FlowNode, number>();
  const bands = [...links.values()]
    .flatMap((out) => [...out.values()])
    .sort(
      (a, b) => a.from.column - b.from.column || a.from.y - b.from.y || a.to.y - b.to.y
    )
    .map(({ from, to, visits }): FlowBand => {
      const h = visits * k;
      const x0 = from.x + NODE_WIDTH;
      const x1 = to.x;
      const y0 = from.y + (outUsed.get(from) ?? 0);
      const y1 = to.y + (inUsed.get(to) ?? 0);
      outUsed.set(from, (outUsed.get(from) ?? 0) + h);
      inUsed.set(to, (inUsed.get(to) ?? 0) + h);
      const mx = (x0 + x1) / 2;
      const [X0, X1, MX, Y0, Y1, H0, H1] = [x0, x1, mx, y0, y1, y0 + h, y1 + h].map(
        round
      );
      return {
        d: `M ${X0},${Y0} C ${MX},${Y0} ${MX},${Y1} ${X1},${Y1} L ${X1},${H1} C ${MX},${H1} ${MX},${H0} ${X0},${H0} Z`,
        left: to.kind === 'left',
        title: `${from.label} → ${to.label}: ${visits} ${visits === 1 ? 'visit' : 'visits'}`,
      };
    });

  return {
    width,
    height,
    headings: HEADINGS.slice(0, columns).map((text, column) => ({
      x: column * step,
      text,
    })),
    nodes: placed,
    bands,
  };
}

const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });

/**
 * A node's label and visit count, the title cut with `…` so both fit the
 * gutter. Counted in characters as drawn: a struck-through letter is a letter
 * and a combining mark, and is never split.
 */
export function nodeLabel(
  label: string,
  visits: number,
  shape: 'wide' | 'narrow'
): { title: string; count: string } {
  const count = formatCount(visits);
  const room = SHAPES[shape].chars - 1 - count.length;
  const chars = Array.from(GRAPHEMES.segment(label), (s) => s.segment);
  if (chars.length <= room) return { title: label, count };
  return {
    title: `${chars
      .slice(0, room - 1)
      .join('')
      .trimEnd()}…`,
    count,
  };
}

/** Path coordinates to two decimals: enough for any screen, and short. */
const round = (n: number): number => Math.round(n * 100) / 100;

/** The visits' most common journeys as the SQL sorted them: source, page titles, then `left` when the exit is known. */
export function topJourneys(
  rows: FlowRow[],
  titles: Map<string, string>,
  count = 5
): { steps: string[]; visits: number }[] {
  return rows.slice(0, count).map(({ source, pages, visits }) => {
    const steps = [source];
    for (const page of pages) if (page !== null) steps.push(titleOf(titles, page));
    if (pages[1] === null || pages[2] === null) steps.push('left');
    return { steps, visits };
  });
}
