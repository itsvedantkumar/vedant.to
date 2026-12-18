# Style guide

How the site looks, written down from what it already does. New screens follow it; a change
to it is a change to this file first.

## Scope

- The public site (`app/(site)`, plus `app/not-found.tsx` and the error pages), the sign-in
  pages (`app/auth/keystatic`), the diary (`app/diary`, `components/diary`) and the admin
  dashboard (`app/dashboard`, `components/dashboard`). The
  Keystatic admin under `/keystatic` is styled by the CMS, not by this guide.
- Enforced by `STYLE_GUARDS` in `eslint.config.mjs` (part of `npm run check`, so a stray class
  blocks the push and the Vercel build) and by `tests/ui-contrast.test.ts` (link contrast).
- The rules are linted rather than held in class-string constants: a lint rule checks every
  class string for free, while constants for every colour pair would be a second vocabulary.

## Page

- Background `bg-white dark:bg-zinc-950`, text `text-gray-900 dark:text-zinc-200`, set once per
  layout (`app/(site)/layout.tsx`, `app/auth/keystatic/layout.tsx`, `app/diary/layout.tsx`).
- Dark mode follows the system (`prefers-color-scheme`); there is no toggle.
- One column: `max-w-[60ch]` on the site, `max-w-[40ch]` on sign-in pages, `p-8` around both.
  The diary uses `max-w-[60ch] px-6`. Two screens are wide: the diary's recorder and the
  analytics dashboard (`max-w-6xl`, a page opts in with `data-wide`, see `app/dashboard/layout.tsx`).
- Inter, with `antialiased tracking-tight` on `<body>` (`app/layout.tsx`).

## Colour

Contrast is WCAG 2, on white / on zinc-950 (`#09090b`).

| Role                                                | Light                        | Dark                         | Contrast    |
| --------------------------------------------------- | ---------------------------- | ---------------------------- | ----------- |
| Default text                                        | `gray-900`                   | `zinc-200`                   | 17.7 / 15.7 |
| Titles, names                                       | `gray-900`                   | `zinc-100`                   | 17.7 / 18.1 |
| Body copy                                           | `gray-800`                   | `zinc-300`                   | 14.7 / 13.5 |
| Muted: dates, meta, nav, empty states, placeholders | `gray-500`                   | `zinc-400`                   | 4.8 / 7.8   |
| Accent                                              | `blue-600`, hover `blue-700` | `blue-400`, hover `blue-300` | 5.2 / 7.8   |
| Error                                               | `red-600`                    | `red-400`                    | 4.8 / 7.2   |
| Up, on charts                                       | `green-700`                  | `green-400`                  | 5.0 / 11    |
| Lines                                               | `border-gray-200`            | `border-zinc-800`            |             |
| Hairlines (row and nav dividers)                    | `border-gray-100`            | `border-zinc-800`            |             |

- Grey is `gray-*` on light and `zinc-*` on dark; no other grey (`neutral`, `slate`, `stone`).
- Readable text is never lighter than `gray-500` on light or darker than `zinc-400` on dark.
  A page's lead line may use `gray-600` (7.6).
- `blue-500` is not used: it is under 4.5:1 on white.
- The palette the site ships is pinned in `app/globals.css` (`@theme`).

## Type

- `h1`: `font-medium text-2xl tracking-tight`, one per page.
- `h2`: `font-medium text-gray-800 dark:text-zinc-200`.
- Running text `leading-relaxed`; meta `text-sm`; fine print `text-xs`.
- `font-medium` is the emphasis weight.
- Dates are `tabular-nums`.

## Links and controls

- Links inside a sentence use `TEXT_LINK` (`lib/styles.ts`): underlined, `blue-600` on light,
  `zinc-400` on dark.
- Standalone links (nav, footer, back links) are muted and turn the accent on hover.
- Dated lists (home, `/blog`, `/daily`) render `ListRow` (`components/list-row.tsx`); the row is
  never copied into a page.
- Quiet buttons are muted with `hover:text-gray-900 dark:hover:text-zinc-100`.
- The outlined button is `border border-gray-200 dark:border-zinc-800 rounded-lg`.
- Inputs are transparent with the line colour, `focus:border-gray-400
dark:focus:border-zinc-600`, and always labelled (`<label>` or `aria-label`).
- Every control and standalone link carries `FOCUS_RING` (`lib/styles.ts`).
- Colour changes use `transition-colors`.
- Diary buttons are the four constants in `components/diary/timeline.tsx`: `QUIET_BUTTON`,
  `BOX_BUTTON`, `INLINE_ACTION`, `DANGER_ACTION`.

## States

- Empty: one muted sentence (`No entries yet.`).
- Error: one sentence in the error colour; after an action it carries `role="alert"`.
- Interface text is lowercase on the sign-in pages, `/whisper`, the 404 and the diary.

## Exceptions

- Redacted strips on `/sidequests` (`.redacted-*` in `app/globals.css`).
- Code blocks: always dark (`pre` in `app/globals.css`).
- The 404's hidden hint: decoration, `aria-hidden` and `select-none`, so the contrast floor
  does not apply.
- Photo and video overlays in the diary are always dark (`bg-black/*`, `text-white`).
- The diary's day heading is the one `font-semibold`.

## Charts

- Used by the analytics dashboard (`components/dashboard/analytics/`). Drawn as SVG by the site;
  axis labels are HTML text.
- One accent per chart: series differ by opacity, the previous period is grey
  (`gray-400` / `zinc-500`) and dashed, visits that left the site are grey. Grid lines are the
  hairline colour (`gray-100` / `zinc-800`).
- A change against the previous period is `green-700` / `green-400` (5.0 / 11) with ▲ when up,
  the error colour with ▼ when down, so colour is never the only signal.
- Cards are `rounded-lg` with the line colour; one column on a phone.
