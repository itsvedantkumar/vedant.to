// The time beside an audio file on the diary page (components/diary/audio.tsx).
// The browser's numbers come in as they are: a duration it cannot know is
// Infinity or NaN, and those must never reach the screen.

/** Seconds as "m:ss", or "h:mm:ss" from one hour; anything not a real time is "0:00". */
export function clock(seconds: number): string {
  const s = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** A duration worth showing: finite and above zero. */
const known = (duration: number | null): duration is number =>
  duration !== null && Number.isFinite(duration) && duration > 0;

/**
 * What the row says: the total before it starts, "elapsed / total" while it
 * plays or once it has moved past 0, and the elapsed time alone when the
 * total is unknown.
 */
export function playerTime(
  elapsed: number,
  duration: number | null,
  playing: boolean
): string {
  if (!known(duration)) return clock(elapsed);
  const at = Math.min(elapsed, duration);
  return playing || at > 0 ? `${clock(at)} / ${clock(duration)}` : clock(duration);
}

/** The slider's position in words, for screen readers: "1:01 of 2:05". */
export function sliderTime(elapsed: number, duration: number): string {
  return `${clock(Math.min(elapsed, duration))} of ${clock(duration)}`;
}
