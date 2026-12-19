// What the page script tells the server about its reader (app/api/seen/route.ts):
// once per page load a hello with the public addresses WebRTC found, and each
// time the reader does more than before (stays 30 s or opens a second page,
// then clicks), that level. The server labels the visitor from these
// (lib/visitors/stamp.ts) and each report relabels them, so every report
// carries all that is known: the hello's addresses ride on each later level
// (without them the server would write the hiding network back over the real
// one behind a VPN), and reports go one at a time, each after the last is
// answered, so a slow report cannot land after a newer one. The highest level
// sent is kept in localStorage, so a level goes once per browser, not once per
// page. Pure, with no posthog import, so tests can load it without a browser.

/** Staying (30 s, a second page) or a click; a click outranks staying. */
export type Level = 's' | 'c';

/** The slice of localStorage the reporter needs. */
export type ReportStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

export type Reporter = {
  /** Sends the addresses (four at most) and the level known so far; once a page load. */
  hello(ips: readonly string[]): void;
  /** Sends `level`, with the hello's addresses, when it is higher than any sent before. */
  note(level: Level): void;
};

const KEY = 'vd';

/** The most addresses `/api/seen` accepts in one report. */
const MAX_IPS = 4;

const RANK: Record<'' | Level, number> = { '': 0, s: 1, c: 2 };

/**
 * A reporter that hands each report's JSON body to `send`, one at a time: a
 * report asked for while one is unanswered waits for that one to settle
 * (either way), and all that wait go as one, with what is known by then.
 * `storage` may be null or throw (blocked storage): levels are then
 * remembered for this page load only.
 */
export function createReporter(opts: {
  send(body: string): Promise<unknown>;
  storage: ReportStorage | null;
}): Reporter {
  let sent: '' | Level = '';
  try {
    const stored = opts.storage?.getItem(KEY);
    if (stored === 's' || stored === 'c') sent = stored;
  } catch {
    // Storage blocked: nothing was kept.
  }
  let ips: readonly string[] = [];
  let hailed = false;
  let busy = false;
  let due = false;
  const flush = (): void => {
    if (busy || !due) return;
    due = false;
    busy = true;
    const settled = () => {
      busy = false;
      flush();
    };
    opts
      .send(
        JSON.stringify({
          ...(ips.length ? { ips } : {}),
          ...(sent ? { did: sent } : {}),
        })
      )
      .then(settled, settled);
  };
  return {
    hello(found) {
      if (hailed) return;
      hailed = true;
      ips = found.slice(0, MAX_IPS);
      due = true;
      flush();
    },
    note(level) {
      if (RANK[level] <= RANK[sent]) return;
      sent = level;
      try {
        opts.storage?.setItem(KEY, level);
      } catch {
        // Storage blocked or full: the level is sent again on a later page.
      }
      due = true;
      flush();
    },
  };
}

/**
 * What the page's own events say the reader did, as a handler for each
 * event's name: a click (`$autocapture`) is clicking; the second page view of
 * this page load, or an id restored from a stored copy (`vid_restored`: the
 * browser had been here before), is staying. The caller passes only events of
 * tracked pages.
 */
export function watchEvents(reporter: Pick<Reporter, 'note'>): (event: string) => void {
  let pageviews = 0;
  return (event) => {
    if (event === '$autocapture') reporter.note('c');
    else if (event === 'vid_restored') reporter.note('s');
    else if (event === '$pageview' && ++pageviews === 2) reporter.note('s');
  };
}

/** The slice of `document` afterVisible needs. */
export type VisibleDocument = {
  visibilityState: string;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
};

/**
 * Calls `run` once, after the page has been visible for `ms` in all. Time in
 * a background tab does not count.
 */
export function afterVisible(doc: VisibleDocument, ms: number, run: () => void): void {
  let left = ms;
  let since: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = () => {
    doc.removeEventListener('visibilitychange', changed);
    run();
  };
  const start = () => {
    since = Date.now();
    timer = setTimeout(done, left);
  };
  const changed = () => {
    if (doc.visibilityState === 'visible') {
      if (since === null) start();
    } else if (since !== null) {
      clearTimeout(timer);
      left -= Date.now() - since;
      since = null;
    }
  };
  doc.addEventListener('visibilitychange', changed);
  if (doc.visibilityState === 'visible') start();
}
