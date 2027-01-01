// scripts/diary-recover.mjs is the way back into the diary without a passkey:
// a backup plus the recovery private key must give back every entry as
// Markdown, one file per day in a chosen zone, and plaintext must never be
// written into a checkout of this public repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  audioAad,
  entryAad,
  generateRecoveryKeyPair,
  importDataKey,
  newDataKeyBytes,
  newEntryId,
  photoAad,
  seal,
  sealBytes,
  videoAad,
  wrapForRecovery,
} from '@/lib/diary/crypto.mjs';
import { isoIn, wallToMs } from '@/lib/diary/day';
import { recoverDiary } from '../scripts/diary-recover.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts', 'diary-recover.mjs');
const KOLKATA = 'Asia/Kolkata';

// Kolkata wall times. 00:20 on the 11th is 18:50 UTC on the 10th, so it
// moves day when the zone changes.
const WRITTEN = [
  {
    wall: '2026-12-11T07:42',
    text: 'tea, then **work**\n\n- [ ] call home',
    via: 'instinct',
  },
  { wall: '2026-12-10T09:15', text: 'it was cold', via: 'instinct' },
  { wall: '2026-12-11T00:20', text: 'could not sleep', via: 'phone' },
  { wall: '2026-12-10T21:40', text: '## a heading, verbatim', via: 'phone' },
];

const KOLKATA_FILES = {
  '2026-12-10.md': [
    '# thursday, december 10, 2026',
    '',
    '## 9:15 am',
    '',
    'it was cold',
    '',
    '_via instinct_',
    '',
    '## 9:40 pm',
    '',
    '## a heading, verbatim',
    '',
    '_via phone_',
    '',
  ].join('\n'),
  '2026-12-11.md': [
    '# friday, december 11, 2026',
    '',
    '## 12:20 am',
    '',
    'could not sleep',
    '',
    '_via phone_',
    '',
    '## 7:42 am',
    '',
    'tea, then **work**',
    '',
    '- [ ] call home',
    '',
    '_via instinct_',
    '',
  ].join('\n'),
};

const UTC_FILES = {
  '2026-12-10.md': [
    '# thursday, december 10, 2026',
    '',
    '## 3:45 am',
    '',
    'it was cold',
    '',
    '_via instinct_',
    '',
    '## 4:10 pm',
    '',
    '## a heading, verbatim',
    '',
    '_via phone_',
    '',
    '## 6:50 pm',
    '',
    'could not sleep',
    '',
    '_via phone_',
    '',
  ].join('\n'),
  '2026-12-11.md': [
    '# friday, december 11, 2026',
    '',
    '## 2:12 am',
    '',
    'tea, then **work**',
    '',
    '- [ ] call home',
    '',
    '_via instinct_',
    '',
  ].join('\n'),
};

/** A diary written the way an agent writes one, exported the way the server does. */
async function makeDiary() {
  const { publicJwk, privateJwk } = await generateRecoveryKeyPair();
  const raw = newDataKeyBytes();
  const recovery = await wrapForRecovery(publicJwk, raw);
  const key = await importDataKey(raw);
  const entries: { id: string; v: 1; iv: string; ct: string; a: number }[] = [];
  const ids: Record<string, string> = {};
  // Out of time order on purpose: recovery sorts by instant.
  for (const { wall, text, via } of WRITTEN) {
    const id = newEntryId();
    const a = wallToMs(wall, KOLKATA);
    const plain = JSON.stringify({ v: 1, text, at: isoIn(a, KOLKATA), via });
    entries.push({ id, v: 1, a, ...(await seal(key, plain, entryAad(id))) });
    ids[wall] = id;
  }
  const exportObj = {
    v: 2,
    exportedAt: new Date().toISOString(),
    recovery,
    keys: { cidhash: { v: 1, iv: 'aaaa', ct: 'bbbb', at: Date.now() } },
    entries,
  };
  return { exportObj, privateJwk, ids, key };
}

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function setup(t: { after: (fn: () => void) => void }, exportObj: unknown) {
  const exportPath = join(tempDir(t, 'diary-recover-in-'), 'diary.json');
  writeFileSync(exportPath, JSON.stringify(exportObj));
  const outDir = join(tempDir(t, 'diary-recover-out-'), 'pages');
  return { exportPath, outDir };
}

// The child sees only PATH, the key and what a test adds. The cast is for
// Next's ProcessEnv typing, which makes NODE_ENV required.
function runCli(
  args: string[],
  privateJwk?: JsonWebKey,
  extraEnv: Record<string, string> = {}
) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', ...extraEnv };
  if (privateJwk) env.DIARY_RECOVERY_PRIVATE_KEY = JSON.stringify(privateJwk);
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: tmpdir(),
    env: env as NodeJS.ProcessEnv,
    encoding: 'utf8',
  });
}

function readAll(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort())
    out[name] = readFileSync(join(dir, name), 'utf8');
  return out;
}

test('recoverDiary groups entries by day in the zone, oldest first', async () => {
  const { exportObj, privateJwk } = await makeDiary();
  const kolkata = await recoverDiary(exportObj, privateJwk, KOLKATA);
  assert.deepEqual(kolkata, {
    pages: [
      { day: '2026-12-10', markdown: KOLKATA_FILES['2026-12-10.md'] },
      { day: '2026-12-11', markdown: KOLKATA_FILES['2026-12-11.md'] },
    ],
    entries: 4,
    failed: [],
    photos: 0,
    missingPhotos: 0,
    failedPhotos: [],
    audio: 0,
    missingAudio: 0,
    failedAudio: [],
    videos: 0,
    missingVideos: 0,
    failedVideos: [],
  });
  const utc = await recoverDiary(exportObj, privateJwk, 'UTC');
  assert.deepEqual(
    utc.pages.map((p) => [p.day, p.markdown]),
    [
      ['2026-12-10', UTC_FILES['2026-12-10.md']],
      ['2026-12-11', UTC_FILES['2026-12-11.md']],
    ]
  );
});

test('recoverDiary throws without a recovery record, with another key or a v1 export', async () => {
  const { exportObj, privateJwk } = await makeDiary();
  await assert.rejects(
    recoverDiary({ ...exportObj, recovery: null }, privateJwk, KOLKATA)
  );
  const other = await generateRecoveryKeyPair();
  await assert.rejects(
    recoverDiary(exportObj, other.privateJwk, KOLKATA),
    /this recovery key does not match the diary/
  );
  await assert.rejects(
    recoverDiary({ ...exportObj, v: 1 }, privateJwk, KOLKATA),
    /export version 1/
  );
});

test('the CLI writes one private Markdown file per day and prints counts only', async (t) => {
  const { exportObj, privateJwk } = await makeDiary();
  const { exportPath, outDir } = await setup(t, exportObj);

  const run = runCli([exportPath, outDir, '--tz', KOLKATA], privateJwk);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /recovered 4 entries in 2 days to /);
  assert.doesNotMatch(run.stdout + run.stderr, /cold|sleep|tea|instinct|phone/);

  assert.deepEqual(readAll(outDir), KOLKATA_FILES);
  assert.equal(statSync(outDir).mode & 0o777, 0o700);
  for (const name of Object.keys(KOLKATA_FILES)) {
    assert.equal(statSync(join(outDir, name)).mode & 0o777, 0o600);
  }
});

test('--tz changes the grouping, and the default is the machine zone', async (t) => {
  const { exportObj, privateJwk } = await makeDiary();
  const { exportPath, outDir } = await setup(t, exportObj);
  const run = runCli([exportPath, outDir, '--tz', 'UTC'], privateJwk);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(readAll(outDir), UTC_FILES);

  const other = join(tempDir(t, 'diary-recover-out-'), 'pages');
  const byDefault = runCli([exportPath, other], privateJwk, { TZ: KOLKATA });
  assert.equal(byDefault.status, 0, byDefault.stderr);
  assert.deepEqual(readAll(other), KOLKATA_FILES);
});

test('the CLI refuses an unknown zone and writes nothing', async (t) => {
  const { exportObj, privateJwk } = await makeDiary();
  const { exportPath, outDir } = await setup(t, exportObj);
  const run = runCli([exportPath, outDir, '--tz', 'Mars/Olympus_Mons'], privateJwk);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /time zone/);
  assert.equal(existsSync(outDir), false);
});

test('the CLI refuses a v1 export and writes nothing', async (t) => {
  const { exportObj, privateJwk } = await makeDiary();
  const { exportPath, outDir } = await setup(t, { ...exportObj, v: 1 });
  const run = runCli([exportPath, outDir, '--tz', KOLKATA], privateJwk);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /export version 1/);
  assert.equal(existsSync(outDir), false);
});

test('the CLI refuses an out dir inside the repo and writes nothing', async (t) => {
  const { exportObj, privateJwk } = await makeDiary();
  const { exportPath } = await setup(t, exportObj);
  const outDir = join(ROOT, 'tmp-recover-test');
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const run = runCli([exportPath, outDir, '--tz', KOLKATA], privateJwk);
  assert.equal(run.status, 2);
  assert.equal(existsSync(outDir), false);
});

test('the CLI refuses an out dir that is not empty', async (t) => {
  const { exportObj, privateJwk } = await makeDiary();
  const { exportPath, outDir } = await setup(t, exportObj);
  mkdirSync(outDir);
  writeFileSync(join(outDir, 'keep.txt'), 'x');

  const run = runCli([exportPath, outDir, '--tz', KOLKATA], privateJwk);
  assert.equal(run.status, 2);
  assert.deepEqual(readdirSync(outDir), ['keep.txt']);
});

test('the CLI with another recovery key fails and writes nothing', async (t) => {
  const { exportObj } = await makeDiary();
  const other = await generateRecoveryKeyPair();
  const { exportPath, outDir } = await setup(t, exportObj);

  const run = runCli([exportPath, outDir, '--tz', KOLKATA], other.privateJwk);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /does not match/);
  assert.equal(existsSync(outDir), false);
});

test('the CLI without a key fails and writes nothing', async (t) => {
  const { exportObj } = await makeDiary();
  const { exportPath, outDir } = await setup(t, exportObj);

  const run = runCli([exportPath, outDir, '--tz', KOLKATA]);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /DIARY_RECOVERY_PRIVATE_KEY/);
  assert.equal(existsSync(outDir), false);
});

test('an unreadable entry is listed by id and the rest are still written', async (t) => {
  const { exportObj, privateJwk, ids } = await makeDiary();
  const bad = exportObj.entries.find((e) => e.id === ids['2026-12-11T00:20']);
  assert.ok(bad);
  bad.ct = (bad.ct[0] === 'A' ? 'B' : 'A') + bad.ct.slice(1);
  const { exportPath, outDir } = await setup(t, exportObj);

  const run = runCli([exportPath, outDir, '--tz', KOLKATA], privateJwk);
  assert.equal(run.status, 1);
  assert.match(run.stdout, /recovered 3 entries in 2 days to /);
  assert.match(run.stderr, new RegExp(`1 entries failed: ${bad.id}`));
  const files = readAll(outDir);
  assert.equal(files['2026-12-10.md'], KOLKATA_FILES['2026-12-10.md']);
  assert.doesNotMatch(files['2026-12-11.md'], /12:20 am/);
  assert.match(files['2026-12-11.md'], /## 7:42 am/);
});

test('nothing in an export reaches the terminal but ids and printable text', async (t) => {
  const { exportObj, privateJwk } = await makeDiary();
  const { id: _, ...sealed } = exportObj.entries[0];
  const planted = {
    ...exportObj,
    entries: [...exportObj.entries, { ...sealed, id: '\u001b[2J\u001b]0;x\u0007' }],
  };
  const { exportPath, outDir } = await setup(t, planted);
  const run = runCli([exportPath, outDir, '--tz', KOLKATA], privateJwk);
  assert.equal(run.status, 1);
  assert.match(run.stdout, /recovered 4 entries/);
  assert.equal(run.stderr, '1 entries failed: invalid id\n');

  // Nor a version, or a broken file, quoted in the reason it stops.
  const other = await setup(t, { ...exportObj, v: '\u001b[2J' });
  const broken = await setup(t, exportObj);
  writeFileSync(broken.exportPath, '\u001b[2J');
  for (const path of [other.exportPath, broken.exportPath]) {
    const stopped = runCli([path, outDir + '-none'], privateJwk);
    assert.equal(stopped.status, 1);
    assert.match(stopped.stderr, /^cannot recover: [\x20-\x7e]+\n$/);
  }
});

// On 2026-12-12 (Kolkata): an entry with text and two photos, then one with
// a photo and no text.
const PHOTO_DAY = '2026-12-12.md';

/** makeDiary plus entries with photos, exported the way the server does. */
async function makePhotoDiary() {
  const diary = await makeDiary();
  const { exportObj, key } = diary;
  const shots = [
    { t: 'image/jpeg', ext: 'jpg', wall: '2026-12-12T08:05', text: 'lunch' },
    { t: 'image/webp', ext: 'webp', wall: '2026-12-12T08:05', text: 'lunch' },
    { t: 'image/heic', ext: 'heic', wall: '2026-12-12T21:30', text: '' },
  ].map((s) => ({
    ...s,
    id: newEntryId(),
    plain: crypto.getRandomValues(new Uint8Array(3000)),
  }));
  const objects: Record<string, Uint8Array<ArrayBuffer>> = {};
  for (const s of shots) objects[s.id] = await sealBytes(key, s.plain, photoAad(s.id));
  const records = [];
  for (const wall of ['2026-12-12T08:05', '2026-12-12T21:30']) {
    const id = newEntryId();
    const a = wallToMs(wall, KOLKATA);
    const mine = shots.filter((s) => s.wall === wall);
    const plain = JSON.stringify({
      v: 1,
      text: mine[0].text,
      at: isoIn(a, KOLKATA),
      via: 'instinct',
      photos: mine.map((s) => ({ id: s.id, t: s.t, w: 0, h: 0 })),
    });
    exportObj.entries.push({ id, v: 1, a, ...(await seal(key, plain, entryAad(id))) });
    records.push(
      ...mine.map((s) => ({
        id: s.id,
        v: 1,
        e: id,
        b: objects[s.id].length,
        t: s.t,
        w: 0,
        h: 0,
        at: a,
      }))
    );
  }
  return { ...diary, exportObj: { ...exportObj, photos: records }, shots, objects };
}

/** The 2026-12-12 page, each photo either linked or noted as not recovered. */
function photoPage(shots: { id: string; ext: string }[], recovered: string[]) {
  const line = (s: { id: string; ext: string }) =>
    recovered.includes(s.id)
      ? `![photo](${s.id}.${s.ext})`
      : `_photo ${s.id} not recovered_`;
  return [
    '# saturday, december 12, 2026',
    '',
    '## 8:05 am',
    '',
    'lunch',
    '',
    line(shots[0]),
    line(shots[1]),
    '',
    '_via instinct_',
    '',
    '## 9:30 pm',
    '',
    line(shots[2]),
    '',
    '_via instinct_',
    '',
  ].join('\n');
}

async function setupPhotos(
  t: { after: (fn: () => void) => void },
  objects: Record<string, Uint8Array>
) {
  const dir = tempDir(t, 'diary-recover-photos-');
  for (const [id, body] of Object.entries(objects)) writeFileSync(join(dir, id), body);
  return dir;
}

test('recoverDiary decrypts each photo to identical bytes and links it from its entry', async () => {
  const { exportObj, privateJwk, shots, objects } = await makePhotoDiary();
  const written = new Map<string, Uint8Array>();
  const result = await recoverDiary(exportObj, privateJwk, KOLKATA, {
    read: (id) => objects[id] ?? null,
    write: (file, bytes) => written.set(file, bytes),
  });
  assert.equal(result.entries, 6);
  assert.deepEqual(result.failed, []);
  assert.equal(result.photos, 3);
  assert.equal(result.missingPhotos, 0);
  assert.deepEqual(result.failedPhotos, []);
  assert.deepEqual(
    result.pages.find((p) => p.day === '2026-12-12')?.markdown,
    photoPage(
      shots,
      shots.map((s) => s.id)
    )
  );
  assert.deepEqual(new Map(shots.map((s) => [`${s.id}.${s.ext}`, s.plain])), written);
});

test('the CLI with --photos writes each photo next to its day, private, byte for byte', async (t) => {
  const { exportObj, privateJwk, shots, objects } = await makePhotoDiary();
  const { exportPath, outDir } = await setup(t, exportObj);
  const photosDir = await setupPhotos(t, objects);

  const run = runCli(
    [exportPath, outDir, '--tz', KOLKATA, '--photos', photosDir],
    privateJwk
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /recovered 6 entries in 3 days to /);
  assert.match(run.stdout, /recovered 3 photos/);
  assert.doesNotMatch(run.stdout + run.stderr, /lunch|instinct/);

  const files = readAll(outDir);
  assert.equal(
    files[PHOTO_DAY],
    photoPage(
      shots,
      shots.map((s) => s.id)
    )
  );
  for (const s of shots) {
    const file = join(outDir, `${s.id}.${s.ext}`);
    assert.deepEqual(new Uint8Array(readFileSync(file)), s.plain);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
});

test('a photo missing from --photos is counted and the run still succeeds', async (t) => {
  const { exportObj, privateJwk, shots, objects } = await makePhotoDiary();
  const { exportPath, outDir } = await setup(t, exportObj);
  const rest = { ...objects };
  delete rest[shots[1].id];
  const photosDir = await setupPhotos(t, rest);

  const run = runCli(
    [exportPath, outDir, '--tz', KOLKATA, '--photos', photosDir],
    privateJwk
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /recovered 2 photos/);
  assert.match(run.stdout, /1 photos missing from /);
  assert.equal(readAll(outDir)[PHOTO_DAY], photoPage(shots, [shots[0].id, shots[2].id]));
  assert.equal(existsSync(join(outDir, `${shots[1].id}.webp`)), false);
});

test('a tampered photo fails alone: its id is listed, everything else is written', async (t) => {
  const { exportObj, privateJwk, shots, objects } = await makePhotoDiary();
  const { exportPath, outDir } = await setup(t, exportObj);
  const bad = objects[shots[0].id].slice();
  bad[40] ^= 1;
  const photosDir = await setupPhotos(t, { ...objects, [shots[0].id]: bad });

  const run = runCli(
    [exportPath, outDir, '--tz', KOLKATA, '--photos', photosDir],
    privateJwk
  );
  assert.equal(run.status, 1);
  assert.match(run.stdout, /recovered 6 entries in 3 days to /);
  assert.match(run.stdout, /recovered 2 photos/);
  assert.match(run.stderr, new RegExp(`1 photos failed: ${shots[0].id}`));
  const files = readAll(outDir);
  assert.equal(files[PHOTO_DAY], photoPage(shots, [shots[1].id, shots[2].id]));
  assert.equal(files['2026-12-10.md'], KOLKATA_FILES['2026-12-10.md']);
  assert.equal(existsSync(join(outDir, `${shots[0].id}.jpg`)), false);
  for (const s of shots.slice(1)) {
    assert.deepEqual(
      new Uint8Array(readFileSync(join(outDir, `${s.id}.${s.ext}`))),
      s.plain
    );
  }
});

test('without --photos the entries are written and their photos counted as not recovered', async (t) => {
  const { exportObj, privateJwk, shots } = await makePhotoDiary();
  const { exportPath, outDir } = await setup(t, exportObj);

  const run = runCli([exportPath, outDir, '--tz', KOLKATA], privateJwk);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /3 photos not recovered; add them with --photos <dir>/);
  const files = readAll(outDir);
  assert.deepEqual(Object.keys(files), ['2026-12-10.md', '2026-12-11.md', PHOTO_DAY]);
  assert.equal(files[PHOTO_DAY], photoPage(shots, []));
});

test('the CLI refuses a --photos path that is not a directory and writes nothing', async (t) => {
  const { exportObj, privateJwk } = await makePhotoDiary();
  const { exportPath, outDir } = await setup(t, exportObj);

  const run = runCli(
    [
      exportPath,
      outDir,
      '--tz',
      KOLKATA,
      '--photos',
      join(tmpdir(), 'no-such-photos-dir'),
    ],
    privateJwk
  );
  assert.equal(run.status, 2);
  assert.match(run.stderr, /--photos/);
  assert.equal(existsSync(outDir), false);
});

// On 2026-12-13 (Kolkata): an entry with text, a voice note and a photo, then
// one with two audio files and nothing else. Recovery never sniffs, so the
// bytes are random behind a container's magic.
const AUDIO_DAY = '2026-12-13.md';

/** makeDiary plus entries with audio, exported the way the server does. */
async function makeAudioDiary() {
  const diary = await makeDiary();
  const { exportObj, key } = diary;
  const magic = (head: string, size: number) => {
    const bytes = crypto.getRandomValues(new Uint8Array(size));
    bytes.set(new TextEncoder().encode(head));
    return bytes;
  };
  const files = [
    { kind: 'audio', t: 'audio/ogg', ext: 'ogg', wall: '2026-12-13T08:05', head: 'OggS' },
    { kind: 'photo', t: 'image/jpeg', ext: 'jpg', wall: '2026-12-13T08:05', head: '' },
    { kind: 'audio', t: 'audio/ogg', ext: 'ogg', wall: '2026-12-13T21:30', head: 'OggS' },
    { kind: 'audio', t: 'audio/mpeg', ext: 'mp3', wall: '2026-12-13T21:30', head: 'ID3' },
  ].map((f) => ({ ...f, id: newEntryId(), plain: magic(f.head, 5000) }));
  const objects: Record<string, Uint8Array<ArrayBuffer>> = {};
  for (const f of files) {
    const aad = f.kind === 'audio' ? audioAad(f.id) : photoAad(f.id);
    objects[f.id] = await sealBytes(key, f.plain, aad);
  }
  const records = [];
  for (const [wall, text] of [
    ['2026-12-13T08:05', 'walk'],
    ['2026-12-13T21:30', ''],
  ]) {
    const id = newEntryId();
    const a = wallToMs(wall, KOLKATA);
    const mine = files.filter((f) => f.wall === wall);
    const photos = mine.filter((f) => f.kind === 'photo');
    const plain = JSON.stringify({
      v: 1,
      text,
      at: isoIn(a, KOLKATA),
      via: 'instinct',
      ...(photos.length > 0 && {
        photos: photos.map((f) => ({ id: f.id, t: f.t, w: 0, h: 0 })),
      }),
      audio: mine.filter((f) => f.kind === 'audio').map((f) => ({ id: f.id, t: f.t })),
    });
    exportObj.entries.push({ id, v: 1, a, ...(await seal(key, plain, entryAad(id))) });
    records.push(
      ...mine.map((f) => ({
        id: f.id,
        v: 1,
        e: id,
        b: objects[f.id].length,
        t: f.t,
        w: 0,
        h: 0,
        at: a,
      }))
    );
  }
  const voice = files.filter((f) => f.kind === 'audio');
  return {
    ...diary,
    exportObj: { ...exportObj, photos: records },
    files,
    voice,
    objects,
  };
}

/** The 2026-12-13 page, each file either linked or noted as not recovered. */
function audioPage(
  files: { kind: string; id: string; ext: string }[],
  recovered: string[]
) {
  const line = (f: { kind: string; id: string; ext: string }) => {
    if (!recovered.includes(f.id)) return `_${f.kind} ${f.id} not recovered_`;
    const file = `${f.id}.${f.ext}`;
    return f.kind === 'audio' ? `[audio](${file})` : `![photo](${file})`;
  };
  return [
    '# sunday, december 13, 2026',
    '',
    '## 8:05 am',
    '',
    'walk',
    '',
    line(files[0]),
    line(files[1]),
    '',
    '_via instinct_',
    '',
    '## 9:30 pm',
    '',
    line(files[2]),
    line(files[3]),
    '',
    '_via instinct_',
    '',
  ].join('\n');
}

test('recoverDiary decrypts each audio file to identical bytes and links it after the text', async () => {
  const { exportObj, privateJwk, files, objects } = await makeAudioDiary();
  const written = new Map<string, Uint8Array>();
  const result = await recoverDiary(exportObj, privateJwk, KOLKATA, {
    read: (id) => objects[id] ?? null,
    write: (file, bytes) => written.set(file, bytes),
  });
  assert.equal(result.entries, 6);
  assert.deepEqual(result.failed, []);
  assert.equal(result.photos, 1);
  assert.equal(result.audio, 3);
  assert.equal(result.missingAudio, 0);
  assert.deepEqual(result.failedAudio, []);
  assert.equal(
    result.pages.find((p) => p.day === '2026-12-13')?.markdown,
    audioPage(
      files,
      files.map((f) => f.id)
    )
  );
  assert.deepEqual(new Map(files.map((f) => [`${f.id}.${f.ext}`, f.plain])), written);
});

test('an audio object sealed under the photo label does not open as audio', async () => {
  const { exportObj, privateJwk, key, voice, objects } = await makeAudioDiary();
  const asPhoto = await sealBytes(key, voice[0].plain, photoAad(voice[0].id));
  const result = await recoverDiary(exportObj, privateJwk, KOLKATA, {
    read: (id) => (id === voice[0].id ? asPhoto : (objects[id] ?? null)),
    write: () => {},
  });
  assert.deepEqual(result.failedAudio, [voice[0].id]);
  assert.equal(result.audio, 2);
});

test('the CLI with --photos writes each audio file next to its day, private, byte for byte', async (t) => {
  const { exportObj, privateJwk, files, voice, objects } = await makeAudioDiary();
  const { exportPath, outDir } = await setup(t, exportObj);
  const photosDir = await setupPhotos(t, objects);

  const run = runCli(
    [exportPath, outDir, '--tz', KOLKATA, '--photos', photosDir],
    privateJwk
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /recovered 6 entries in 3 days to /);
  assert.match(run.stdout, /recovered 1 photos/);
  assert.match(run.stdout, /recovered 3 audio files/);
  assert.doesNotMatch(run.stdout + run.stderr, /walk|instinct/);

  const out = readAll(outDir);
  assert.equal(
    out[AUDIO_DAY],
    audioPage(
      files,
      files.map((f) => f.id)
    )
  );
  assert.equal(voice[0].ext, 'ogg');
  for (const f of voice) {
    const file = join(outDir, `${f.id}.${f.ext}`);
    assert.deepEqual(new Uint8Array(readFileSync(file)), f.plain);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
});

test('an audio file missing from --photos is counted and the run still succeeds', async (t) => {
  const { exportObj, privateJwk, files, voice, objects } = await makeAudioDiary();
  const { exportPath, outDir } = await setup(t, exportObj);
  const rest = { ...objects };
  delete rest[voice[2].id];
  const photosDir = await setupPhotos(t, rest);

  const run = runCli(
    [exportPath, outDir, '--tz', KOLKATA, '--photos', photosDir],
    privateJwk
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /recovered 2 audio files/);
  assert.match(run.stdout, /1 audio files missing from /);
  assert.equal(
    readAll(outDir)[AUDIO_DAY],
    audioPage(
      files,
      files.filter((f) => f.id !== voice[2].id).map((f) => f.id)
    )
  );
  assert.equal(existsSync(join(outDir, `${voice[2].id}.mp3`)), false);
});

test('a tampered audio file fails alone: its id is listed, everything else is written', async (t) => {
  const { exportObj, privateJwk, files, voice, objects } = await makeAudioDiary();
  const { exportPath, outDir } = await setup(t, exportObj);
  const bad = objects[voice[0].id].slice();
  bad[40] ^= 1;
  const photosDir = await setupPhotos(t, { ...objects, [voice[0].id]: bad });

  const run = runCli(
    [exportPath, outDir, '--tz', KOLKATA, '--photos', photosDir],
    privateJwk
  );
  assert.equal(run.status, 1);
  assert.match(run.stdout, /recovered 6 entries in 3 days to /);
  assert.match(run.stdout, /recovered 1 photos/);
  assert.match(run.stdout, /recovered 2 audio files/);
  assert.match(run.stderr, new RegExp(`1 audio files failed: ${voice[0].id}`));
  assert.doesNotMatch(run.stderr, /photos failed/);
  const out = readAll(outDir);
  assert.equal(
    out[AUDIO_DAY],
    audioPage(
      files,
      files.slice(1).map((f) => f.id)
    )
  );
  assert.equal(out['2026-12-10.md'], KOLKATA_FILES['2026-12-10.md']);
  assert.equal(existsSync(join(outDir, `${voice[0].id}.ogg`)), false);
  for (const f of files.slice(1)) {
    assert.deepEqual(
      new Uint8Array(readFileSync(join(outDir, `${f.id}.${f.ext}`))),
      f.plain
    );
  }
});

test('without --photos the audio files are counted as not recovered', async (t) => {
  const { exportObj, privateJwk, files } = await makeAudioDiary();
  const { exportPath, outDir } = await setup(t, exportObj);

  const run = runCli([exportPath, outDir, '--tz', KOLKATA], privateJwk);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /3 audio files not recovered; add them with --photos <dir>/);
  const out = readAll(outDir);
  assert.deepEqual(Object.keys(out), ['2026-12-10.md', '2026-12-11.md', AUDIO_DAY]);
  assert.equal(out[AUDIO_DAY], audioPage(files, []));
});

// On 2026-12-14 (Kolkata): a recording, a video in three sealed parts with a
// poster and no text, and a text entry beside it. The parts are the sizes the
// page cuts: two full ones and a short tail.
const VIDEO_DAY = '2026-12-14.md';
const PART_PLAIN = 4 * 1024 * 1024 - 28;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** makeDiary plus a recorded video and a text entry, exported the way the server does. */
async function makeVideoDiary() {
  const diary = await makeDiary();
  const { exportObj, key } = diary;
  const plain = new Uint8Array(2 * PART_PLAIN + 1000);
  // getRandomValues fills at most 65 536 bytes a call.
  for (let at = 0; at < plain.length; at += 65_536) {
    crypto.getRandomValues(plain.subarray(at, at + 65_536));
  }
  const parts = [0, 1, 2].map((i) => ({
    id: newEntryId(),
    plain: plain.slice(i * PART_PLAIN, (i + 1) * PART_PLAIN),
  }));
  assert.deepEqual(
    parts.map((p) => p.plain.length),
    [PART_PLAIN, PART_PLAIN, 1000]
  );
  const poster = { id: newEntryId(), plain: crypto.getRandomValues(new Uint8Array(900)) };
  const objects: Record<string, Uint8Array<ArrayBuffer>> = {};
  for (const p of parts) objects[p.id] = await sealBytes(key, p.plain, videoAad(p.id));
  objects[poster.id] = await sealBytes(key, poster.plain, photoAad(poster.id));

  const id = newEntryId();
  const a = wallToMs('2026-12-14T10:00', KOLKATA);
  const entry = JSON.stringify({
    v: 1,
    text: '',
    at: isoIn(a, KOLKATA),
    via: 'record',
    video: [
      {
        t: 'video/mp4',
        parts: parts.map((p) => p.id),
        ms: 65_000,
        w: 1280,
        h: 720,
        poster: { id: poster.id, t: 'image/jpeg', w: 640, h: 360 },
      },
    ],
  });
  exportObj.entries.push({ id, v: 1, a, ...(await seal(key, entry, entryAad(id))) });
  const textId = newEntryId();
  const textAt = wallToMs('2026-12-14T11:30', KOLKATA);
  const text = JSON.stringify({
    v: 1,
    text: 'after the take',
    at: isoIn(textAt, KOLKATA),
    via: 'instinct',
  });
  exportObj.entries.push({
    id: textId,
    v: 1,
    a: textAt,
    ...(await seal(key, text, entryAad(textId))),
  });
  const record = (fileId: string, t: string, extra: object) => ({
    id: fileId,
    v: 1,
    e: id,
    b: objects[fileId].length,
    t,
    at: a,
    ...extra,
  });
  const records = [
    ...parts.map((p) => record(p.id, 'video/mp4', { w: 0, h: 0, k: 'v' })),
    record(poster.id, 'image/jpeg', { w: 640, h: 360 }),
  ];
  return {
    ...diary,
    exportObj: { ...exportObj, photos: records },
    parts,
    poster,
    objects,
    sha: sha256(plain),
  };
}

/** The 2026-12-14 page, the video linked or noted as not recovered. */
function videoPage(first: string, recovered: boolean) {
  return [
    '# monday, december 14, 2026',
    '',
    '## 10:00 am',
    '',
    recovered ? `[video](${first}.mp4)` : `_video ${first} not recovered_`,
    '',
    '_via record_',
    '',
    '## 11:30 am',
    '',
    'after the take',
    '',
    '_via instinct_',
    '',
  ].join('\n');
}

test('recoverDiary joins a video’s parts in order into one file and writes no poster', async () => {
  const { exportObj, privateJwk, parts, objects, sha } = await makeVideoDiary();
  const written = new Map<string, Uint8Array>();
  const result = await recoverDiary(exportObj, privateJwk, KOLKATA, {
    read: (id) => objects[id] ?? null,
    write: (file, bytes) => written.set(file, bytes),
  });
  assert.equal(result.entries, 6);
  assert.deepEqual(result.failed, []);
  assert.equal(result.videos, 1);
  assert.equal(result.missingVideos, 0);
  assert.deepEqual(result.failedVideos, []);
  assert.equal(result.photos, 0);
  assert.equal(
    result.pages.find((p) => p.day === '2026-12-14')?.markdown,
    videoPage(parts[0].id, true)
  );
  assert.deepEqual([...written.keys()], [`${parts[0].id}.mp4`]);
  assert.equal(sha256(written.get(`${parts[0].id}.mp4`) ?? new Uint8Array()), sha);
});

test('a video part sealed under the photo or audio label does not open as video', async () => {
  const { exportObj, privateJwk, key, parts, objects } = await makeVideoDiary();
  for (const aad of [photoAad, audioAad]) {
    const wrong = await sealBytes(key, parts[1].plain, aad(parts[1].id));
    const written = new Map<string, Uint8Array>();
    const result = await recoverDiary(exportObj, privateJwk, KOLKATA, {
      read: (id) => (id === parts[1].id ? wrong : (objects[id] ?? null)),
      write: (file, bytes) => written.set(file, bytes),
    });
    assert.deepEqual(result.failedVideos, [parts[0].id]);
    assert.equal(result.videos, 0);
    assert.equal(written.size, 0);
  }
});

test('the CLI with --photos writes a video next to its day, private, with the same SHA-256', async (t) => {
  const { exportObj, privateJwk, parts, objects, sha } = await makeVideoDiary();
  const { exportPath, outDir } = await setup(t, exportObj);
  const photosDir = await setupPhotos(t, objects);

  const run = runCli(
    [exportPath, outDir, '--tz', KOLKATA, '--photos', photosDir],
    privateJwk
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /recovered 6 entries in 3 days to /);
  assert.match(run.stdout, /recovered 1 videos/);
  assert.doesNotMatch(run.stdout, /photos/);
  assert.doesNotMatch(run.stdout + run.stderr, /after the take|record/);

  const out = join(outDir, `${parts[0].id}.mp4`);
  assert.equal(sha256(readFileSync(out)), sha);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  // Sorted on both sides: a random id may sort before the day files.
  assert.deepEqual(
    readdirSync(outDir).sort(),
    ['2026-12-10.md', '2026-12-11.md', VIDEO_DAY, `${parts[0].id}.mp4`].sort()
  );
  assert.equal(
    readFileSync(join(outDir, VIDEO_DAY), 'utf8'),
    videoPage(parts[0].id, true)
  );
});

test('a video with a part missing from --photos is counted once and the run still succeeds', async (t) => {
  const { exportObj, privateJwk, parts, objects } = await makeVideoDiary();
  const { exportPath, outDir } = await setup(t, exportObj);
  const rest = { ...objects };
  delete rest[parts[1].id];
  const photosDir = await setupPhotos(t, rest);

  const run = runCli(
    [exportPath, outDir, '--tz', KOLKATA, '--photos', photosDir],
    privateJwk
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /recovered 6 entries in 3 days to /);
  assert.match(run.stdout, /1 videos missing from /);
  assert.doesNotMatch(run.stdout, /recovered \d+ videos/);
  const files = readAll(outDir);
  assert.deepEqual(Object.keys(files), ['2026-12-10.md', '2026-12-11.md', VIDEO_DAY]);
  assert.equal(files[VIDEO_DAY], videoPage(parts[0].id, false));
  assert.equal(files['2026-12-10.md'], KOLKATA_FILES['2026-12-10.md']);
});

test('a tampered video part fails the video alone: its first part id is listed', async (t) => {
  const { exportObj, privateJwk, parts, objects } = await makeVideoDiary();
  const { exportPath, outDir } = await setup(t, exportObj);
  const bad = objects[parts[2].id].slice();
  bad[40] ^= 1;
  const photosDir = await setupPhotos(t, { ...objects, [parts[2].id]: bad });

  const run = runCli(
    [exportPath, outDir, '--tz', KOLKATA, '--photos', photosDir],
    privateJwk
  );
  assert.equal(run.status, 1);
  assert.match(run.stdout, /recovered 6 entries in 3 days to /);
  assert.match(run.stderr, new RegExp(`1 videos failed: ${parts[0].id}`));
  assert.equal(readAll(outDir)[VIDEO_DAY], videoPage(parts[0].id, false));
  assert.equal(existsSync(join(outDir, `${parts[0].id}.mp4`)), false);
});

test('without --photos a video is counted as not recovered', async (t) => {
  const { exportObj, privateJwk, parts } = await makeVideoDiary();
  const { exportPath, outDir } = await setup(t, exportObj);

  const run = runCli([exportPath, outDir, '--tz', KOLKATA], privateJwk);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /1 videos not recovered; add them with --photos <dir>/);
  assert.equal(readAll(outDir)[VIDEO_DAY], videoPage(parts[0].id, false));
});

test('the usage text says --photos holds photo, audio and video objects', () => {
  const run = runCli([]);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /--photos <dir of photo, audio and video objects>/);
});
