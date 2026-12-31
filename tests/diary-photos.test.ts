// Diary photos on the server: what processing keeps and shrinks
// (lib/diary/photos.ts), and what the link download of a photo or audio file
// refuses (lib/diary/fetch-photo.ts). The download's transport is mocked: DNS
// answers and HTTP responses come from the test, never the network. Audio
// bytes are synthetic (tests/helpers/audio-fixtures.ts).
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSocket, type Socket } from 'node:dgram';
import { mock } from 'node:test';
import { deflateSync } from 'node:zlib';
import sharp from 'sharp';
import {
  oneAtATime,
  PHOTO_BUSY,
  PHOTO_JOB_TIMEOUT_MS,
  PHOTO_QUEUE_WAITING_MAX,
  PhotoQueueBusy,
  PhotoJobTimeout,
  processPhoto,
  readCapped,
  sniffPhoto,
  type ProcessedPhoto,
} from '@/lib/diary/photos';
import { NOT_AUDIO } from '@/lib/diary/audio';
import {
  fetchAudio,
  fetchPhoto,
  isPublicAddress,
  photoTransport,
  pinnedLookup,
  type Address,
  type PhotoResponse,
} from '@/lib/diary/fetch-photo';
import { DIARY_AUDIO_URL_MAX, DIARY_PHOTO_URL_MAX } from '@/lib/validation';
import { oggOpus } from '@/tests/helpers/audio-fixtures';

afterEach(() => mock.restoreAll());

// --- fixtures -------------------------------------------------------------------

const GPS = {
  GPSLatitudeRef: 'N',
  GPSLatitude: '12/1 58/1 30/1',
  GPSLongitudeRef: 'E',
  GPSLongitude: '77/1 35/1 0/1',
};

async function jpeg(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: '#c84' } })
    .jpeg({ quality: 95 })
    .withExif({ IFD0: { Make: 'TestCam', Model: 'Diary 1' }, IFD3: GPS })
    .toBuffer();
}

/**
 * GPSLatitude from an EXIF block ("Exif\0\0" + TIFF), as degrees, minutes and
 * seconds; null when there is no GPS IFD. Read by hand so the test does not
 * trust the library that wrote it.
 */
function latitudeOf(exif: Buffer): number[] | null {
  const tiff = exif.subarray(6);
  const le = tiff.toString('latin1', 0, 2) === 'II';
  const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  const tag = (ifd: number, want: number): number | null => {
    const n = u16(ifd);
    for (let i = 0; i < n; i++) {
      const at = ifd + 2 + i * 12;
      if (u16(at) === want) return u32(at + 8);
    }
    return null;
  };
  const gps = tag(u32(4), 0x8825);
  if (gps === null) return null;
  const values = tag(gps, 0x0002);
  if (values === null) return null;
  return [0, 1, 2].map((i) => u32(values + i * 8) / u32(values + i * 8 + 4));
}

const HEIC = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from('ftypheic'),
  Buffer.from([0, 0, 0, 0]),
  Buffer.from('mif1heic'),
  Buffer.alloc(64, 7),
]);

/** A 16000 × 16000 lossless WebP in 34 bytes: about 1 GB once decoded. */
const WEBP_BOMB = Buffer.from(
  '524946461a000000574542505650384c0e0000002f7ffe9f0f071011fd0f4444ff03',
  'hex'
);

/** A PNG claiming `width` × `height` pixels, with one empty IDAT chunk. */
function pngClaiming(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.alloc(0))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function crc32(bytes: Buffer): number {
  let c = ~0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** The processed photo; fails the test when processing refused it. */
async function processed(input: Uint8Array): Promise<ProcessedPhoto> {
  const out = await processPhoto(input);
  assert.ok(out.ok, out.ok ? '' : out.reason);
  return out.photo;
}

/** Why processing refused `input`; fails the test when it did not. */
async function refusal(input: Uint8Array): Promise<string> {
  const out = await processPhoto(input);
  assert.equal(out.ok, false);
  return out.ok ? '' : out.reason;
}

// --- processing -----------------------------------------------------------------

test('location, camera and orientation survive processing', async () => {
  const input = await sharp(await jpeg(800, 600))
    .keepMetadata()
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 95 })
    .toBuffer();
  assert.deepEqual(latitudeOf((await sharp(input).metadata()).exif!), [12, 58, 30]);

  const out = await processed(input);
  assert.equal(out.t, 'image/jpeg');
  const meta = await sharp(out.bytes).metadata();
  assert.deepEqual(latitudeOf(meta.exif!), [12, 58, 30]);
  assert.ok(meta.exif!.includes(Buffer.from('TestCam')));
  // Pixels are not rotated; the browser turns the photo by its orientation.
  assert.equal(meta.orientation, 6);
  assert.deepEqual([meta.width, meta.height], [800, 600]);
  // The size the owner sees, orientation applied.
  assert.deepEqual([out.w, out.h], [600, 800]);
});

test('a 5000 px JPEG comes out at most 3000 px, smaller and still a JPEG', async () => {
  const input = await jpeg(5000, 1200);
  const out = await processed(input);
  assert.equal(out.t, 'image/jpeg');
  const meta = await sharp(out.bytes).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.deepEqual([meta.width, meta.height], [3000, 720]);
  assert.deepEqual([out.w, out.h], [3000, 720]);
  assert.ok(out.bytes.length < input.length);
  assert.deepEqual(latitudeOf(meta.exif!), [12, 58, 30]);
});

test('a small photo is never enlarged, and never grows by re-encoding', async () => {
  const input = await sharp({
    create: { width: 300, height: 200, channels: 3, background: '#123' },
  })
    .jpeg({ quality: 30 })
    .toBuffer();
  const out = await processed(input);
  const meta = await sharp(out.bytes).metadata();
  assert.deepEqual([meta.width, meta.height], [300, 200]);
  assert.ok(out.bytes.length <= input.length);
});

test('PNG with transparency becomes WebP; without it, JPEG', async () => {
  const clear = await sharp({
    create: {
      width: 40,
      height: 40,
      channels: 4,
      background: { r: 1, g: 2, b: 3, alpha: 0.5 },
    },
  })
    .png()
    .toBuffer();
  const solid = await sharp({
    create: { width: 40, height: 40, channels: 3, background: '#abc' },
  })
    .png()
    .toBuffer();
  const a = await processed(clear);
  const b = await processed(solid);
  assert.equal(a.t, 'image/webp');
  assert.equal((await sharp(a.bytes).metadata()).format, 'webp');
  assert.equal(b.t, 'image/jpeg');
  assert.equal((await sharp(b.bytes).metadata()).format, 'jpeg');
});

test('GIF and HEIC are stored exactly as received', async () => {
  const gif = await sharp({
    create: { width: 20, height: 10, channels: 3, background: '#f00' },
  })
    .gif()
    .toBuffer();
  const g = await processed(gif);
  assert.equal(g.t, 'image/gif');
  assert.deepEqual(Buffer.from(g.bytes), gif);
  assert.deepEqual([g.w, g.h], [20, 10]);

  const h = await processed(HEIC);
  assert.equal(h.t, 'image/heic');
  assert.deepEqual(Buffer.from(h.bytes), HEIC);
});

test('anything that is not an allowed image is refused', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
  const html = Buffer.from('<!doctype html><p>hi');
  const pdf = Buffer.from('%PDF-1.7\n');
  const avif = Buffer.concat([
    Buffer.from([0, 0, 0, 0x18]),
    Buffer.from('ftypavif'),
    Buffer.alloc(16),
  ]);
  for (const bytes of [
    svg,
    html,
    pdf,
    avif,
    Buffer.alloc(0),
    Buffer.from([0xff, 0xd8]),
  ]) {
    assert.match(await refusal(bytes), /not a JPEG, PNG, WebP, GIF or HEIC image/);
  }
  assert.equal(sniffPhoto(svg), null);
  assert.equal(sniffPhoto(HEIC), 'image/heic');
  // Right magic bytes, broken image: refused, not thrown.
  assert.match(
    await refusal(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])),
    /could not be read/
  );
});

test('a PNG or WebP of more than 50 million pixels is refused before it is decoded', async () => {
  const before = process.memoryUsage().rss;
  assert.match(await refusal(WEBP_BOMB), /too many pixels/);
  assert.match(await refusal(pngClaiming(10_000, 10_000)), /too many pixels/);
  assert.ok(
    process.memoryUsage().rss - before < 200 * 1024 * 1024,
    'nothing was decoded'
  );
  // Just under the limit passes the check (this header has no pixels, so it is unreadable).
  assert.match(await refusal(pngClaiming(7_000, 7_000)), /could not be read/);
});

test('a JPEG in several scans, which decodes at full size, has the same pixel limit', async () => {
  const big = (progressive: boolean) =>
    sharp({ create: { width: 10_000, height: 5_100, channels: 3, background: '#456' } })
      .jpeg({ progressive })
      .toBuffer();
  assert.match(await refusal(await big(true)), /too many pixels/);
  // One scan shrinks while loading: a large camera photo is still taken.
  const out = await processed(await big(false));
  assert.deepEqual([out.w, out.h], [3000, 1530]);
  const small = await sharp(await jpeg(4000, 3000))
    .jpeg({ progressive: true })
    .toBuffer();
  assert.deepEqual([(await processed(small)).w], [3000]);
});

/** A still or animated GIF whose header claims `width` × `height`. */
async function gifClaiming(width: number, height: number): Promise<Buffer> {
  const gif = await sharp({
    create: { width: 20, height: 10, channels: 3, background: '#f00' },
  })
    .gif()
    .toBuffer();
  gif.writeUInt16LE(width, 6);
  gif.writeUInt16LE(height, 8);
  return gif;
}

/** A two-frame WebP with its canvas patched to 16000 × 16000. */
async function animatedWebpBomb(): Promise<Buffer> {
  const frame = (background: string) =>
    sharp({ create: { width: 16, height: 16, channels: 4, background } })
      .png()
      .toBuffer();
  const webp = await sharp([await frame('#f00'), await frame('#00f')], {
    join: { animated: true },
  })
    .webp()
    .toBuffer();
  const at = webp.indexOf('VP8X') + 12;
  webp.writeUIntLE(15_999, at, 3);
  webp.writeUIntLE(15_999, at + 3, 3);
  return webp;
}

/** The HEIC sample's shape with an `ispe` property naming its size. */
function heifClaiming(width: number, height: number): Buffer {
  const box = (type: string, ...parts: Buffer[]) => {
    const body = Buffer.concat(parts);
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length + 8);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, body]);
  };
  const size = Buffer.alloc(12);
  size.writeUInt32BE(width, 4);
  size.writeUInt32BE(height, 8);
  return Buffer.concat([
    HEIC.subarray(0, 24),
    box('meta', Buffer.alloc(4), box('iprp', box('ipco', box('ispe', size)))),
  ]);
}

test('images stored as received have a pixel limit too', async () => {
  assert.match(await refusal(await gifClaiming(16_000, 16_000)), /too many pixels/);
  assert.match(await refusal(await animatedWebpBomb()), /too many pixels/);
  assert.match(await refusal(heifClaiming(20_000, 20_000)), /too many pixels/);
  // A GIF as large as a screen, and a phone's 200-megapixel HEIC, are taken.
  assert.equal((await processed(await gifClaiming(1920, 1080))).t, 'image/gif');
  assert.equal((await processed(heifClaiming(16_320, 12_240))).t, 'image/heic');
});

test('oneAtATime runs work one after another and keeps going after a failure', async () => {
  const log: string[] = [];
  const gate = Promise.withResolvers<void>();
  const a = oneAtATime(async () => {
    log.push('a start');
    await gate.promise;
    log.push('a end');
    return 'a';
  });
  const b = oneAtATime(async () => {
    log.push('b');
    throw new Error('b');
  });
  const c = oneAtATime(async () => {
    log.push('c');
    return 'c';
  });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.deepEqual(log, ['a start'], 'nothing else starts while a runs');
  gate.resolve();
  const results = await Promise.allSettled([a, b, c]);
  assert.deepEqual(log, ['a start', 'a end', 'b', 'c']);
  assert.deepEqual(
    results.map((r) => r.status),
    ['fulfilled', 'rejected', 'fulfilled']
  );
});

/** Lets every promise callback that is ready run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

test('past the waiting limit the queue refuses at once, and processPhoto says busy', async () => {
  const gate = Promise.withResolvers<void>();
  const running = oneAtATime(() => gate.promise);
  const waiting = Array.from({ length: PHOTO_QUEUE_WAITING_MAX }, (_, i) =>
    oneAtATime(async () => i)
  );
  await settle();
  await assert.rejects(
    oneAtATime(async () => 'one too many'),
    PhotoQueueBusy
  );
  assert.deepEqual(await processPhoto(await jpeg(10, 10)), {
    ok: false,
    busy: true,
    reason: PHOTO_BUSY,
  });
  gate.resolve();
  await running;
  assert.deepEqual(await Promise.all(waiting), [...waiting.keys()]);
  // Room again once the queue drains.
  assert.equal(await oneAtATime(async () => 'next'), 'next');
});

test('a job that never settles is given up after its time limit, and the queue moves on', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const stuck = oneAtATime(() => Promise.withResolvers<never>().promise);
    stuck.catch(() => {});
    let ran = false;
    const next = oneAtATime(async () => {
      ran = true;
      return 'next';
    });
    await settle();
    mock.timers.tick(PHOTO_JOB_TIMEOUT_MS - 1);
    await settle();
    assert.equal(ran, false, 'still waiting just before the limit');
    mock.timers.tick(1);
    await assert.rejects(stuck, PhotoJobTimeout);
    assert.equal(await next, 'next');
  } finally {
    mock.timers.reset();
  }
});

test('readCapped stops reading past its limit', async () => {
  let pulled = 0;
  async function* chunks() {
    for (let i = 0; i < 100; i++) {
      pulled++;
      yield new Uint8Array(10);
    }
  }
  assert.equal(await readCapped(chunks(), 35), null);
  assert.ok(pulled <= 4);
  async function* few() {
    yield new Uint8Array([1, 2]);
    yield new Uint8Array([3]);
  }
  assert.deepEqual([...(await readCapped(few(), 3))!], [1, 2, 3]);
});

// --- the link download ----------------------------------------------------------

const PUBLIC: Address = { address: '93.184.215.14', family: 4 };

type Served = Partial<PhotoResponse> & { chunks?: Uint8Array[] };

/** DNS answers by host, and an HTTP answer per URL; records every request. */
function serve(dns: Record<string, Address[]>, pages: Record<string, Served>) {
  const asked: { url: string; address: Address }[] = [];
  mock.method(photoTransport, 'resolve', async (host: string) => {
    const found = dns[host];
    if (!found) throw new Error('ENOTFOUND');
    return found;
  });
  mock.method(photoTransport, 'get', async (url: URL, address: Address) => {
    asked.push({ url: url.href, address });
    const page = pages[url.href] ?? { status: 404 };
    const chunks = page.chunks ?? [];
    return {
      status: page.status ?? 200,
      location: page.location ?? null,
      length: page.length ?? null,
      body: (async function* () {
        yield* chunks;
      })(),
      cancel: () => {},
    } satisfies PhotoResponse;
  });
  return asked;
}

test('a public https image is downloaded from the address that was checked', async () => {
  const image = await jpeg(50, 50);
  const asked = serve(
    { 'photos.example': [PUBLIC] },
    {
      'https://photos.example/a.jpg': {
        chunks: [image.subarray(0, 100), image.subarray(100)],
      },
    }
  );
  const got = await fetchPhoto('https://photos.example/a.jpg');
  assert.equal(got.ok, true);
  assert.deepEqual(got.ok && Buffer.from(got.bytes), image);
  assert.deepEqual(asked, [{ url: 'https://photos.example/a.jpg', address: PUBLIC }]);
});

test('the connection goes to the checked address, whatever DNS says later', () => {
  const lookup = pinnedLookup({ address: '93.184.215.14', family: 4 });
  const one: unknown[] = [];
  lookup('photos.example', {}, (...args: unknown[]) => one.push(...args));
  assert.deepEqual(one, [null, '93.184.215.14', 4]);
  const all: unknown[] = [];
  lookup('photos.example', { all: true }, (...args: unknown[]) => all.push(...args));
  assert.deepEqual(all, [null, [{ address: '93.184.215.14', family: 4 }]]);
});

test('only https links work', async () => {
  const asked = serve({ 'photos.example': [PUBLIC] }, {});
  for (const url of [
    'http://photos.example/a.jpg',
    'ftp://photos.example/a',
    'file:///etc/passwd',
    'not a url',
  ]) {
    const got = await fetchPhoto(url);
    assert.equal(got.ok, false, url);
    assert.match(!got.ok ? got.reason : '', /https/);
  }
  assert.equal(asked.length, 0);
});

test('private, loopback, link-local, CGNAT, multicast and ULA addresses are refused', async () => {
  const bad = [
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '127.0.0.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fd00::1',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:0:10.0.0.1', // IPv4-translated
    '5f00::1', // SRv6 SIDs
    '3fff::1', // documentation
    '3fff:fff:ffff::1',
  ];
  for (const ip of bad) assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of [
    '93.184.215.14',
    '1.1.1.1',
    '2606:4700:4700::1111',
    '3fff:1000::1',
    '5f01::1',
  ]) {
    assert.equal(isPublicAddress(ip), true, ip);
  }

  const asked = serve(
    {
      'inside.example': [{ address: '10.0.0.5', family: 4 }],
      'mixed.example': [PUBLIC, { address: '127.0.0.1', family: 4 }],
      'ula.example': [{ address: 'fd12::5', family: 6 }],
    },
    {}
  );
  for (const url of [
    'https://inside.example/a.jpg',
    'https://mixed.example/a.jpg',
    'https://ula.example/a.jpg',
    'https://127.0.0.1/a.jpg',
    'https://[::1]/a.jpg',
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/a.jpg',
  ]) {
    const got = await fetchPhoto(url);
    assert.equal(got.ok, false, url);
  }
  assert.equal(asked.length, 0);
});

test('a redirect is checked again: one to a private address is refused', async () => {
  const image = await jpeg(10, 10);
  const asked = serve(
    {
      'photos.example': [PUBLIC],
      'cdn.example': [{ address: '1.1.1.1', family: 4 }],
      'evil.example': [{ address: '192.168.0.10', family: 4 }],
    },
    {
      'https://photos.example/ok': { status: 302, location: 'https://cdn.example/a.jpg' },
      'https://cdn.example/a.jpg': { chunks: [image] },
      'https://photos.example/evil': {
        status: 301,
        location: 'https://evil.example/a.jpg',
      },
      'https://photos.example/plain': {
        status: 307,
        location: 'http://cdn.example/a.jpg',
      },
    }
  );
  assert.equal((await fetchPhoto('https://photos.example/ok')).ok, true);
  for (const url of ['https://photos.example/evil', 'https://photos.example/plain']) {
    const got = await fetchPhoto(url);
    assert.equal(got.ok, false, url);
  }
  assert.deepEqual(
    asked.map((a) => a.url),
    [
      'https://photos.example/ok',
      'https://cdn.example/a.jpg',
      'https://photos.example/evil',
      'https://photos.example/plain',
    ]
  );
});

test('at most 3 redirects', async () => {
  const image = await jpeg(10, 10);
  const hop = (n: number) => `https://photos.example/${n}`;
  serve(
    { 'photos.example': [PUBLIC] },
    {
      [hop(0)]: { status: 302, location: hop(1) },
      [hop(1)]: { status: 302, location: hop(2) },
      [hop(2)]: { status: 302, location: hop(3) },
      [hop(3)]: { status: 302, location: hop(4) },
      [hop(4)]: { chunks: [image] },
    }
  );
  assert.equal((await fetchPhoto(hop(1))).ok, true);
  const got = await fetchPhoto(hop(0));
  assert.equal(got.ok, false);
  assert.match(!got.ok ? got.reason : '', /redirect/);
});

test('more than 25 MB is refused, by its declared length or while streaming', async () => {
  let pulled = 0;
  const MB = new Uint8Array(1024 * 1024);
  mock.method(photoTransport, 'resolve', async () => [PUBLIC]);
  mock.method(photoTransport, 'get', async (url: URL) => ({
    status: 200,
    location: null,
    length: url.pathname === '/declared' ? DIARY_PHOTO_URL_MAX + 1 : null,
    body: (async function* () {
      for (let i = 0; i < 40; i++) {
        pulled++;
        yield i === 0 ? Buffer.from([0xff, 0xd8, 0xff, ...MB.subarray(3)]) : MB;
      }
    })(),
    cancel: () => {},
  }));
  const declared = await fetchPhoto('https://photos.example/declared');
  assert.equal(declared.ok, false);
  assert.match(!declared.ok ? declared.reason : '', /25 MB/);
  assert.equal(pulled, 0);
  const streamed = await fetchPhoto('https://photos.example/streamed');
  assert.equal(streamed.ok, false);
  assert.match(!streamed.ok ? streamed.reason : '', /25 MB/);
  assert.ok(pulled <= 26, `read ${pulled} MB`);
});

test('a body that is not an image is refused; an error status too', async () => {
  serve(
    { 'photos.example': [PUBLIC] },
    {
      'https://photos.example/page': {
        chunks: [Buffer.from('<!doctype html><title>x</title>')],
      },
      'https://photos.example/gone': { status: 404 },
    }
  );
  for (const url of ['https://photos.example/page', 'https://photos.example/gone']) {
    const got = await fetchPhoto(url);
    assert.equal(got.ok, false, url);
  }
});

test('a host that does not resolve is a plain refusal, not a throw', async () => {
  serve({}, {});
  const got = await fetchPhoto('https://nowhere.example/a.jpg');
  assert.equal(got.ok, false);
});

test('a DNS lookup that never answers counts against the time limit', async () => {
  const hanging = Promise.withResolvers<Address[]>();
  mock.method(photoTransport, 'resolve', () => hanging.promise);
  const get = mock.method(photoTransport, 'get', async () => {
    throw new Error('must not connect');
  });
  mock.property(photoTransport, 'timeoutMs', 20);
  const got = await fetchPhoto('https://slow-dns.example/a.jpg');
  assert.equal(got.ok, false);
  assert.match(!got.ok ? got.reason : '', /took longer than/);
  assert.equal(get.mock.callCount(), 0);
});

// --- the link download of an audio file ---------------------------------------

test('each download asks for what it wants: images, or audio', async () => {
  const accepted: string[] = [];
  mock.method(photoTransport, 'resolve', async () => [PUBLIC]);
  mock.method(
    photoTransport,
    'get',
    async (_url: URL, _address: Address, _signal: AbortSignal, accept: string) => {
      accepted.push(accept);
      return {
        status: 404,
        location: null,
        length: null,
        body: (async function* () {})(),
        cancel: () => {},
      } satisfies PhotoResponse;
    }
  );
  await fetchPhoto('https://photos.example/a.jpg');
  await fetchAudio('https://files.example/voice.ogg');
  assert.deepEqual(accepted, [
    'image/*',
    'audio/*, video/mp4, video/webm, application/ogg, application/octet-stream;q=0.9, */*;q=0.5',
  ]);
});

test('a public https audio file is downloaded byte for byte from the address that was checked', async () => {
  const voice = oggOpus();
  const asked = serve(
    { 'files.example': [PUBLIC] },
    {
      'https://files.example/voice.ogg': {
        chunks: [voice.subarray(0, 50), voice.subarray(50)],
      },
      'https://files.example/voice.opus': { chunks: [voice] },
    }
  );
  for (const url of [
    'https://files.example/voice.ogg',
    'https://files.example/voice.opus',
  ]) {
    const got = await fetchAudio(url);
    assert.ok(got.ok, url);
    assert.deepEqual(got.bytes, voice);
    assert.equal(got.t, 'audio/ogg');
  }
  assert.deepEqual(asked, [
    { url: 'https://files.example/voice.ogg', address: PUBLIC },
    { url: 'https://files.example/voice.opus', address: PUBLIC },
  ]);
});

test('an audio link to a private, loopback or link-local address is refused', async () => {
  const asked = serve(
    {
      'inside.example': [{ address: '10.0.0.5', family: 4 }],
      'loop.example': [{ address: '127.0.0.1', family: 4 }],
      'link.example': [{ address: 'fe80::1', family: 6 }],
    },
    {}
  );
  for (const url of [
    'https://inside.example/voice.ogg',
    'https://loop.example/voice.ogg',
    'https://link.example/voice.ogg',
    'https://169.254.169.254/voice.ogg',
    'https://[::1]/voice.ogg',
    'http://files.example/voice.ogg',
  ]) {
    const got = await fetchAudio(url);
    assert.equal(got.ok, false, url);
  }
  assert.equal(asked.length, 0);
});

test('an audio link that redirects to a private address is refused', async () => {
  const asked = serve(
    {
      'files.example': [PUBLIC],
      'evil.example': [{ address: '192.168.0.10', family: 4 }],
    },
    {
      'https://files.example/voice.ogg': {
        status: 302,
        location: 'https://evil.example/voice.ogg',
      },
    }
  );
  const got = await fetchAudio('https://files.example/voice.ogg');
  assert.deepEqual(got, {
    ok: false,
    reason: 'the link does not point to a public address',
  });
  assert.deepEqual(
    asked.map((a) => a.url),
    ['https://files.example/voice.ogg']
  );
});

test('an audio file of more than 25 MB is refused, by its declared length or while streaming', async () => {
  let pulled = 0;
  const MB = new Uint8Array(1024 * 1024);
  const head = oggOpus();
  mock.method(photoTransport, 'resolve', async () => [PUBLIC]);
  mock.method(photoTransport, 'get', async (url: URL) => ({
    status: 200,
    location: null,
    length: url.pathname === '/declared' ? DIARY_AUDIO_URL_MAX + 1 : null,
    body: (async function* () {
      for (let i = 0; i < 40; i++) {
        pulled++;
        yield i === 0 ? head : MB;
      }
    })(),
    cancel: () => {},
  }));
  const tooLarge = { ok: false, reason: 'the audio file is larger than 25 MB' };
  assert.deepEqual(await fetchAudio('https://files.example/declared'), tooLarge);
  assert.equal(pulled, 0);
  assert.deepEqual(await fetchAudio('https://files.example/streamed'), tooLarge);
  assert.ok(pulled <= 27, `read ${pulled} chunks`);
});

test('a link that is not audio is refused with the formats the diary plays', async () => {
  serve(
    { 'files.example': [PUBLIC] },
    {
      'https://files.example/page.ogg': {
        chunks: [Buffer.from('<!doctype html><title>x</title>')],
      },
      'https://files.example/photo.ogg': { chunks: [await jpeg(10, 10)] },
    }
  );
  for (const url of [
    'https://files.example/page.ogg',
    'https://files.example/photo.ogg',
  ]) {
    assert.deepEqual(await fetchAudio(url), {
      ok: false,
      reason: `the link is ${NOT_AUDIO}`,
    });
  }
});

test('an audio download is given up after the time limit, 15 s', async () => {
  assert.equal(photoTransport.timeoutMs, 15_000);
  mock.property(photoTransport, 'timeoutMs', 20);
  mock.method(photoTransport, 'resolve', async () => [PUBLIC]);
  mock.method(
    photoTransport,
    'get',
    async (_url: URL, _address: Address, signal: AbortSignal) => ({
      status: 200,
      location: null,
      length: null,
      body: (async function* () {
        yield oggOpus().subarray(0, 40);
        // A server that stops sending: only the time limit ends the read.
        const stalled = Promise.withResolvers<never>();
        signal.addEventListener('abort', () => stalled.reject(signal.reason), {
          once: true,
        });
        await stalled.promise;
      })(),
      cancel: () => {},
    })
  );
  assert.deepEqual(await fetchAudio('https://files.example/slow.ogg'), {
    ok: false,
    reason: 'the download took longer than 0.02 seconds',
  });
});

// --- the real resolver, against a DNS server on this machine ----------------------

/**
 * A UDP DNS server on 127.0.0.1 that answers every A query with 93.184.215.14
 * and every AAAA query with 2606:4700:4700::1111, or, `silent`, never answers.
 */
async function dnsServer(silent: boolean): Promise<{ server: string; socket: Socket }> {
  const socket = createSocket('udp4');
  socket.on('message', (query, from) => {
    if (silent) return;
    let end = 12;
    while (query[end] !== 0) end += query[end] + 1;
    end += 5; // the name's zero byte, then type and class
    const type = query.readUInt16BE(end - 4);
    const rdata =
      type === 1
        ? Buffer.from([93, 184, 215, 14])
        : type === 28
          ? Buffer.from('26064700470000000000000000001111', 'hex')
          : null;
    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2);
    header.writeUInt16BE(0x8180, 2); // a response, recursion available, no error
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(rdata ? 1 : 0, 6);
    const answer = Buffer.alloc(rdata ? 12 + rdata.length : 0);
    if (rdata) {
      answer.writeUInt16BE(0xc00c, 0); // the name: a pointer to the question's
      answer.writeUInt16BE(type, 2);
      answer.writeUInt16BE(1, 4);
      answer.writeUInt32BE(60, 6);
      answer.writeUInt16BE(rdata.length, 10);
      rdata.copy(answer, 12);
    }
    socket.send(
      Buffer.concat([header, query.subarray(12, end), answer]),
      from.port,
      from.address
    );
  });
  const bound = Promise.withResolvers<void>();
  socket.bind(0, '127.0.0.1', bound.resolve);
  await bound.promise;
  return { server: `127.0.0.1:${socket.address().port}`, socket };
}

test('the resolver asks DNS directly for both address families', async () => {
  const { server, socket } = await dnsServer(false);
  try {
    mock.property(photoTransport, 'dnsServers', [server]);
    const got = await photoTransport.resolve(
      'photos.example',
      new AbortController().signal
    );
    assert.deepEqual(got, [
      { address: '93.184.215.14', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ]);
  } finally {
    socket.close();
  }
});

test('a DNS server that never answers is cancelled when the download gives up', async () => {
  const { server, socket } = await dnsServer(true);
  try {
    mock.property(photoTransport, 'dnsServers', [server]);
    const giveUp = new AbortController();
    const lookup = photoTransport.resolve('photos.example', giveUp.signal);
    giveUp.abort();
    await assert.rejects(lookup, { code: 'ECANCELLED' });
  } finally {
    socket.close();
  }
});
