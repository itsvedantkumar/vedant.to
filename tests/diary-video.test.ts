// Covers lib/diary/video.ts: how a recording reaches the server, and
// readSealedParts (components/diary/sealed.ts): how the page reads it back. The server is
// a stand-in for the routes' answers (tests/diary-routes.test.ts proves the
// routes themselves); the sealing is the real lib/diary/crypto.mjs, so every
// stored part is opened back to the bytes it came from.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  DIARY_PROOF_HEADER,
  entryAad,
  importDataKey,
  newDataKeyBytes,
  open,
  openBytes,
  photoAad,
  sealBytes,
  videoAad,
} from '@/lib/diary/crypto.mjs';
import { readSealedParts } from '@/components/diary/sealed';
import { isoIn } from '@/lib/diary/day';
import { diaryEntryPlainSchema } from '@/lib/diary/schema';
import {
  RECORDER_TYPES,
  VIDEO_PART_PLAIN,
  pickRecorderType,
  saveTake,
  unsent,
  type Take,
} from '@/lib/diary/video';

const P = VIDEO_PART_PLAIN;
const SEALED_MAX = 4 * 1024 * 1024;
const PROOF = 'the-manage-proof';
const TZ = 'Asia/Kolkata';
const STARTED = Date.UTC(2026, 11, 12, 10, 0, 0);
const key = await importDataKey(newDataKeyBytes());

type Seen = {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: unknown;
  signal: AbortSignal | null;
};

type Stored = { iv: string; ct: string; a: number; files: string[] };

type Server = {
  send: typeof fetch;
  seen: Seen[];
  files: Map<string, Uint8Array>;
  entries: Map<string, Stored>;
  puts: () => Seen[];
  posts: () => Seen[];
};

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

/**
 * The diary's routes as the page sees them. `answer` may override any request
 * (by its place among all requests, 1-based); 'network' throws as fetch does.
 */
function server(
  answer?: (req: Seen, n: number) => Response | 'network' | undefined,
  room = { used: 0, max: 8 * 1024 ** 3 }
): Server {
  const seen: Seen[] = [];
  const files = new Map<string, Uint8Array>();
  const entries = new Map<string, Stored>();
  const send = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), 'https://diary.test');
    const req: Seen = {
      method: init?.method ?? 'GET',
      path: url.pathname,
      query: url.searchParams,
      headers: new Headers(init?.headers),
      body: init?.body ?? null,
      signal: init?.signal ?? null,
    };
    seen.push(req);
    const custom = answer?.(req, seen.length);
    if (custom === 'network') throw new TypeError('Failed to fetch');
    if (custom) return custom;
    if (req.path === '/api/diary/room') return json(room, 200);
    const file = /^\/api\/diary\/files\/([A-Za-z0-9_-]{16})$/.exec(req.path);
    if (file && req.method === 'PUT') {
      if (files.has(file[1])) return json({ error: 'exists' }, 409);
      files.set(file[1], req.body as Uint8Array);
      return json({ ok: true }, 201);
    }
    if (req.path === '/api/diary/entries' && req.method === 'POST') {
      const body = JSON.parse(String(req.body));
      if (entries.has(body.id)) return json({ error: 'exists' }, 409);
      if (body.files.some((id: string) => !files.has(id)))
        return json({ error: 'files expired' }, 409);
      entries.set(body.id, body);
      return json({ ok: true }, 201);
    }
    return json({ error: 'not found' }, 404);
  }) as typeof fetch;
  const puts = () => seen.filter((r) => r.method === 'PUT');
  const posts = () => seen.filter((r) => r.method === 'POST');
  return { send, seen, files, entries, puts, posts };
}

const idOf = (req: Seen) => req.path.split('/').pop()!;

function takeOf(size: number, withPoster = true): Take & { bytes: Uint8Array } {
  const bytes = new Uint8Array(randomBytes(size));
  return {
    bytes,
    blob: new Blob([bytes], { type: 'video/mp4' }),
    t: 'video/mp4',
    startedAt: STARTED,
    ms: 65_000,
    w: 1280,
    h: 720,
    poster: withPoster
      ? {
          blob: new Blob([new Uint8Array(randomBytes(3000))], { type: 'image/jpeg' }),
          w: 640,
          h: 360,
        }
      : null,
    sent: unsent(),
  };
}

/** The pauses saveTake asked for, taken at once. */
function pauses() {
  const asked: number[] = [];
  return { asked, pause: async (ms: number) => void asked.push(ms) };
}

async function save(take: Take, srv: Server, waits = pauses(), signal?: AbortSignal) {
  const progress: [number, number][] = [];
  const result = await saveTake(
    key,
    PROOF,
    take,
    TZ,
    (done, total) => progress.push([done, total]),
    { send: srv.send, pause: waits.pause, signal }
  );
  return { result, progress };
}

async function openEntry(srv: Server) {
  assert.equal(srv.entries.size, 1);
  const [[id, sealed]] = [...srv.entries];
  return {
    id,
    sealed,
    plain: diaryEntryPlainSchema.parse(JSON.parse(await open(key, sealed, entryAad(id)))),
  };
}

test('pickRecorderType asks for MP4 with AAC, then WebM, else nothing', () => {
  assert.equal(
    pickRecorderType(() => true),
    RECORDER_TYPES[0]
  );
  assert.equal(RECORDER_TYPES[0].mime, 'video/mp4;codecs=avc1.640028,mp4a.40.2');
  assert.equal(pickRecorderType((m) => m.startsWith('video/webm'))?.t, 'video/webm');
  assert.equal(
    pickRecorderType(() => false),
    null
  );
});

// WebKit writes an empty recording, with no error, when the frame is larger
// than the level named in the codec string allows (level 3.0 holds 720 × 576);
// a phone camera gives 720p or 1080p. Level 4.0 holds 1080p.
test('no recorder type names an H.264 level below 4.0', () => {
  for (const { mime } of RECORDER_TYPES)
    for (const [, level] of mime.matchAll(/avc1\.[0-9A-F]{4}([0-9A-F]{2})/gi))
      assert.ok(
        parseInt(level, 16) >= 0x28,
        `${mime} names level ${parseInt(level, 16) / 10}`
      );
});

for (const [size, sealed] of [
  [1, [29]],
  [P, [SEALED_MAX]],
  [P + 1, [SEALED_MAX, 29]],
  [3 * P, [SEALED_MAX, SEALED_MAX, SEALED_MAX]],
] as const) {
  test(`a ${size}-byte recording goes up as ${sealed.length} sealed part(s), each opening to its slice`, async () => {
    const take = takeOf(size, false);
    const srv = server();
    const { result } = await save(take, srv);
    assert.deepEqual(result, { ok: true });
    const puts = srv.puts();
    assert.deepEqual(
      puts.map((r) => (r.body as Uint8Array).byteLength),
      sealed
    );
    for (const [i, req] of puts.entries()) {
      const plain = await openBytes(
        key,
        req.body as Uint8Array<ArrayBuffer>,
        videoAad(idOf(req))
      );
      assert.deepEqual(plain, take.bytes.subarray(i * P, (i + 1) * P));
    }
  });
}

test('a recording longer than 40 parts is too big, and nothing is sent', async () => {
  const take = takeOf(1, false);
  take.blob = { size: 40 * P + 1, type: 'video/mp4' } as unknown as Blob;
  const srv = server();
  const { result } = await save(take, srv);
  assert.deepEqual(result, { ok: false, why: 'too-big' });
  assert.equal(srv.seen.length, 0);
});

test('the happy path: room, each part, the poster, then the sealed entry, all with the proof', async () => {
  const take = takeOf(P + 500);
  const srv = server();
  const { result, progress } = await save(take, srv);
  assert.deepEqual(result, { ok: true });

  assert.deepEqual(
    srv.seen.map((r) => `${r.method} ${r.path.replace(/[^/]{16}$/, '<id>')}?${r.query}`),
    [
      'GET /api/diary/room?',
      'PUT /api/diary/files/<id>?t=video%2Fmp4',
      'PUT /api/diary/files/<id>?t=video%2Fmp4',
      'PUT /api/diary/files/<id>?t=image%2Fjpeg&w=640&h=360',
      'POST /api/diary/entries?',
    ]
  );
  for (const req of [...srv.puts(), ...srv.posts()])
    assert.equal(req.headers.get(DIARY_PROOF_HEADER), PROOF);
  for (const req of srv.puts()) {
    assert.equal(req.headers.get('content-type'), 'application/octet-stream');
    assert.ok((req.body as Uint8Array).byteLength <= SEALED_MAX);
  }
  assert.equal(srv.posts()[0].headers.get('content-type'), 'application/json');

  const [p1, p2, poster] = srv.puts();
  const posterPlain = await openBytes(
    key,
    poster.body as Uint8Array<ArrayBuffer>,
    photoAad(idOf(poster))
  );
  assert.deepEqual(posterPlain, new Uint8Array(await take.poster!.blob.arrayBuffer()));

  const { sealed, plain } = await openEntry(srv);
  assert.equal(sealed.a, STARTED);
  assert.deepEqual(sealed.files, [idOf(p1), idOf(p2), idOf(poster)]);
  assert.deepEqual(plain, {
    v: 1,
    text: '',
    at: isoIn(STARTED, TZ),
    via: 'record',
    video: [
      {
        t: 'video/mp4',
        parts: [idOf(p1), idOf(p2)],
        ms: 65_000,
        w: 1280,
        h: 720,
        poster: { id: idOf(poster), t: 'image/jpeg', w: 640, h: 360 },
      },
    ],
  });
  assert.deepEqual(progress, [
    [1, 4],
    [2, 4],
    [3, 4],
    [4, 4],
  ]);
});

test('a part refused with a 503, or lost to the network, is sent again under a new id', async () => {
  const take = takeOf(2 * P, false);
  // Requests: 1 room, 2 part 1, 3 part 2 (503), 4 part 2 again (network), 5 part 2 a third time.
  const srv = server((_, n) =>
    n === 3 ? json({ error: 'x' }, 503) : n === 4 ? 'network' : undefined
  );
  const waits = pauses();
  const { result } = await save(take, srv, waits);
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(waits.asked, [1000, 3000]);
  const ids = srv.puts().map(idOf);
  assert.equal(new Set(ids).size, 4);
  const { plain } = await openEntry(srv);
  assert.deepEqual(plain.video![0].parts, [ids[0], ids[3]]);
  const last = srv.puts()[3];
  assert.deepEqual(
    await openBytes(key, last.body as Uint8Array<ArrayBuffer>, videoAad(ids[3])),
    take.bytes.subarray(P)
  );
});

test('after three failures it gives up, and the next try resumes at the part that failed', async () => {
  const take = takeOf(2 * P, false);
  const down = server((req, n) =>
    req.method === 'PUT' && n > 2 ? json({ error: 'x' }, 503) : undefined
  );
  const { result } = await save(take, down);
  assert.deepEqual(result, { ok: false, why: 'failed' });
  assert.equal(down.puts().length, 4);
  assert.deepEqual(take.sent.parts, [idOf(down.puts()[0])]);
  assert.equal(down.entries.size, 0);

  const up = server();
  // The part already stored is on the server the page talks to.
  up.files.set(take.sent.parts[0], down.files.get(take.sent.parts[0])!);
  const { result: again, progress } = await save(take, up);
  assert.deepEqual(again, { ok: true });
  assert.equal(up.puts().length, 1);
  const { plain } = await openEntry(up);
  assert.deepEqual(plain.video![0].parts, [take.sent.parts[0], idOf(up.puts()[0])]);
  assert.deepEqual(progress, [
    [2, 3],
    [3, 3],
  ]);
});

test('parts sent more than 50 minutes ago are sent again (the server purges them at 65)', async () => {
  const take = takeOf(2 * P, false);
  take.sent = {
    ...unsent(),
    parts: ['AAAAAAAAAAAAAAAA'],
    firstAt: Date.now() - 51 * 60_000,
  };
  const srv = server();
  const { result } = await save(take, srv);
  assert.deepEqual(result, { ok: true });
  assert.equal(srv.puts().length, 2);
  const { plain } = await openEntry(srv);
  assert.ok(!plain.video![0].parts.includes('AAAAAAAAAAAAAAAA'));
});

for (const [name, response, why] of [
  ['a session that ended (401)', () => json({ error: 'locked' }, 401), 'ended'],
  ['no room (409)', () => json({ error: 'no room' }, 409), 'full'],
  [
    'the daily budget (429)',
    () => json({ error: 'daily storage budget used up' }, 429),
    'budget',
  ],
] as const) {
  test(`a part refused for ${name} stops the save as ${why}, without retrying`, async () => {
    const take = takeOf(10, false);
    const srv = server((req) => (req.method === 'PUT' ? response() : undefined));
    const waits = pauses();
    const { result } = await save(take, srv, waits);
    assert.deepEqual(result, { ok: false, why });
    assert.equal(srv.puts().length, 1);
    assert.deepEqual(waits.asked, []);
    assert.equal(srv.posts().length, 0);
  });
}

test('a recording larger than the room left is full before anything is sent', async () => {
  const take = takeOf(1000, false);
  const srv = server(undefined, { used: 8 * 1024 ** 3 - 999, max: 8 * 1024 ** 3 });
  const { result } = await save(take, srv);
  assert.deepEqual(result, { ok: false, why: 'full' });
  assert.equal(srv.puts().length, 0);
});

test('a resumed save counts only the parts still to send against the room left', async () => {
  const take = takeOf(2 * P, false);
  take.sent = { ...unsent(), parts: ['AAAAAAAAAAAAAAAA'], firstAt: Date.now() };
  const srv = server(undefined, { used: 8 * 1024 ** 3 - (P + 100), max: 8 * 1024 ** 3 });
  srv.files.set('AAAAAAAAAAAAAAAA', new Uint8Array(1));
  const { result } = await save(take, srv);
  assert.deepEqual(result, { ok: true });
  assert.equal(srv.puts().length, 1);
});

test('a poster that keeps failing is left out; the video still saves', async () => {
  const take = takeOf(10);
  const srv = server((req) =>
    req.query.get('t') === 'image/jpeg' ? json({ error: 'x' }, 503) : undefined
  );
  const { result } = await save(take, srv);
  assert.deepEqual(result, { ok: true });
  const { sealed, plain } = await openEntry(srv);
  assert.equal(plain.video![0].poster, undefined);
  assert.equal(sealed.files.length, 1);
});

test('files expired: every part goes up again once, under new ids', async () => {
  const take = takeOf(P + 10);
  let expired = false;
  const srv = server((req) => {
    if (req.method === 'POST' && !expired) {
      expired = true;
      return json({ error: 'files expired' }, 409);
    }
  });
  const { result } = await save(take, srv);
  assert.deepEqual(result, { ok: true });
  assert.equal(srv.puts().length, 6);
  assert.equal(srv.posts().length, 2);
  const { sealed } = await openEntry(srv);
  assert.deepEqual(sealed.files, srv.puts().slice(3).map(idOf));
});

test('files expired twice is a failure', async () => {
  const take = takeOf(10, false);
  const srv = server((req) =>
    req.method === 'POST' ? json({ error: 'files expired' }, 409) : undefined
  );
  const { result } = await save(take, srv);
  assert.deepEqual(result, { ok: false, why: 'failed' });
  assert.equal(srv.posts().length, 2);
});

test('an entry post whose answer was lost, then "exists" on the retry, is saved', async () => {
  const take = takeOf(10, false);
  const srv = server();
  const inner = srv.send;
  let lost = false;
  srv.send = (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await inner(input, init);
    if (init?.method === 'POST' && !lost) {
      lost = true;
      return json({ error: 'gateway' }, 504);
    }
    return res;
  }) as typeof fetch;
  const { result } = await save(take, srv);
  assert.deepEqual(result, { ok: true });
  assert.equal(srv.posts().length, 2);
  assert.equal(srv.entries.size, 1);
});

test('a full diary or an ended session at the entry stops the save', async () => {
  for (const [res, why] of [
    [() => json({ error: 'diary full' }, 409), 'full'],
    [() => json({ error: 'locked' }, 401), 'ended'],
  ] as const) {
    const take = takeOf(10, false);
    const srv = server((req) => (req.method === 'POST' ? res() : undefined));
    const { result } = await save(take, srv);
    assert.deepEqual(result, { ok: false, why });
  }
});

test('two overlapping saves of one take send each part once and post one entry, in order', async () => {
  const take = takeOf(3 * P, false);
  const srv = server();
  const [a, b] = await Promise.all([save(take, srv), save(take, srv)]);
  assert.deepEqual(a.result, { ok: true });
  assert.deepEqual(b.result, { ok: true });
  const ids = srv.puts().map(idOf);
  assert.equal(ids.length, 3);
  assert.equal(srv.posts().length, 1);
  const { sealed, plain } = await openEntry(srv);
  assert.deepEqual(plain.video![0].parts, ids);
  assert.deepEqual(sealed.files, ids);
  for (const [i, id] of ids.entries()) {
    const body = srv.files.get(id) as Uint8Array<ArrayBuffer>;
    assert.deepEqual(
      await openBytes(key, body, videoAad(id)),
      take.bytes.subarray(i * P, (i + 1) * P)
    );
  }
});

test('an abort stops after the request in flight; a later save resumes without re-sending stored parts', async () => {
  const take = takeOf(3 * P, false);
  const stop = new AbortController();
  // Requests: 1 room, 2 part 1, 3 part 2 (the save is aborted while it is in flight).
  const down = server((_, n) => {
    if (n === 3) stop.abort();
    return undefined;
  });
  const { result } = await save(take, down, pauses(), stop.signal);
  assert.equal(result.ok, false);
  assert.equal(down.seen.length, 3, 'nothing is sent after the request in flight');
  for (const req of down.seen) assert.equal(req.signal, stop.signal);
  assert.equal(down.posts().length, 0);
  assert.deepEqual(take.sent.parts, down.puts().map(idOf));

  const up = server();
  for (const id of take.sent.parts) up.files.set(id, down.files.get(id)!);
  const { result: again } = await save(take, up);
  assert.deepEqual(again, { ok: true });
  assert.equal(up.puts().length, 1);
  const { plain } = await openEntry(up);
  assert.deepEqual(plain.video![0].parts, [...down.puts().map(idOf), idOf(up.puts()[0])]);
});

test('an abort during a retry wait stops the save before the next attempt', async () => {
  const take = takeOf(10, false);
  const stop = new AbortController();
  const srv = server((req) =>
    req.method === 'PUT' ? json({ error: 'x' }, 503) : undefined
  );
  const { result } = await save(
    take,
    srv,
    {
      asked: [],
      pause: async () => void stop.abort(),
    },
    stop.signal
  );
  assert.equal(result.ok, false);
  assert.equal(srv.puts().length, 1);
});

test('opening a video stops at the part in flight when it is aborted', async (t) => {
  const ids = ['AAAAAAAAAAAAAAAA', 'BBBBBBBBBBBBBBBB', 'CCCCCCCCCCCCCCCC'];
  const sealed = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const id of ids)
    sealed.set(id, await sealBytes(key, new Uint8Array(randomBytes(100)), videoAad(id)));
  const stop = new AbortController();
  const asked: { id: string; signal: AbortSignal | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const id = input.split('/').pop()!;
    asked.push({ id, signal: init?.signal ?? null });
    return new Response(sealed.get(id));
  });
  const progress: number[] = [];
  await assert.rejects(
    readSealedParts(
      key,
      ids,
      (id) => `/api/diary/video/${id}`,
      videoAad,
      'video/mp4',
      (done) => {
        progress.push(done);
        // The tile is closed once the first part has opened.
        if (done === 1) stop.abort();
      },
      stop.signal
    ),
    { name: 'AbortError' }
  );
  assert.deepEqual(asked, [{ id: ids[0], signal: stop.signal }]);
  assert.deepEqual(progress, [1]);
});
