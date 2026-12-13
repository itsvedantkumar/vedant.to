// Covers the pure halves of components/diary/stream.ts: which moment of a
// video is not yet buffered, and which part probably holds it. The player
// itself runs against real browsers in tests/e2e/diary.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  guessPart,
  pickPart,
  stepBack,
  uncovered,
  type Learned,
} from '@/components/diary/stream';

test('uncovered: nothing buffered is uncovered from the start', () => {
  assert.equal(uncovered([], 0, 30), 0);
  assert.equal(uncovered([], 7.5, 30), 7.5);
});

test('uncovered: a window inside one range is covered', () => {
  assert.equal(uncovered([[0, 12]], 2, 8), null);
  assert.equal(uncovered([[0, 12]], 2, 12), null);
  assert.equal(
    uncovered(
      [
        [0, 4],
        [20, 30],
      ],
      21,
      30
    ),
    null
  );
});

test('uncovered: ranges 0.2 s apart count as one, so does a 0.2 s gap ahead of the start', () => {
  assert.equal(
    uncovered(
      [
        [0, 5],
        [5.2, 10],
      ],
      4,
      9
    ),
    null
  );
  assert.equal(uncovered([[0.2, 10]], 0, 9), null);
});

test('uncovered: a 0.5 s gap is found, and so is the end of what is buffered', () => {
  assert.equal(
    uncovered(
      [
        [0, 5],
        [5.5, 10],
      ],
      4,
      9
    ),
    5
  );
  assert.equal(uncovered([[0, 5]], 4, 9), 5);
  // The end is not joined: the file's last 0.2 s may still be in its last part.
  assert.equal(uncovered([[0, 9.8]], 4, 10), 9.8);
  assert.equal(
    uncovered(
      [
        [0, 5],
        [8, 10],
      ],
      6,
      9
    ),
    6
  );
  assert.equal(
    uncovered(
      [
        [0, 5],
        [8, 10],
      ],
      2,
      30
    ),
    5
  );
});

test('guessPart: proportional to the time, clamped to the last part', () => {
  assert.equal(guessPart(0, 60, 6), 0);
  assert.equal(guessPart(9.99, 60, 6), 0);
  assert.equal(guessPart(10, 60, 6), 1);
  assert.equal(guessPart(54, 60, 6), 5);
  assert.equal(guessPart(60, 60, 6), 5);
  assert.equal(guessPart(75, 60, 6), 5);
  assert.equal(guessPart(3, 60, 1), 0);
});

test('guessPart: an unknown length guesses the first part', () => {
  assert.equal(guessPart(42, 0, 6), 0);
});

/**
 * A recording `seconds` long with a keyframe, and so a fragment, every 2 s,
 * whose bytes per second follow `rate(t)`, cut into `parts` equal parts: the
 * byte offset and time of every fragment, where each part starts, and what
 * the player learns of each part once it reads it.
 */
function recording(seconds: number, rate: (t: number) => number, parts: number) {
  const frags: { t: number; at: number }[] = [];
  let at = 2000;
  for (let t = 0; t < seconds; t += 2) {
    frags.push({ t, at });
    at += rate(t) * 2;
  }
  const size = at;
  const step = Math.ceil(size / parts);
  const partAt = Array.from({ length: parts + 1 }, (_, i) => Math.min(size, i * step));
  const truth: Learned = { off: [0], start: [0] };
  for (let i = 1; i < parts; i++) {
    const f = frags.find((x) => x.at >= partAt[i] && x.at < partAt[i + 1]);
    truth.off[i] = f ? f.at - partAt[i] : -1;
    truth.start[i] = f ? f.t : NaN;
  }
  return { seconds, frags, size, partAt, truth };
}

/**
 * Plays `rec` from its start to its end the way openStream's loader does:
 * each turn takes the first moment not buffered within 30 s of the
 * playhead, reads the part pickPart and stepBack choose (and the one after
 * it, ahead), appends it, and the playhead moves a second whenever nothing
 * is missing. A fragment is buffered once a run of appended bytes holds all
 * of it. `seekTo`, when given, is where the playhead jumps once the first
 * part shows. Returns how many parts were read over the network (the
 * player keeps the 3 opened last).
 */
function playThrough(rec: ReturnType<typeof recording>, seekTo?: number): number {
  const parts = rec.partAt.length - 1;
  const learned: Learned = { off: [], start: [] };
  const kept: number[] = [];
  let reads = 0;
  const read = (i: number) => {
    const at = kept.indexOf(i);
    if (at >= 0) kept.splice(at, 1);
    else {
      reads++;
      learned.off[i] = rec.truth.off[i];
      learned.start[i] = rec.truth.start[i];
    }
    kept.push(i);
    if (kept.length > 3) kept.shift();
  };
  const runs: [number, number][] = [];
  const buffered = () => {
    const out: [number, number][] = [];
    rec.frags.forEach((f, i) => {
      const end = rec.frags[i + 1]?.at ?? rec.size;
      if (!runs.some(([from, to]) => from <= f.at && end <= to)) return;
      const until = rec.frags[i + 1]?.t ?? rec.seconds;
      const last = out.at(-1);
      if (last && last[1] === f.t) last[1] = until;
      else out.push([f.t, until]);
    });
    return out;
  };
  let cursor = 0;
  let runFrom = 0;
  let fileEnd: number | null = null;
  const append = (k: number) => {
    if (k === cursor && runs.length) runs.at(-1)![1] = rec.partAt[k + 1];
    else runs.push([rec.partAt[k] + learned.off[k], rec.partAt[k + 1]]);
    cursor = k + 1;
    if (learned.off[k] >= 0) runFrom = learned.start[k];
    if (k === parts - 1) fileEnd = rec.seconds;
  };
  read(0);
  append(0);
  let now = seekTo ?? 0;
  for (let turns = 0; now < rec.seconds; turns++) {
    assert.ok(turns < 10_000, 'the loader never got to the end');
    const r = buffered();
    const to = fileEnd === null ? now + 30 : Math.min(now + 30, fileEnd);
    const t = uncovered(r, now, to);
    if (t === null) {
      now++;
      continue;
    }
    const edge = r.find(([s, e]) => s - 0.3 <= runFrom && runFrom < e)?.[1] ?? null;
    const want = { now, t, seconds: rec.seconds, parts, cursor, runFrom, edge };
    const pick = pickPart(want, learned);
    let k = pick.k;
    read(k);
    for (let next; (next = stepBack(k, pick.floor, pick.by, learned)) !== k;)
      read((k = next));
    if (k + 1 < parts) read(k + 1);
    append(k);
  }
  return reads;
}

// Bytes per second over a 5-minute recording: a recorder at a set bitrate
// still writes fewer bytes for a still, quiet scene than for a busy one.
const shapes: [string, (t: number) => number][] = [
  ['a steady bitrate', () => 500_000],
  ['a quiet first minute', (t) => (t < 60 ? 125_000 : 500_000)],
  ['a bitrate rising all the way', (t) => 100_000 + t * 2000],
  ['a busy first minute', (t) => (t < 60 ? 500_000 : 125_000)],
];

for (const [shape, rate] of shapes)
  test(`playing a 37-part recording with ${shape} through reads each part once`, () => {
    assert.equal(playThrough(recording(300, rate, 37)), 37);
  });

test('a seek to 0.9 and playing on from there reads only the parts it needs, each once', () => {
  const rec = recording(300, shapes[1][1], 37);
  // Part 0, then the parts from the one holding 270 s to the end.
  const from = rec.truth.start.findLastIndex((s) => s <= 270);
  assert.equal(playThrough(rec, 270), 1 + 37 - from);
});

test('stepBack skips a part already read whose first fragment starts after the moment', () => {
  const learned: Learned = {
    off: [0, 10, 10, 10, 10, 10],
    start: [0, 8, 16, 24, 32, 40],
  };
  // Part 5 starts at 40, part 4 (read before) at 32: neither holds 20 s; part 3 is not read yet.
  delete learned.off[3];
  delete learned.start[3];
  assert.equal(stepBack(5, 0, 20, learned), 3);
  // A known part with no fragment of its own is skipped too; the floor stops it.
  learned.off[3] = -1;
  learned.start[3] = NaN;
  assert.equal(stepBack(5, 0, 20, learned), 2);
  assert.equal(stepBack(5, 4, 20, learned), 4);
  // The part read fills the moment: it is the one.
  assert.equal(stepBack(2, 0, 20, learned), 2);
});
