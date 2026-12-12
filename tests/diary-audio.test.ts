// Which audio files the diary takes (lib/diary/audio.ts): the containers a
// browser was seen to play are named by their bytes, everything else is
// refused, and no input, however malformed, makes the sniffer throw or stall.
// Also pins the Ogg Opus writer the e2e test plays (tests/helpers/audio-fixtures.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NOT_AUDIO, NOT_VIDEO, sniffAudio, sniffVideo } from '@/lib/diary/audio';
import { DIARY_AUDIO_TYPES } from '@/lib/diary/schema';
import {
  adts,
  amr,
  caf,
  flac,
  heic,
  m4a,
  mp3,
  muxOggOpus,
  oggOpus,
  oggVorbis,
  wav,
  webm,
} from '@/tests/helpers/audio-fixtures';

/** sniffAudio, held to its promise: never throws, answers in under 50 ms. */
function sniff(bytes: Uint8Array): string | null {
  const start = performance.now();
  let t: string | null;
  try {
    t = sniffAudio(bytes);
  } catch (e) {
    assert.fail(`sniffAudio threw: ${String(e)}`);
  }
  const ms = performance.now() - start;
  assert.ok(ms < 50, `took ${ms.toFixed(1)} ms`);
  assert.ok(
    t === null || (DIARY_AUDIO_TYPES as readonly string[]).includes(t),
    String(t)
  );
  return t;
}

const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function u32(n: number, littleEndian = false): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, littleEndian);
  return b;
}

const box = (type: string, body: Uint8Array = new Uint8Array(0)) =>
  concat(u32(8 + body.length), ascii(type), body);

/** Splices `chunk` into a WAV right after `WAVE`, fixing the RIFF size. */
function wavWith(chunk: Uint8Array, base = wav()): Uint8Array {
  const out = concat(base.subarray(0, 12), chunk, base.subarray(12));
  new DataView(out.buffer).setUint32(4, out.length - 8, true);
  return out;
}

/** The WebM fixture with `extra` inserted at the start of its Segment. */
function webmWith(extra: Uint8Array, base = webm()): Uint8Array {
  const segment = base.indexOf(0x18, 4);
  assert.deepEqual([...base.subarray(segment, segment + 4)], [0x18, 0x53, 0x80, 0x67]);
  const body = segment + 12; // ID (4) + unknown size (8)
  return concat(base.subarray(0, body), extra, base.subarray(body));
}

/** The M4A fixture with `extra` boxes inserted at the start of its `moov`. */
function m4aWith(extra: Uint8Array, base = m4a()): Uint8Array {
  const at = findBox(base, 'moov');
  const size = new DataView(base.buffer, base.byteOffset).getUint32(at);
  const out = concat(base.subarray(0, at + 8), extra, base.subarray(at + 8));
  new DataView(out.buffer).setUint32(at, size + extra.length);
  return out;
}

function findBox(bytes: Uint8Array, type: string): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  for (let at = 0; at + 8 <= bytes.length; at += view.getUint32(at)) {
    if (String.fromCharCode(...bytes.subarray(at + 4, at + 8)) === type) return at;
  }
  throw new Error(`no ${type}`);
}

// --- accepted ---------------------------------------------------------------------

const ACCEPTED: [string, Uint8Array, string][] = [
  ['Ogg Opus', oggOpus(), 'audio/ogg'],
  [
    'Ogg Opus, pre-skip 0',
    muxOggOpus([Uint8Array.of(0xf8, 0xff, 0xfe)], { preSkip: 0 }),
    'audio/ogg',
  ],
  ['WAV 16-bit mono', wav(), 'audio/wav'],
  ['WAV 24-bit', wav({ bits: 24 }), 'audio/wav'],
  ['WAV 32-bit float', wav({ float: true }), 'audio/wav'],
  ['WAV stereo', wav({ channels: 2 }), 'audio/wav'],
  ['WAV extensible PCM', wav({ extensible: true, bits: 24 }), 'audio/wav'],
  ['WAV extensible float', wav({ extensible: true, float: true }), 'audio/wav'],
  [
    'WAV with a chunk before fmt',
    wavWith(concat(ascii('JUNK'), u32(3, true), new Uint8Array(4))),
    'audio/wav',
  ],
  ['MP3', mp3(), 'audio/mpeg'],
  ['MP3 with ID3', mp3({ id3: true }), 'audio/mpeg'],
  ['MP3 MPEG-2', mp3({ mpeg2: true }), 'audio/mpeg'],
  ['MP3 of one frame', mp3({ frames: 1 }), 'audio/mpeg'],
  ['MP3 after a few junk bytes', concat(new Uint8Array(100), mp3()), 'audio/mpeg'],
  ['FLAC', flac(), 'audio/flac'],
  ['M4A (AAC)', m4a(), 'audio/mp4'],
  ['MP4 with video and AAC', m4a({ video: true }), 'video/mp4'],
  ['WebM Opus', webm(), 'audio/webm'],
  ['WebM with video and Opus', webm({ video: true }), 'video/webm'],
];

for (const [name, bytes, type] of ACCEPTED) {
  test(`accepts ${name} as ${type}`, () => {
    assert.equal(sniff(bytes), type);
  });
}

test('an ID3 tag with a footer flag is skipped by its extra 10 bytes', () => {
  const tagged = mp3({ id3: true });
  const withFooter = concat(
    tagged.subarray(0, 10),
    tagged.subarray(10, tagged.length - mp3().length),
    new Uint8Array(10),
    mp3()
  );
  withFooter[5] = 0x10;
  assert.equal(sniff(withFooter), 'audio/mpeg');
});

test('the refusal names every type the diary takes', () => {
  assert.equal(
    NOT_AUDIO,
    'not an audio file the diary can play (send Ogg Opus, MP3, M4A or MP4 with AAC, WAV, WebM with Opus, or FLAC)'
  );
});

// --- refused ----------------------------------------------------------------------

const JPEG = concat(
  Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10),
  ascii('JFIF\0'),
  new Uint8Array(200)
);

/** A WebM whose Segment holds nested Segments of unknown size, one inside the next. */
const nestedUnknown = concat(
  webm().subarray(0, webm().indexOf(0x18, 4)),
  ...Array.from({ length: 2000 }, () =>
    concat(
      Uint8Array.of(0x18, 0x53, 0x80, 0x67),
      Uint8Array.of(0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff)
    )
  )
);

/** `bytes` with `change` applied to a copy. */
function edited(
  bytes: Uint8Array,
  change: (b: Uint8Array, view: DataView) => void
): Uint8Array {
  const copy = bytes.slice();
  change(copy, new DataView(copy.buffer));
  return copy;
}

/** Each MP3 frame's second header byte set to `b1` (other version or layer bits). */
const mp3With = (b1: number) =>
  edited(mp3(), (b) => {
    for (let i = 0; i < b.length; i += 417) b[i + 1] = b1;
  });

/** The ALAC sound track of the ALAC fixture: its `trak` box, after `mvhd` in `moov`. */
const alacTrak = (() => {
  const b = m4a({ codec: 'alac' });
  const at = findBox(b, 'moov') + 8 + 8 + 4 + 96;
  assert.equal(String.fromCharCode(...b.subarray(at + 4, at + 8)), 'trak');
  return b.subarray(at, at + new DataView(b.buffer).getUint32(at));
})();

const REFUSED: [string, Uint8Array][] = [
  ['Ogg Vorbis', oggVorbis()],
  [
    'an Ogg page that is not the first (no BOS flag)',
    edited(oggOpus(), (b) => (b[5] = 0)),
  ],
  ['ALAC in M4A', m4a({ codec: 'alac' })],
  ['MP4 with video only', m4a({ video: true, sound: false })],
  ['MP4 with a second sound track in ALAC', m4aWith(alacTrak)],
  ['HEIC', heic()],
  ['WebM Vorbis', webm({ codec: 'A_VORBIS' })],
  ['Matroska', webm({ docType: 'matroska' })],
  ['WAV ADPCM (tag 2)', wav({ tag: 2 })],
  ['WAV 32-bit integer PCM', wav({ bits: 32 })],
  ['WAV extensible ADPCM', wav({ extensible: true, tag: 2 })],
  [
    'WAV with a short fmt chunk',
    edited(wav(), (_, view) => view.setUint32(16, 14, true)),
  ],
  [
    'WAV with three channels',
    edited(wav({ channels: 2 }), (_, view) => view.setUint16(22, 3, true)),
  ],
  ['MP3 MPEG-2.5', mp3With(0xe3)],
  ['MP3 Layer II', mp3With(0xfd)],
  [
    'one MP3 frame header followed by junk',
    concat(mp3({ frames: 1 }), Uint8Array.of(1, 2, 3, 4, 5)),
  ],
  ['MP3 frames beyond the first 4096 bytes', concat(new Uint8Array(4097), mp3())],
  ['an ID3 tag and nothing else', mp3({ id3: true, frames: 0 })],
  ['ADTS AAC', adts()],
  ['AMR', amr()],
  ['CAF', caf()],
  ['a JPEG', JPEG],
  ['HTML', ascii('<!doctype html><html><body><script>alert(1)</script></body></html>')],
  ['empty input', new Uint8Array(0)],
  [
    'a box of size 0 at the top',
    concat(box('ftyp', ascii('M4A \0\0\0\0')), u32(0), ascii('mdat'), m4a()),
  ],
  [
    'an ftyp of size 0',
    concat(u32(0), ascii('ftyp'), m4a().subarray(findBox(m4a(), 'moov'))),
  ],
  [
    'a box claiming 2^63 bytes',
    concat(
      box('ftyp', ascii('M4A \0\0\0\0')),
      u32(1),
      ascii('free'),
      u32(0x80000000),
      u32(0),
      m4a().subarray(findBox(m4a(), 'moov'))
    ),
  ],
  [
    'a box smaller than its header',
    concat(
      box('ftyp', ascii('M4A \0\0\0\0')),
      u32(4),
      ascii('free'),
      m4a().subarray(findBox(m4a(), 'moov'))
    ),
  ],
  [
    'an EBML element of unknown size inside the Segment',
    webmWith(Uint8Array.of(0xec, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff)),
  ],
  ['EBML Segments of unknown size nested 2000 deep', nestedUnknown],
  [
    'a WebM Cluster before its Tracks',
    webmWith(concat(Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0x83, 0xe7, 0x81, 0x00))),
  ],
  [
    'more than 10 000 elements before the WebM Tracks',
    webmWith(new Uint8Array(2 * 10_001).fill(0x80).map((v, i) => (i % 2 ? v : 0xec))),
  ],
  [
    'more than 10 000 boxes before the MP4 tracks',
    m4aWith(concat(...Array.from({ length: 10_001 }, () => box('free')))),
  ],
  [
    'more than 10 000 chunks before the WAV fmt',
    wavWith(
      concat(...Array.from({ length: 10_001 }, () => concat(ascii('JUNK'), u32(0, true))))
    ),
  ],
];

for (const [name, bytes] of REFUSED) {
  test(`refuses ${name}`, () => {
    assert.equal(sniff(bytes), null);
  });
}

// --- video ------------------------------------------------------------------------

test('sniffVideo names MP4 with AAC and WebM with Opus when they have a picture', () => {
  assert.equal(sniffVideo(m4a({ video: true })), 'video/mp4');
  assert.equal(sniffVideo(webm({ video: true })), 'video/webm');
});

test('sniffVideo refuses sound alone, a silent video and everything else', () => {
  for (const [name, bytes] of [
    ['M4A (AAC)', m4a()],
    ['WebM Opus', webm()],
    ['Ogg Opus', oggOpus()],
    ['MP3', mp3()],
    ['WAV', wav()],
    ['FLAC', flac()],
    ['MP4 with video only', m4a({ video: true, sound: false })],
    ['WebM with video and Vorbis', webm({ video: true, codec: 'A_VORBIS' })],
    ['Matroska with video', webm({ video: true, docType: 'matroska' })],
    ['HEIC', heic()],
    ['empty input', new Uint8Array(0)],
  ] as const) {
    assert.equal(sniffVideo(bytes), null, name);
  }
});

test('the video refusal names what the diary plays', () => {
  assert.equal(
    NOT_VIDEO,
    'not a video the diary can play (send MP4 with AAC sound, or WebM with Opus sound)'
  );
});

test('a fragmented MP4 (moov, then 6 000 moof and mdat fragments) is audio: the walk stops at moov', () => {
  // MediaRecorder writes one moof+mdat per 100 ms: 6 000 fragments is ten
  // minutes, and none of them may count against the element limit.
  const fragments = concat(
    ...Array.from({ length: 6_000 }, () =>
      concat(box('moof', new Uint8Array(16)), box('mdat', new Uint8Array(40)))
    )
  );
  assert.equal(sniff(concat(m4a(), fragments)), 'audio/mp4');
});

test('a WebM whose DocType is hundreds of kilobytes long is refused, not thrown on', () => {
  // EBML header of 300 000 bytes holding one DocType of 299 994 'A's.
  const bytes = new Uint8Array(300_014).fill(0x41);
  bytes.set([
    0x1a, 0x45, 0xdf, 0xa3, 0x10, 0x04, 0x93, 0xe6, 0x42, 0x82, 0x10, 0x04, 0x93, 0xe0,
  ]);
  assert.equal(sniff(bytes), null);
});

test('the element limit is what refuses the crafted inputs above (just under it is accepted)', () => {
  assert.equal(
    sniff(
      webmWith(new Uint8Array(2 * 9_000).fill(0x80).map((v, i) => (i % 2 ? v : 0xec)))
    ),
    'audio/webm'
  );
  assert.equal(
    sniff(m4aWith(concat(...Array.from({ length: 9_000 }, () => box('free'))))),
    'audio/mp4'
  );
  assert.equal(
    sniff(
      wavWith(
        concat(
          ...Array.from({ length: 9_000 }, () => concat(ascii('JUNK'), u32(0, true)))
        )
      )
    ),
    'audio/wav'
  );
});

test('every truncation of every accepted file answers a type or null, never throws', () => {
  const small: Uint8Array[] = [
    oggOpus(),
    wav({ seconds: 0.01 }),
    wav({ extensible: true, float: true, seconds: 0.01 }),
    mp3({ id3: true, frames: 3 }),
    mp3({ mpeg2: true, frames: 3 }),
    flac(),
    m4a({ video: true }),
    webm({ video: true }),
  ];
  for (const bytes of small) {
    for (let n = 0; n <= bytes.length; n++) sniff(bytes.subarray(0, n));
  }
});

test('random byte changes to accepted files never make it throw', () => {
  let seed = 0x2545f491;
  const next = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };
  for (const [, original] of ACCEPTED) {
    const head = original.subarray(0, 2048);
    for (let round = 0; round < 200; round++) {
      const bytes = head.slice();
      for (let k = 0; k < 4; k++) bytes[next() % bytes.length] = next() & 0xff;
      sniff(bytes);
    }
  }
});

// --- the Ogg Opus writer -------------------------------------------------------------

/** Ogg's CRC-32 the slow way: bit by bit, polynomial 0x04C11DB7, MSB first, init 0. */
function bitwiseCrc(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 24;
    for (let k = 0; k < 8; k++) {
      crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
    }
    crc >>>= 0;
  }
  return crc >>> 0;
}

type Page = {
  flags: number;
  granule: number;
  sequence: number;
  segments: number[];
  body: Uint8Array;
  crc: number;
  bytes: Uint8Array;
};

function pages(file: Uint8Array): Page[] {
  const out: Page[] = [];
  const view = new DataView(file.buffer, file.byteOffset);
  let at = 0;
  while (at < file.length) {
    assert.equal(String.fromCharCode(...file.subarray(at, at + 4)), 'OggS');
    assert.equal(file[at + 4], 0, 'version');
    const n = file[at + 26];
    const segments = [...file.subarray(at + 27, at + 27 + n)];
    const size = segments.reduce((a, b) => a + b, 0);
    const end = at + 27 + n + size;
    out.push({
      flags: file[at + 5],
      granule: view.getUint32(at + 6, true) + view.getUint32(at + 10, true) * 2 ** 32,
      sequence: view.getUint32(at + 18, true),
      segments,
      body: file.subarray(at + 27 + n, end),
      crc: view.getUint32(at + 22, true),
      bytes: file.subarray(at, end),
    });
    at = end;
  }
  return out;
}

test('a known Ogg page carries the CRC a bitwise computation gives', () => {
  // An independent check of the table-driven CRC: the classic check value of
  // this CRC (CRC-32/MPEG-2 without its init and xor) on "123456789".
  assert.equal(bitwiseCrc(ascii('123456789')), 0x89a1897f);
  for (const page of pages(oggOpus())) {
    const zeroed = page.bytes.slice();
    zeroed.fill(0, 22, 26);
    assert.equal(page.crc, bitwiseCrc(zeroed));
  }
});

test('muxOggOpus: OpusHead, OpusTags, pages of 50 packets with rising granules, BOS and EOS', () => {
  const packets = Array.from({ length: 120 }, (_, i) =>
    Uint8Array.of(0xf8, i, i ^ 0x55, 0x10)
  );
  const file = muxOggOpus(packets, { preSkip: 312 });
  const all = pages(file);
  assert.equal(all.length, 2 + 3);

  const head = all[0];
  assert.equal(head.flags, 0x02, 'BOS on the first page only');
  assert.equal(head.granule, 0);
  const h = new DataView(head.body.buffer, head.body.byteOffset, head.body.length);
  assert.equal(String.fromCharCode(...head.body.subarray(0, 8)), 'OpusHead');
  assert.equal(head.body.length, 19);
  assert.equal(head.body[8], 1, 'version');
  assert.equal(head.body[9], 1, 'channels');
  assert.equal(h.getUint16(10, true), 312, 'pre-skip');
  assert.equal(h.getUint32(12, true), 48000, 'input rate');
  assert.equal(h.getInt16(16, true), 0, 'gain');
  assert.equal(head.body[18], 0, 'mapping family');

  const tags = all[1];
  assert.equal(tags.flags, 0);
  assert.equal(tags.granule, 0);
  assert.equal(String.fromCharCode(...tags.body.subarray(0, 8)), 'OpusTags');

  const audio = all.slice(2);
  assert.deepEqual(
    audio.map((p) => p.granule),
    [50 * 960, 100 * 960, 120 * 960]
  );
  assert.deepEqual(
    audio.map((p) => p.segments.length),
    [50, 50, 20]
  );
  assert.deepEqual(
    audio.map((p) => p.flags),
    [0, 0, 0x04]
  );
  assert.deepEqual(
    all.map((p) => p.sequence),
    [0, 1, 2, 3, 4]
  );
  assert.deepEqual(audio[0].body.subarray(0, 4), packets[0]);
  assert.deepEqual(audio[2].body.subarray(76, 80), packets[119]);
});

test('muxOggOpus laces packets of 255 bytes and more with a terminating segment', () => {
  const file = muxOggOpus([
    new Uint8Array(255).fill(1),
    new Uint8Array(600).fill(2),
    new Uint8Array(10).fill(3),
  ]);
  const [audio] = pages(file).slice(2);
  assert.deepEqual(audio.segments, [255, 0, 255, 255, 90, 10]);
  assert.equal(audio.body.length, 255 + 600 + 10);
  assert.equal(sniff(file), 'audio/ogg');
});
