// The shared shapes of a diary entry with audio (lib/diary/schema.ts,
// lib/validation.ts): what the page, the agent link and recovery all parse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  audioAad,
  importDataKey,
  newDataKeyBytes,
  newEntryId,
  photoAad,
  seal,
} from '@/lib/diary/crypto.mjs';
import {
  DIARY_AUDIO_EXT,
  DIARY_AUDIO_PER_ENTRY,
  DIARY_AUDIO_TYPES,
  DIARY_TEXT_MAX,
  DIARY_VIDEO_EXT,
  DIARY_VIDEO_PARTS_MAX,
  DIARY_VIDEO_PER_ENTRY,
  diaryEntryPlainSchema,
  isAudioType,
} from '@/lib/diary/schema';
import {
  DIARY_ENTRY_CT_MAX,
  DIARY_VIDEO_UPLOAD_MAX,
  DIARY_VIDEO_UPLOAD_PARTS_MAX,
  DIARY_VIDEO_URL_MAX,
  diaryAddEntryArgsSchema,
  diaryEntryCreateBodySchema,
  diaryOwnerFileQuerySchema,
  diaryPhotoRecordSchema,
} from '@/lib/validation';

const base = { v: 1 as const, at: '2026-12-12T09:30:00+01:00', via: 'agent' };
const audioRef = (t: string = 'audio/ogg') => ({ id: newEntryId(), t });
const photoRef = () => ({ id: newEntryId(), t: 'image/jpeg', w: 4000, h: 3000 });

test('an entry may be audio alone, and old entries still parse', () => {
  assert.equal(
    diaryEntryPlainSchema.safeParse({ ...base, text: '', audio: [audioRef()] }).success,
    true
  );
  assert.equal(diaryEntryPlainSchema.safeParse({ ...base, text: 'hi' }).success, true);
  assert.equal(
    diaryEntryPlainSchema.safeParse({ ...base, text: '', photos: [photoRef()] }).success,
    true
  );
  const empty = diaryEntryPlainSchema.safeParse({ ...base, text: '' });
  assert.equal(empty.success, false);
  assert.match(
    JSON.stringify(empty.error?.issues),
    /an entry needs text, a photo, audio or video/
  );
});

test('an entry holds at most four audio files of the listed types', () => {
  const four = Array.from({ length: DIARY_AUDIO_PER_ENTRY }, () => audioRef());
  assert.equal(DIARY_AUDIO_PER_ENTRY, 4);
  assert.equal(
    diaryEntryPlainSchema.safeParse({ ...base, text: '', audio: four }).success,
    true
  );
  for (const audio of [
    [...four, audioRef()],
    [],
    [audioRef('audio/aac')],
    [audioRef('image/jpeg')],
  ]) {
    assert.equal(
      diaryEntryPlainSchema.safeParse({ ...base, text: 'x', audio }).success,
      false,
      JSON.stringify(audio)
    );
  }
  assert.equal(
    diaryEntryPlainSchema.safeParse({
      ...base,
      text: 'x',
      audio: [{ id: 'short', t: 'audio/ogg' }],
    }).success,
    false
  );
});

test('every audio type has a file extension and is told apart from photo types', () => {
  assert.deepEqual(
    DIARY_AUDIO_TYPES.map((t) => DIARY_AUDIO_EXT[t]),
    ['ogg', 'mp3', 'wav', 'flac', 'm4a', 'mp4', 'webm', 'webm']
  );
  for (const t of DIARY_AUDIO_TYPES) assert.equal(isAudioType(t), true, t);
  for (const t of ['image/jpeg', 'image/heic', 'audio/aac', 'text/html', '']) {
    assert.equal(isAudioType(t), false, t);
  }
});

test('audio is sealed under its own label, never a photo one', () => {
  const id = newEntryId();
  assert.equal(audioAad(id), `diary/audio/v1|${id}`);
  assert.notEqual(audioAad(id), photoAad(id));
});

test('a stored file record may be a photo or an audio file, with no pixel size for audio', () => {
  const record = { v: 1, e: null, b: 1000, w: 0, h: 0, at: 1 };
  for (const t of [...DIARY_AUDIO_TYPES, 'image/jpeg']) {
    assert.equal(diaryPhotoRecordSchema.safeParse({ ...record, t }).success, true, t);
  }
  assert.equal(
    diaryPhotoRecordSchema.safeParse({ ...record, t: 'audio/aac' }).success,
    false
  );
});

test('add_entry takes audio like photos: alone, up to four, each upload once across both', () => {
  const up = () => ({ upload: newEntryId() });
  const ok = (a: unknown) => diaryAddEntryArgsSchema.safeParse(a).success;
  assert.equal(ok({ audio: [up()] }), true);
  assert.equal(
    ok({ text: 'x', photos: [up()], audio: [{ url: 'https://example.com/a.ogg' }] }),
    true
  );
  assert.equal(ok({ audio: [up(), up(), up(), up()] }), true);
  assert.equal(ok({ audio: [up(), up(), up(), up(), up()] }), false);
  assert.equal(ok({ audio: [] }), false);
  const none = diaryAddEntryArgsSchema.safeParse({ text: ' ' });
  assert.match(
    JSON.stringify(none.error?.issues),
    /text is required unless photos, audio or video are given/
  );
  const same = up();
  // A repeated upload is named in the list it was repeated in.
  const repeatedIn = (a: unknown) =>
    diaryAddEntryArgsSchema
      .safeParse(a)
      .error?.issues.filter((i) => i.message === 'each upload may be attached once')
      .map((i) => i.path.join('.'));
  assert.deepEqual(repeatedIn({ photos: [same, same] }), ['photos']);
  assert.deepEqual(repeatedIn({ audio: [same, same] }), ['audio']);
  assert.deepEqual(repeatedIn({ photos: [same], audio: [same] }), ['audio']);
  assert.deepEqual(repeatedIn({ photos: [same, same], audio: [up()] }), ['photos']);
});

test('the longest ordinary entry with four photos and four audio files fits the stored size', async () => {
  const key = await importDataKey(newDataKeyBytes());
  const plain = {
    ...base,
    text: 'a'.repeat(DIARY_TEXT_MAX),
    photos: Array.from({ length: 4 }, photoRef),
    audio: Array.from({ length: 4 }, () => audioRef('video/webm')),
  };
  assert.equal(diaryEntryPlainSchema.safeParse(plain).success, true);
  const sealed = await seal(key, JSON.stringify(plain), 'diary/entry/v2|x');
  assert.ok(sealed.ct.length <= DIARY_ENTRY_CT_MAX, String(sealed.ct.length));
});

const videoRef = (parts = 3) => ({
  t: 'video/mp4' as const,
  parts: Array.from({ length: parts }, newEntryId),
  ms: 65_000,
  w: 1280,
  h: 720,
});

test('an entry may be one video alone, and entries without video parse as before', () => {
  assert.equal(
    diaryEntryPlainSchema.safeParse({ ...base, text: '', video: [videoRef()] }).success,
    true
  );
  assert.equal(
    diaryEntryPlainSchema.safeParse({
      ...base,
      text: '',
      video: [{ ...videoRef(1), poster: photoRef() }],
    }).success,
    true
  );
  assert.equal(diaryEntryPlainSchema.safeParse({ ...base, text: 'x' }).success, true);
  assert.equal(
    diaryEntryPlainSchema.safeParse({ ...base, text: '', photos: [photoRef()] }).success,
    true
  );
});

test('an entry holds one video of at most eighty well-formed parts', () => {
  assert.equal(DIARY_VIDEO_PER_ENTRY, 1);
  assert.equal(DIARY_VIDEO_PARTS_MAX, 80);
  for (const video of [
    [videoRef(), videoRef()],
    [videoRef(81)],
    [videoRef(0)],
    [{ ...videoRef(1), parts: ['short'] }],
    [{ ...videoRef(1), t: 'audio/ogg' }],
    [{ ...videoRef(1), ms: -1 }],
    [],
  ]) {
    assert.equal(
      diaryEntryPlainSchema.safeParse({ ...base, text: 'x', video }).success,
      false,
      JSON.stringify(video).slice(0, 80)
    );
  }
  assert.equal(
    diaryEntryPlainSchema.safeParse({ ...base, text: '', video: [videoRef(80)] }).success,
    true
  );
  assert.deepEqual(DIARY_VIDEO_EXT, { 'video/mp4': 'mp4', 'video/webm': 'webm' });
});

test('a recorded entry with the longest video fits the stored size', async () => {
  const key = await importDataKey(newDataKeyBytes());
  const plain = {
    ...base,
    text: '',
    via: 'record',
    video: [{ ...videoRef(80), poster: photoRef() }],
  };
  assert.equal(diaryEntryPlainSchema.safeParse(plain).success, true);
  const sealed = await seal(key, JSON.stringify(plain), 'diary/entry/v2|x');
  assert.ok(sealed.ct.length <= DIARY_ENTRY_CT_MAX, String(sealed.ct.length));
});

test('a stored file record may mark a video part, and nothing else', () => {
  const record = { v: 1, e: null, b: 4 * 1024 * 1024, t: 'video/mp4', w: 0, h: 0, at: 1 };
  assert.equal(diaryPhotoRecordSchema.safeParse({ ...record, k: 'v' }).success, true);
  assert.equal(diaryPhotoRecordSchema.safeParse(record).success, true);
  assert.equal(diaryPhotoRecordSchema.safeParse({ ...record, k: 'a' }).success, false);
});

test("the owner's sealed entry lists between one and eighty-one files, each once", () => {
  const body = (files: string[]) => ({
    id: newEntryId(),
    iv: 'A'.repeat(16),
    ct: 'A'.repeat(100),
    a: Date.now(),
    files,
  });
  const ok = (b: unknown) => diaryEntryCreateBodySchema.safeParse(b).success;
  assert.equal(ok(body([newEntryId()])), true);
  assert.equal(ok(body(Array.from({ length: 81 }, newEntryId))), true);
  assert.equal(ok(body(Array.from({ length: 82 }, newEntryId))), false);
  assert.equal(ok(body([])), false);
  assert.equal(ok(body(['short'])), false);
  const same = newEntryId();
  const repeated = diaryEntryCreateBodySchema.safeParse(body([same, same]));
  assert.equal(repeated.success, false);
  assert.match(JSON.stringify(repeated.error?.issues), /each file once/);
  assert.equal(ok({ ...body([newEntryId()]), extra: 1 }), false);
});

test("the owner's file query takes a video type or a JPEG poster", () => {
  const q = (o: Record<string, string>) => diaryOwnerFileQuerySchema.safeParse(o);
  assert.deepEqual(q({ t: 'video/mp4' }).data, { t: 'video/mp4', w: 0, h: 0 });
  assert.deepEqual(q({ t: 'image/jpeg', w: '640', h: '360' }).data, {
    t: 'image/jpeg',
    w: 640,
    h: 360,
  });
  for (const t of ['audio/ogg', 'image/png', '']) assert.equal(q({ t }).success, false);
  assert.equal(q({ t: 'video/webm', w: '-1' }).success, false);
});

test('add_entry takes one video, by link or by its uploaded pieces', () => {
  const ok = (a: unknown) => diaryAddEntryArgsSchema.safeParse(a).success;
  const link = { url: 'https://example.com/v.mp4' };
  assert.equal(ok({ video: [link] }), true);
  assert.equal(ok({ text: 'x', photos: [link], video: [link] }), true);
  assert.equal(ok({ video: [link, link] }), false);
  assert.equal(ok({ video: [] }), false);
  assert.equal(DIARY_VIDEO_URL_MAX, 25 * 1024 * 1024);

  const pieces = (n: number) => ({ upload: Array.from({ length: n }, newEntryId) });
  assert.equal(ok({ video: [pieces(1)] }), true);
  assert.equal(ok({ video: [pieces(DIARY_VIDEO_UPLOAD_PARTS_MAX)] }), true);
  assert.equal(ok({ video: [pieces(41)] }), false);
  assert.equal(ok({ video: [pieces(0)] }), false);
  assert.equal(ok({ video: [pieces(1), pieces(1)] }), false);
  assert.equal(ok({ video: [{ upload: newEntryId() }] }), false, 'not a list');
  assert.equal(ok({ video: [{ upload: ['short'] }] }), false);
  assert.equal(ok({ video: [{ ...link, ...pieces(1) }] }), false);
  assert.equal(DIARY_VIDEO_UPLOAD_MAX, 100 * 1024 * 1024);

  // A piece is attached once, across every list.
  const same = newEntryId();
  const repeatedIn = (a: unknown) =>
    diaryAddEntryArgsSchema
      .safeParse(a)
      .error?.issues.filter((i) => i.message === 'each upload may be attached once')
      .map((i) => i.path.join('.'));
  assert.deepEqual(repeatedIn({ video: [{ upload: [same, same] }] }), ['video']);
  for (const list of ['photos', 'audio']) {
    assert.deepEqual(
      repeatedIn({ [list]: [{ upload: same }], video: [{ upload: [same] }] }),
      ['video'],
      list
    );
  }
});
