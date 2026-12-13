// Covers lib/diary/fmp4.ts: the box reader the stream player
// (components/diary/stream.ts) uses to name a recording's codecs and to find
// where each part's first whole fragment starts and at what time. Every box
// here is built by hand, laid out as ISO/IEC 14496-12 and -15 describe and as
// Chrome's and WebKit's MediaRecorder write them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fragmentStart, fragmentTime, readInit } from '@/lib/diary/fmp4';

const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const bytes = (...b: number[]) => Uint8Array.from(b);
const zeros = (n: number) => new Uint8Array(n);
const str = (s: string) => new TextEncoder().encode(s);
const u8 = (n: number) => bytes(n);
const u16 = (n: number) => bytes(n >> 8, n & 0xff);
const u32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
};
const u64 = (n: number) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n));
  return b;
};
const box = (type: string, ...body: Uint8Array[]) => {
  const payload = cat(...body);
  return cat(u32(8 + payload.length), str(type), payload);
};
const full = (type: string, version: number, ...body: Uint8Array[]) =>
  box(type, u8(version), zeros(3), ...body);

/** A descriptor inside esds: tag, size (1 byte, or 4 with continuation bits as Chrome writes it), body. */
const desc = (tag: number, long: boolean, ...body: Uint8Array[]) => {
  const payload = cat(...body);
  const size = long ? bytes(0x80, 0x80, 0x80, payload.length) : bytes(payload.length);
  return cat(u8(tag), size, payload);
};

const ftyp = box('ftyp', str('isom'), u32(0x200), str('isom'), str('iso6'), str('mp41'));

const tkhd = (id: number) =>
  full('tkhd', 0, u32(0), u32(0), u32(id), u32(0), u32(0), zeros(60));
const mdhd = (timescale: number) =>
  full('mdhd', 0, u32(0), u32(0), u32(timescale), u32(0), u16(0x55c4), u16(0));
const hdlr = (type: string) => full('hdlr', 0, u32(0), str(type), zeros(12), u8(0));

const trak = (id: number, timescale: number, handler: string, entry: Uint8Array) =>
  box(
    'trak',
    tkhd(id),
    box(
      'mdia',
      mdhd(timescale),
      hdlr(handler),
      box('minf', box('stbl', full('stsd', 0, u32(1), entry), full('stts', 0, u32(0))))
    )
  );

/** A visual sample entry: 78 bytes of fields, then its codec box. */
const visual = (type: string, config: Uint8Array) =>
  box(
    type,
    zeros(6),
    u16(1),
    zeros(16),
    u16(1920),
    u16(1080),
    u32(0x480000),
    u32(0x480000),
    u32(0),
    u16(1),
    zeros(32),
    u16(0x18),
    u16(0xffff),
    config
  );

/** An audio sample entry: 28 bytes of fields, then its codec box. */
const sound = (type: string, config: Uint8Array) =>
  box(
    type,
    zeros(6),
    u16(1),
    zeros(8),
    u16(2),
    u16(16),
    u32(0),
    u32(48000 * 65536),
    config
  );

const avcC = box('avcC', u8(1), u8(0x64), u8(0x00), u8(0x28), u8(0xff), u8(0xe1), u16(0));
const hvcC = box(
  'hvcC',
  u8(1),
  u8(0x01), // profile space 0, main tier, Main profile
  u32(0x60000000), // compatible with Main and Main 10
  bytes(0xb0, 0, 0, 0, 0, 0), // progressive, frame-only, non-packed
  u8(120), // level 4.0
  zeros(10)
);

/** esds for AAC LC 48 kHz stereo (AudioSpecificConfig 0x1190). */
const esds = (long: boolean) =>
  full(
    'esds',
    0,
    desc(
      0x03,
      long,
      u16(1),
      u8(0),
      desc(
        0x04,
        long,
        u8(0x40),
        u8(0x15),
        zeros(3),
        u32(128000),
        u32(128000),
        desc(0x05, long, bytes(0x11, 0x90))
      ),
      desc(0x06, long, u8(0x02))
    )
  );

const trex = (id: number) => full('trex', 0, u32(id), u32(1), u32(0), u32(0), u32(0));
const mvhd = full('mvhd', 0, zeros(96));

const init = (traks: Uint8Array[], fragmented = true) =>
  cat(
    ftyp,
    box(
      'moov',
      mvhd,
      ...traks,
      ...(fragmented ? [box('mvex', ...traks.map((_, i) => trex(i + 1)))] : [])
    )
  );

test('a fragmented H.264 + AAC recording names both codecs (Chrome-made layout)', () => {
  const part0 = cat(
    init([
      trak(1, 30000, 'vide', visual('avc1', avcC)),
      trak(2, 48000, 'soun', sound('mp4a', esds(false))),
    ]),
    zeros(64)
  );
  assert.deepEqual(readInit(part0), {
    mime: 'video/mp4; codecs="avc1.640028,mp4a.40.2"',
    video: 1,
    timescale: 30000,
  });
});

test('a fragmented HEVC + AAC recording names hvc1.1.6.L120.B0, with the video as track 2', () => {
  const part0 = init([
    trak(1, 48000, 'soun', sound('mp4a', esds(true))),
    trak(2, 600, 'vide', visual('hvc1', hvcC)),
  ]);
  assert.deepEqual(readInit(part0), {
    mime: 'video/mp4; codecs="hvc1.1.6.L120.B0,mp4a.40.2"',
    video: 2,
    timescale: 600,
  });
});

test('video alone and Opus audio are named too', () => {
  assert.equal(
    readInit(init([trak(1, 90000, 'vide', visual('avc1', avcC))]))?.mime,
    'video/mp4; codecs="avc1.640028"'
  );
  assert.equal(
    readInit(
      init([
        trak(1, 90000, 'vide', visual('avc1', avcC)),
        trak(2, 48000, 'soun', sound('Opus', box('dOps', zeros(11)))),
      ])
    )?.mime,
    'video/mp4; codecs="avc1.640028,opus"'
  );
});

test('a plain (unfragmented) MP4, a WebM, a cut-off moov and an unknown codec give null', () => {
  const tracks = [
    trak(1, 30000, 'vide', visual('avc1', avcC)),
    trak(2, 48000, 'soun', sound('mp4a', esds(false))),
  ];
  assert.equal(readInit(cat(init(tracks, false), box('mdat', zeros(32)))), null);
  const webm = cat(
    bytes(0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01),
    zeros(64)
  );
  assert.equal(readInit(webm), null);
  const whole = init(tracks);
  assert.equal(readInit(whole.subarray(0, whole.length - 10)), null);
  assert.equal(
    readInit(init([trak(1, 30000, 'vide', visual('vp09', box('vpcC', zeros(12))))])),
    null
  );
  assert.equal(readInit(new Uint8Array(0)), null);
});

const traf = (track: number, version: 0 | 1, decodeTime: number) =>
  box(
    'traf',
    full('tfhd', 0, u32(track)),
    full('tfdt', version, version === 1 ? u64(decodeTime) : u32(decodeTime)),
    full('trun', 0, u32(0))
  );
const moof = (seq: number, ...trafs: Uint8Array[]) =>
  box('moof', full('mfhd', 0, u32(seq)), ...trafs);
const mdat = (n: number) => box('mdat', new Uint8Array(n).fill(0x6d));

test('fragmentStart skips "moof" bytes without an mfhd child and finds the fragment after a cut-off tail', () => {
  const fake = cat(u32(40), str('moof'), u32(16), str('mfhx'), zeros(24));
  const tail = new Uint8Array(301).fill(0x42); // the end of the fragment before this part
  const fragment = cat(moof(7, traf(1, 0, 0)), mdat(50));
  const part = cat(tail, fake, fragment, fragment);
  const first = tail.length + fake.length;
  assert.equal(fragmentStart(part), first);
  assert.equal(fragmentStart(part, first + 1), first + fragment.length);
  assert.equal(fragmentStart(part, first + fragment.length + 1), -1);
  assert.equal(fragmentStart(cat(tail, fake)), -1);
  // A "moof" whose size is below the smallest real one does not count either.
  assert.equal(
    fragmentStart(cat(u32(20), str('moof'), u32(16), str('mfhd'), zeros(16))),
    -1
  );
});

test('fragmentTime reads the video track’s tfdt, version 0 and 1, in seconds', () => {
  const v0 = cat(mdat(9), moof(1, traf(2, 0, 96000), traf(1, 0, 1_080_000)), mdat(40));
  assert.equal(fragmentTime(v0, fragmentStart(v0), 1, 90000), 12);
  assert.equal(fragmentTime(v0, fragmentStart(v0), 2, 48000), 2);
  // WebKit starts decode times at the machine's uptime: 389 000 s at 90 kHz needs 64 bits.
  const v1 = cat(
    moof(1, traf(1, 1, 389_000 * 90000), traf(2, 1, 389_000 * 48000)),
    mdat(40)
  );
  assert.equal(fragmentTime(v1, 0, 1, 90000), 389_000);
  assert.equal(fragmentTime(v1, 0, 3, 90000), null);
  // A fragment cut off before its tfdt gives no time.
  assert.equal(fragmentTime(v1.subarray(0, 40), 0, 1, 90000), null);
});
