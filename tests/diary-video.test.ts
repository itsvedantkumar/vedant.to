// Covers lib/diary/video.ts: how a recording reaches the server, and
// readSealedParts (components/diary/sealed.ts): how the page reads it back. The server is
// a stand-in for the routes' answers (tests/diary-routes.test.ts proves the
// routes themselves); the sealing is the real lib/diary/crypto.mjs, so every
// stored part is opened back to the bytes it came from.
import { test, type TestContext } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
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
import { readSealed, readSealedBytes, readSealedParts } from '@/components/diary/sealed';
import { isoIn } from '@/lib/diary/day';
import { diaryEntryPlainSchema } from '@/lib/diary/schema';
import {
  EMPTY_RECORDING_MS,
  RECORDER_TYPES,
  RECORD_PARTS_MAX,
  VIDEO_PART_PLAIN,
  recorderTypes,
  saveTake,
  startRecorder,
  unsent,
  videoBits,
  type RecorderLike,
  type RecorderType,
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
  origin: string;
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
  /** Slots handed out and not dropped: id → the sealed length signed into the link. */
  slotted: Map<string, number>;
  entries: Map<string, Stored>;
  /** Every request carrying a file's bytes: to storage, or through the old route. */
  puts: () => Seen[];
  /** Slot requests: POST /api/diary/files/<id>. */
  slots: () => Seen[];
  /** Writes through a slot's link, straight to storage. */
  stores: () => Seen[];
  /** Uploads through the old route: PUT /api/diary/files/<id>?…. */
  legacy: () => Seen[];
  deletes: () => Seen[];
  /** Entry posts: POST /api/diary/entries. */
  posts: () => Seen[];
};

/** The storage origin the stand-in's slots link to. */
const BUCKET = 'https://bucket.test';

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

/**
 * The diary's routes as the page sees them, and the storage its slots link
 * to: a link writes only its own id, once, exactly the length its slot
 * named, with the headers the slot gave. `answer` may override any request
 * (by its place among all requests, 1-based); 'network' throws as fetch does.
 * `slots: false` is a server from before slots: POST on a file answers 404.
 */
function server(
  answer?: (req: Seen, n: number) => Response | 'network' | undefined,
  room = { used: 0, max: 8 * 1024 ** 3 },
  { slots = true } = {}
): Server {
  const seen: Seen[] = [];
  const files = new Map<string, Uint8Array>();
  const slotted = new Map<string, number>();
  const entries = new Map<string, Stored>();
  const send = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), 'https://diary.test');
    const req: Seen = {
      method: init?.method ?? 'GET',
      origin: url.origin,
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
    if (req.origin === BUCKET) {
      const id = idOf(req);
      const body = req.body as Uint8Array;
      if (
        req.method !== 'PUT' ||
        !req.query.has('X-Amz-Signature') ||
        slotted.get(id) !== body.byteLength ||
        req.headers.get('content-type') !== 'application/octet-stream' ||
        req.headers.get('if-none-match') !== '*'
      )
        return new Response('SignatureDoesNotMatch', { status: 403 });
      if (files.has(id)) return new Response('PreconditionFailed', { status: 412 });
      files.set(id, body);
      return new Response(null, { status: 200 });
    }
    if (req.path === '/api/diary/room') return json(room, 200);
    const file = /^\/api\/diary\/files\/([A-Za-z0-9_-]{16})$/.exec(req.path);
    if (file && req.method === 'PUT') {
      if (files.has(file[1]) || slotted.has(file[1]))
        return json({ error: 'exists' }, 409);
      files.set(file[1], req.body as Uint8Array);
      return json({ ok: true }, 201);
    }
    if (file && req.method === 'POST' && slots) {
      if (files.has(file[1]) || slotted.has(file[1]))
        return json({ error: 'exists' }, 409);
      const { b } = JSON.parse(String(req.body));
      slotted.set(file[1], b);
      return json(
        {
          url: `${BUCKET}/diary-bucket/diary/photos/${file[1]}?X-Amz-Signature=sig`,
          headers: { 'Content-Type': 'application/octet-stream', 'If-None-Match': '*' },
        },
        201
      );
    }
    if (file && req.method === 'DELETE' && slots) {
      const claimed = [...entries.values()].some((e) => e.files.includes(file[1]));
      if (!claimed) {
        slotted.delete(file[1]);
        files.delete(file[1]);
      }
      return new Response(null, { status: 204 });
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
  const onFiles = (r: Seen) =>
    r.origin === 'https://diary.test' && r.path.startsWith('/api/diary/files/');
  return {
    send,
    seen,
    files,
    slotted,
    entries,
    puts: () => seen.filter((r) => r.method === 'PUT'),
    slots: () => seen.filter((r) => r.method === 'POST' && onFiles(r)),
    stores: () => seen.filter((r) => r.method === 'PUT' && r.origin === BUCKET),
    legacy: () => seen.filter((r) => r.method === 'PUT' && onFiles(r)),
    deletes: () => seen.filter((r) => r.method === 'DELETE'),
    posts: () => seen.filter((r) => r.path === '/api/diary/entries'),
  };
}

/** A slot request: POST /api/diary/files/<id>. */
const isSlot = (req: Seen) =>
  req.method === 'POST' && req.path.startsWith('/api/diary/files/');

/** What a slot request asked for: `{ t, w?, h?, b }`. */
const slotBody = (req: Seen): Record<string, unknown> => JSON.parse(String(req.body));

/** A request as one line, ids as `<id>`, storage as `<bucket>`. */
const line = (r: Seen) =>
  `${r.method} ${r.origin === BUCKET ? '<bucket>' : ''}${r.path.replace(/[^/]{16}$/, '<id>')}?${r.query}`;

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

const [HEVC, H264, WEBM] = RECORDER_TYPES;
const all = () => true;

test('recorderTypes prefers HEVC, then H.264 High, then WebM, each with AAC or Opus', () => {
  assert.deepEqual(
    RECORDER_TYPES.map((r) => [r.mime, r.t, r.plays]),
    [
      [
        'video/mp4;codecs=hvc1.1.6.L120.B0,mp4a.40.2',
        'video/mp4',
        'video/mp4; codecs="hvc1.1.6.L120.B0"',
      ],
      [
        'video/mp4;codecs=avc1.640028,mp4a.40.2',
        'video/mp4',
        'video/mp4; codecs="avc1.640028"',
      ],
      ['video/webm;codecs=vp8,opus', 'video/webm', 'video/webm; codecs="vp8"'],
    ]
  );
  assert.deepEqual(recorderTypes(all, all, 0), [HEVC, H264, WEBM]);
});

test('recorderTypes keeps a type only when it both records and plays back', () => {
  // HEVC that records but cannot be played back here is left out.
  assert.deepEqual(
    recorderTypes(all, (p) => !p.includes('hvc1'), 0),
    [H264, WEBM]
  );
  // Recording support is asked with the recorder's string, playback with `plays`.
  const asked: string[] = [];
  recorderTypes(
    (m) => (asked.push(m), m.startsWith('video/webm')),
    (p) => (asked.push(p), true),
    0
  );
  assert.deepEqual(asked, [HEVC.mime, H264.mime, WEBM.mime, WEBM.plays]);
  assert.deepEqual(
    recorderTypes((m) => m.startsWith('video/webm'), all, 0),
    [WEBM]
  );
  assert.deepEqual(
    recorderTypes(() => false, all, 0),
    []
  );
  assert.deepEqual(
    recorderTypes(all, () => false, 0),
    []
  );
});

// WebKit records nothing, with no error, when the frame is larger than the
// codec string's level holds: a camera that answers above 1080p must not get
// an MP4 type.
test('recorderTypes drops a type whose level cannot hold the frame', () => {
  assert.deepEqual(recorderTypes(all, all, 1920 * 1080), [HEVC, H264, WEBM]);
  assert.deepEqual(recorderTypes(all, all, 1080 * 1920), [HEVC, H264, WEBM]);
  assert.deepEqual(recorderTypes(all, all, 2048 * 1080), [HEVC, WEBM]);
  assert.deepEqual(recorderTypes(all, all, 1920 * 1440), [WEBM]);
  assert.deepEqual(recorderTypes(all, all, 3840 * 2160), [WEBM]);
});

for (const [type, name, bits] of [
  [HEVC, 'HEVC', [4_000_000, 4_000_000, 2_500_000, 1_500_000]],
  [H264, 'H.264', [6_000_000, 6_000_000, 3_750_000, 2_250_000]],
  [WEBM, 'WebM', [6_000_000, 6_000_000, 3_750_000, 2_250_000]],
] as const)
  test(`videoBits for ${name} at 1920×1080, 1080×1920, 1280×720 and 640×480`, () => {
    assert.deepEqual(
      [
        [1920, 1080],
        [1080, 1920],
        [1280, 720],
        [640, 480],
      ].map(([w, h]) => videoBits(type, w, h)),
      bits
    );
  });

// WebKit writes an empty recording, with no error, when the frame is larger
// than the level named in the codec string allows (level 3.0 holds 720 × 576);
// a phone camera gives 720p or 1080p. Level 4.0 holds 1080p.
test('no recorder type names an H.264 level below 4.0', () => {
  assert.ok(RECORDER_TYPES.some(({ mime }) => mime.includes('avc1.')));
  for (const { mime } of RECORDER_TYPES)
    for (const [, level] of mime.matchAll(/avc1\.[0-9A-F]{4}([0-9A-F]{2})/gi))
      assert.ok(
        parseInt(level, 16) >= 0x28,
        `${mime} names level ${parseInt(level, 16) / 10}`
      );
});

test("each MP4 type's largest frame is its level's: H.264 4.0 and HEVC 4.0", () => {
  // H.264 Table A-1: level 4.0 MaxFS 8 192 macroblocks of 16 × 16.
  assert.equal(H264.maxPixels, 8192 * 256);
  // H.265 Table A.8: level 4 MaxLumaPs 2 228 224.
  assert.equal(HEVC.maxPixels, 2_228_224);
  assert.equal(WEBM.maxPixels, Infinity);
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

test('a recording longer than 80 parts is too big, and nothing is sent', async () => {
  assert.equal(RECORD_PARTS_MAX, 80);
  const take = takeOf(1, false);
  take.blob = { size: 80 * P + 1, type: 'video/mp4' } as unknown as Blob;
  const srv = server();
  const { result } = await save(take, srv);
  assert.deepEqual(result, { ok: false, why: 'too-big' });
  assert.equal(srv.seen.length, 0);
});

test('a recording of 80 parts is not too big: it goes on to ask for room', async () => {
  const take = takeOf(1, false);
  take.blob = { size: 80 * P, type: 'video/mp4' } as unknown as Blob;
  const srv = server(undefined, { used: 0, max: 0 });
  const { result } = await save(take, srv);
  assert.deepEqual(result, { ok: false, why: 'full' });
  assert.deepEqual(
    srv.seen.map((r) => r.path),
    ['/api/diary/room']
  );
});

/**
 * MediaRecorder as startRecorder drives it; the test hands over chunks with
 * give(). stop() ends it the way a browser does: a last chunk, then 'stop'.
 */
class FakeRecorder extends EventTarget implements RecorderLike {
  state: RecordingState = 'inactive';
  slice: number | undefined;
  type: RecorderType;
  constructor(type: RecorderType) {
    super();
    this.type = type;
  }
  start(timeslice?: number) {
    this.state = 'recording';
    this.slice = timeslice;
  }
  stop() {
    if (this.state === 'inactive') return;
    this.state = 'inactive';
    queueMicrotask(() => {
      this.give(0);
      this.dispatchEvent(new Event('stop'));
    });
  }
  give(bytes: number) {
    this.dispatchEvent(
      Object.assign(new Event('dataavailable'), {
        data: new Blob([new Uint8Array(bytes)]),
      })
    );
  }
}

/** startRecorder over `types`, recording what it reported. `refuse` makes `make` throw. */
function recordWith(types: readonly RecorderType[], refuse = new Set<RecorderType>()) {
  const made: FakeRecorder[] = [];
  const log: string[] = [];
  const chunks: Blob[] = [];
  startRecorder(
    types,
    (type) => {
      if (refuse.has(type)) throw new DOMException('no', 'NotSupportedError');
      const rec = new FakeRecorder(type);
      made.push(rec);
      return rec;
    },
    {
      started: (rec, type) => {
        assert.equal(rec.type, type);
        assert.equal(rec.state, 'recording');
        log.push(`started ${type.t}`);
      },
      data: (chunk) => {
        chunks.push(chunk);
        log.push(`data ${chunk.size}`);
      },
      stopped: (type) => log.push(`stopped ${type.t}`),
      none: () => log.push('none'),
    }
  );
  return { made, log, chunks };
}

test('startRecorder keeps a recorder that hands over bytes, and reports its stop once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { made, log } = recordWith([HEVC, WEBM]);
  assert.equal(made.length, 1);
  assert.equal(made[0].slice, 1000);
  made[0].give(0);
  made[0].give(500);
  t.mock.timers.tick(EMPTY_RECORDING_MS * 2);
  assert.equal(made.length, 1, 'no second recorder');
  assert.equal(made[0].state, 'recording');
  made[0].give(700);
  made[0].stop();
  await settle();
  assert.deepEqual(log, [
    'started video/mp4',
    'data 500',
    'data 700',
    'stopped video/mp4',
  ]);
});

test('startRecorder stops a recorder that gave nothing in 3 s, drops it, and starts the next type', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { made, log, chunks } = recordWith([HEVC, H264, WEBM]);
  made[0].give(0);
  t.mock.timers.tick(EMPTY_RECORDING_MS - 1);
  assert.equal(made.length, 1, 'still waiting');
  t.mock.timers.tick(1);
  assert.equal(made[0].state, 'inactive', 'the silent one is stopped');
  assert.equal(made.length, 2);
  assert.equal(made[1].type, H264);
  // Whatever the dropped recorder hands over late is not part of the take,
  // and its stop finishes nothing.
  made[0].give(900);
  await settle();
  made[1].give(400);
  made[1].stop();
  await settle();
  assert.deepEqual(log, [
    'started video/mp4',
    'started video/mp4',
    'data 400',
    'stopped video/mp4',
  ]);
  assert.equal(chunks.length, 1);
});

test('startRecorder walks the whole list, skipping types that throw, then says none', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { made, log } = recordWith([HEVC, H264, WEBM], new Set([H264]));
  t.mock.timers.tick(EMPTY_RECORDING_MS);
  assert.deepEqual(
    made.map((r) => r.type),
    [HEVC, WEBM]
  );
  t.mock.timers.tick(EMPTY_RECORDING_MS);
  await settle();
  assert.deepEqual(
    made.map((r) => r.state),
    ['inactive', 'inactive']
  );
  assert.deepEqual(log, ['started video/mp4', 'started video/webm', 'none']);
});

test('startRecorder says none at once when no type is given or none starts', () => {
  assert.deepEqual(recordWith([]).log, ['none']);
  assert.deepEqual(recordWith([HEVC], new Set([HEVC])).log, ['none']);
});

test('a take stopped before 3 s with nothing in it is not restarted', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { made, log } = recordWith([HEVC, WEBM]);
  t.mock.timers.tick(1000);
  made[0].stop();
  await settle();
  t.mock.timers.tick(EMPTY_RECORDING_MS);
  assert.equal(made.length, 1);
  assert.deepEqual(log, ['started video/mp4', 'stopped video/mp4']);
});

test('the happy path: room, a slot then a write to storage for each part and the poster, then the sealed entry', async () => {
  const take = takeOf(P + 500);
  const srv = server();
  const { result, progress } = await save(take, srv);
  assert.deepEqual(result, { ok: true });

  assert.deepEqual(srv.seen.map(line), [
    'GET /api/diary/room?',
    'POST /api/diary/files/<id>?',
    'PUT <bucket>/diary-bucket/diary/photos/<id>?X-Amz-Signature=sig',
    'POST /api/diary/files/<id>?',
    'PUT <bucket>/diary-bucket/diary/photos/<id>?X-Amz-Signature=sig',
    'POST /api/diary/files/<id>?',
    'PUT <bucket>/diary-bucket/diary/photos/<id>?X-Amz-Signature=sig',
    'POST /api/diary/entries?',
  ]);
  const slots = srv.slots();
  const stores = srv.stores();
  assert.deepEqual(slots.map(idOf), stores.map(idOf));
  assert.deepEqual(
    slots.map(slotBody),
    stores.map((req, i) => ({
      ...(i < 2 ? { t: 'video/mp4' } : { t: 'image/jpeg', w: 640, h: 360 }),
      b: (req.body as Uint8Array).byteLength,
    }))
  );
  // The server's routes get JSON only; the proof never leaves for storage.
  for (const req of srv.seen.filter((r) => r.origin !== BUCKET))
    assert.ok(req.body === null || typeof req.body === 'string', line(req));
  for (const req of [...slots, ...srv.posts()]) {
    assert.equal(req.headers.get(DIARY_PROOF_HEADER), PROOF);
    assert.equal(req.headers.get('content-type'), 'application/json');
  }
  for (const req of stores) {
    assert.equal(req.headers.get(DIARY_PROOF_HEADER), null);
    assert.ok((req.body as Uint8Array).byteLength <= SEALED_MAX);
  }

  const [p1, p2, poster] = stores;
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

for (const slots of [true, false]) {
  test(`a part refused with a 503, or lost to the network, is sent again under a new id (${slots ? 'slots' : 'old route'})`, async () => {
    const take = takeOf(2 * P, false);
    // Slots: 1 room, 2 slot 1, 3 write 1, 4 slot 2 (503), 5 slot 2 again (network), 6 slot 2 a third time.
    // Old route: 1 room, 2 slot (404), 3 part 1, 4 part 2 (503), 5 part 2 again (network), 6 part 2 a third time.
    const srv = server(
      (_, n) => (n === 4 ? json({ error: 'x' }, 503) : n === 5 ? 'network' : undefined),
      undefined,
      { slots }
    );
    const waits = pauses();
    const { result } = await save(take, srv, waits);
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(waits.asked, [1000, 3000]);
    const tried = slots ? srv.slots() : srv.legacy();
    const ids = tried.map(idOf);
    assert.equal(new Set(ids).size, 4);
    const { plain } = await openEntry(srv);
    assert.deepEqual(plain.video![0].parts, [ids[0], ids[3]]);
    const last = srv.puts().at(-1)!;
    assert.equal(idOf(last), ids[3]);
    assert.deepEqual(
      await openBytes(key, last.body as Uint8Array<ArrayBuffer>, videoAad(ids[3])),
      take.bytes.subarray(P)
    );
  });
}

test('after three failures it gives up, and the next try resumes at the part that failed', async () => {
  const take = takeOf(2 * P, false);
  // 1 room, 2 slot 1, 3 write 1, then every slot refused.
  const down = server((req, n) =>
    isSlot(req) && n > 3 ? json({ error: 'x' }, 503) : undefined
  );
  const { result } = await save(take, down);
  assert.deepEqual(result, { ok: false, why: 'failed' });
  assert.equal(down.slots().length, 4);
  assert.equal(down.puts().length, 1);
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
  ['a taken id (409 exists)', () => json({ error: 'exists' }, 409), 'failed'],
] as const) {
  for (const slots of [true, false]) {
    test(`a part refused for ${name} stops the save as ${why}, without retrying (${slots ? 'slots' : 'old route'})`, async () => {
      const take = takeOf(10, false);
      const srv = server(
        (req) => ((slots ? isSlot(req) : req.method === 'PUT') ? response() : undefined),
        undefined,
        { slots }
      );
      const waits = pauses();
      const { result } = await save(take, srv, waits);
      assert.deepEqual(result, { ok: false, why });
      assert.equal(srv.slots().length, 1);
      assert.equal(srv.puts().length, slots ? 0 : 1);
      assert.deepEqual(srv.deletes(), []);
      assert.deepEqual(waits.asked, []);
      assert.equal(srv.posts().length, 0);
    });
  }
}

for (const [name, fail] of [
  ['refuses', () => new Response('SignatureDoesNotMatch', { status: 403 })],
  ['cannot be reached', () => 'network' as const],
] as const) {
  test(`storage that ${name} on the first write drops that slot, and the part and the rest go up through the old route at once`, async () => {
    const take = takeOf(P + 500);
    let failed = false;
    const srv = server((req) => {
      if (req.origin !== BUCKET || failed) return undefined;
      failed = true;
      return fail();
    });
    const waits = pauses();
    const { result, progress } = await save(take, srv, waits);
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(srv.seen.map(line), [
      'GET /api/diary/room?',
      'POST /api/diary/files/<id>?',
      'PUT <bucket>/diary-bucket/diary/photos/<id>?X-Amz-Signature=sig',
      'DELETE /api/diary/files/<id>?',
      'PUT /api/diary/files/<id>?t=video%2Fmp4',
      'PUT /api/diary/files/<id>?t=video%2Fmp4',
      'PUT /api/diary/files/<id>?t=image%2Fjpeg&w=640&h=360',
      'POST /api/diary/entries?',
    ]);
    assert.deepEqual(waits.asked, []);
    const [slot] = srv.slots();
    const [dropped] = srv.deletes();
    assert.equal(idOf(dropped), idOf(slot));
    assert.equal(dropped.headers.get(DIARY_PROOF_HEADER), PROOF);
    assert.equal(srv.slotted.has(idOf(slot)), false);

    const [p1, p2, poster] = srv.legacy();
    assert.notEqual(idOf(p1), idOf(slot));
    assert.deepEqual(
      await openBytes(key, p1.body as Uint8Array<ArrayBuffer>, videoAad(idOf(p1))),
      take.bytes.subarray(0, P)
    );
    const { sealed, plain } = await openEntry(srv);
    assert.deepEqual(sealed.files, [idOf(p1), idOf(p2), idOf(poster)]);
    assert.deepEqual(plain.video![0].parts, [idOf(p1), idOf(p2)]);
    assert.deepEqual(progress, [
      [1, 4],
      [2, 4],
      [3, 4],
      [4, 4],
    ]);
  });
}

for (const status of [404, 405]) {
  test(`a server without slots (POST answers ${status}) takes the whole save through the old route`, async () => {
    const take = takeOf(P + 500);
    const srv = server((req) =>
      isSlot(req) ? json({ error: 'not found' }, status) : undefined
    );
    const waits = pauses();
    const { result } = await save(take, srv, waits);
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(srv.seen.map(line), [
      'GET /api/diary/room?',
      'POST /api/diary/files/<id>?',
      'PUT /api/diary/files/<id>?t=video%2Fmp4',
      'PUT /api/diary/files/<id>?t=video%2Fmp4',
      'PUT /api/diary/files/<id>?t=image%2Fjpeg&w=640&h=360',
      'POST /api/diary/entries?',
    ]);
    assert.deepEqual(waits.asked, []);
    const { sealed } = await openEntry(srv);
    assert.deepEqual(sealed.files, srv.legacy().map(idOf));
  });
}

test('the old route, once taken, stays for the rest of the save: files expired sends everything again through it', async () => {
  const take = takeOf(10, false);
  let failed = false;
  let expired = false;
  const srv = server((req) => {
    if (req.origin === BUCKET && !failed) {
      failed = true;
      return new Response(null, { status: 403 });
    }
    if (req.path === '/api/diary/entries' && !expired) {
      expired = true;
      return json({ error: 'files expired' }, 409);
    }
  });
  const { result } = await save(take, srv);
  assert.deepEqual(result, { ok: true });
  assert.equal(srv.slots().length, 1);
  assert.equal(srv.stores().length, 1);
  assert.equal(srv.legacy().length, 2);
  const { sealed } = await openEntry(srv);
  assert.deepEqual(sealed.files, [idOf(srv.legacy()[1])]);
});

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
    isSlot(req) && slotBody(req).t === 'image/jpeg'
      ? json({ error: 'x' }, 503)
      : undefined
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
    if (req.path === '/api/diary/entries' && !expired) {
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
    req.path === '/api/diary/entries' ? json({ error: 'files expired' }, 409) : undefined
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
    if (String(input) === '/api/diary/entries' && !lost) {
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
    const srv = server((req) => (req.path === '/api/diary/entries' ? res() : undefined));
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
  // Requests: 1 room, 2 slot 1, 3 write 1, 4 slot 2, 5 write 2 (the save is aborted while it is in flight).
  const down = server((_, n) => {
    if (n === 5) stop.abort();
    return undefined;
  });
  const { result } = await save(take, down, pauses(), stop.signal);
  assert.equal(result.ok, false);
  assert.equal(down.seen.length, 5, 'nothing is sent after the request in flight');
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
  const srv = server((req) => (isSlot(req) ? json({ error: 'x' }, 503) : undefined));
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
  assert.equal(srv.slots().length, 1);
  assert.equal(srv.puts().length, 0);
});

test('a slot answered after an abort is not written to', async () => {
  const take = takeOf(10, false);
  const stop = new AbortController();
  const srv = server((req) => {
    if (isSlot(req)) stop.abort();
    return undefined;
  });
  const { result } = await save(take, srv, pauses(), stop.signal);
  assert.equal(result.ok, false);
  assert.deepEqual(srv.seen.map(line), [
    'GET /api/diary/room?',
    'POST /api/diary/files/<id>?',
  ]);
  assert.deepEqual(take.sent.parts, []);
});

test('a write to storage aborted in flight drops no slot and takes no other route; the next save sends the part', async () => {
  const take = takeOf(10, false);
  const stop = new AbortController();
  const down = server((req) => {
    if (req.origin !== BUCKET) return undefined;
    stop.abort();
    throw new DOMException('This operation was aborted', 'AbortError');
  });
  const { result } = await save(take, down, pauses(), stop.signal);
  assert.equal(result.ok, false);
  assert.deepEqual(down.seen.map(line), [
    'GET /api/diary/room?',
    'POST /api/diary/files/<id>?',
    'PUT <bucket>/diary-bucket/diary/photos/<id>?X-Amz-Signature=sig',
  ]);
  assert.deepEqual(take.sent.parts, []);

  const up = server();
  const { result: again } = await save(take, up);
  assert.deepEqual(again, { ok: true });
  assert.equal(up.stores().length, 1);
  assert.deepEqual(take.sent.parts, [idOf(up.stores()[0])]);
});

/** Six video parts of 100 random bytes, sealed as the page stores them; their ids and plain bytes. */
async function sealedParts(n = 6) {
  const ids = Array.from({ length: n }, (_, i) => String.fromCharCode(65 + i).repeat(16));
  const plain = ids.map(() => new Uint8Array(randomBytes(100)));
  const sealed = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const [i, id] of ids.entries())
    sealed.set(id, await sealBytes(key, plain[i], videoAad(id)));
  return { ids, plain, sealed };
}

/** The links route giving no read links, so every file is read through its route. */
const NO_LINKS = '/api/diary/files?';
const noLinks = () => Response.json({ links: {}, ttl: 300 });

/**
 * A stand-in for the video route (no read links): each request waits until
 * `answer(id)` is called for it, and fails with the abort when its signal
 * aborts; `asked` lists them in order, `most` how many were open at once.
 */
function heldRoute(t: TestContext) {
  const asked: { path: string; signal: AbortSignal | null }[] = [];
  const held = new Map<string, PromiseWithResolvers<(res: Response) => void>>();
  const slot = (id: string) => {
    let s = held.get(id);
    if (!s) held.set(id, (s = Promise.withResolvers()));
    return s;
  };
  let open = 0;
  let most = 0;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    if (input.startsWith(NO_LINKS)) return noLinks();
    asked.push({ path: input, signal: init?.signal ?? null });
    open++;
    most = Math.max(most, open);
    const { promise, resolve, reject } = Promise.withResolvers<Response>();
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    slot(input.split('/').pop()!).resolve(resolve);
    try {
      return await promise;
    } finally {
      open--;
    }
  });
  return {
    asked,
    most: () => most,
    /** Waits for the request for `id`, then answers it with `res`. */
    answer: async (id: string, res: Response) => (await slot(id).promise)(res),
  };
}

test('opening a video reads at most 4 parts at once and joins them in order', async (t) => {
  const { ids, plain, sealed } = await sealedParts();
  const route = heldRoute(t);
  const progress: number[] = [];
  const opened = readSealedParts(key, ids, 'video/mp4', (done, total) => {
    assert.equal(total, ids.length);
    progress.push(done);
  });
  // The fourth part answers first: the file is still joined in part order.
  for (const i of [3, 0, 2, 1, 5, 4])
    await route.answer(ids[i], new Response(sealed.get(ids[i])));
  const blob = await opened;
  assert.ok(blob instanceof Blob);
  assert.equal(blob.type, 'video/mp4');
  assert.deepEqual(
    new Uint8Array(await blob.arrayBuffer()),
    new Uint8Array(Buffer.concat(plain))
  );
  assert.equal(route.most(), 4);
  assert.deepEqual(
    route.asked.map((a) => a.path),
    ids.map((id) => `/api/diary/video/${id}`)
  );
  assert.deepEqual(progress, [1, 2, 3, 4, 5, 6]);
});

test('opening a video asks for no part after it is aborted, and stops those in flight', async (t) => {
  const { ids, sealed } = await sealedParts();
  const route = heldRoute(t);
  const stop = new AbortController();
  const progress: number[] = [];
  const opened = readSealedParts(
    key,
    ids,
    'video/mp4',
    (done) => {
      progress.push(done);
      // The tile is closed once the first part has opened.
      if (done === 1) stop.abort();
    },
    stop.signal
  );
  await route.answer(ids[0], new Response(sealed.get(ids[0])));
  // Settled means settled: no read of it is left to ask for a part later.
  await assert.rejects(opened, { name: 'AbortError' });
  assert.deepEqual(
    route.asked.map((a) => a.path),
    ids.slice(0, 4).map((id) => `/api/diary/video/${id}`)
  );
  assert.ok(route.asked.every((a) => a.signal?.aborted));
  assert.deepEqual(progress, [1]);
});

test('opening a video answers ended when the session is gone, and asks for nothing more', async (t) => {
  const { ids } = await sealedParts();
  const route = heldRoute(t);
  const opened = readSealedParts(key, ids, 'video/mp4', () => {});
  await route.answer(ids[1], new Response('{"error":"unauthorized"}', { status: 401 }));
  assert.equal(await opened, 'ended');
  assert.equal(route.asked.length, 4);
  assert.ok(route.asked.every((a) => a.signal?.aborted));
});

test('opening a video fails when a part fails, and stops the others', async (t) => {
  const { ids } = await sealedParts();
  const route = heldRoute(t);
  const opened = readSealedParts(key, ids, 'video/mp4', () => {});
  await route.answer(ids[2], new Response('{"error":"e2e"}', { status: 503 }));
  await assert.rejects(opened, { message: '503' });
  assert.equal(route.asked.length, 4);
  assert.ok(route.asked.every((a) => a.signal?.aborted));
});

test('opening a video reads only the parts it was not handed already opened', async (t) => {
  const { ids, plain, sealed } = await sealedParts();
  const route = heldRoute(t);
  const progress: number[] = [];
  const opened = readSealedParts(
    key,
    ids,
    'video/mp4',
    (done) => progress.push(done),
    undefined,
    new Map([[0, new Blob([plain[0]])]])
  );
  for (const id of ids.slice(1)) await route.answer(id, new Response(sealed.get(id)));
  assert.deepEqual(
    route.asked.map((a) => a.path),
    ids.slice(1).map((id) => `/api/diary/video/${id}`)
  );
  const blob = await opened;
  assert.ok(blob instanceof Blob);
  assert.deepEqual(
    new Uint8Array(await blob.arrayBuffer()),
    new Uint8Array(Buffer.concat(plain))
  );
  assert.deepEqual(progress, [2, 3, 4, 5, 6]);
});

test('opening a video keeps each part as a Blob as it opens, not as its bytes', async (t) => {
  const { ids, plain, sealed } = await sealedParts();
  const route = heldRoute(t);
  const RealBlob = globalThis.Blob;
  /** What every Blob made while the video opens was made from. */
  const madeFrom: BlobPart[][] = [];
  class SeenBlob extends RealBlob {
    constructor(parts: BlobPart[] = [], options?: BlobPropertyBag) {
      super(parts, options);
      madeFrom.push(parts);
    }
  }
  globalThis.Blob = SeenBlob;
  t.after(() => (globalThis.Blob = RealBlob));
  const opened = readSealedParts(key, ids, 'video/mp4', () => {});
  for (const id of ids) await route.answer(id, new Response(sealed.get(id)));
  const blob = await opened;
  globalThis.Blob = RealBlob;
  assert.ok(blob instanceof RealBlob);
  assert.deepEqual(
    new Uint8Array(await blob.arrayBuffer()),
    new Uint8Array(Buffer.concat(plain))
  );
  // The file is joined from one Blob per part: no part's opened bytes are
  // held until the last part opens, so the file is not in memory twice.
  const joined = madeFrom.at(-1)!;
  assert.equal(joined.length, ids.length);
  assert.ok(
    joined.every((part) => part instanceof RealBlob),
    `the file was joined from ${joined.map((p) => p.constructor.name).join(', ')}`
  );
});

test('a sealed file is read from its kind’s route and opened under its own label', async (t) => {
  const id = 'PPPPPPPPPPPPPPPP';
  const plain = new Uint8Array(randomBytes(50));
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    if (input.startsWith(NO_LINKS)) return noLinks();
    asked.push(input);
    return new Response(await sealBytes(key, plain, photoAad(id)));
  });
  assert.deepEqual(await readSealedBytes(key, 'photos', id, photoAad(id)), plain);
  const blob = await readSealed(key, 'photos', id, photoAad(id), 'image/jpeg');
  assert.ok(blob instanceof Blob);
  assert.equal(blob.type, 'image/jpeg');
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), plain);
  // The same bytes under another kind's label do not open.
  await assert.rejects(readSealedBytes(key, 'audio', id, videoAad(id)));
  assert.deepEqual(asked, [
    `/api/diary/photos/${id}`,
    `/api/diary/photos/${id}`,
    `/api/diary/audio/${id}`,
  ]);
});

test('a sealed file answers ended on a 401 and throws on any other refusal', async (t) => {
  const id = 'PPPPPPPPPPPPPPPP';
  let status = 401;
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: 'x' }, { status })
  );
  assert.equal(await readSealedBytes(key, 'audio', id, 'x'), 'ended');
  assert.equal(await readSealed(key, 'audio', id, 'x', 'audio/ogg'), 'ended');
  status = 404;
  await assert.rejects(readSealedBytes(key, 'audio', id, 'x'), { message: '404' });
});
