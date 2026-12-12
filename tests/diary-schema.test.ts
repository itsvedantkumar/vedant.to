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
  diaryEntryPlainSchema,
  isAudioType,
} from '@/lib/diary/schema';
import {
  DIARY_ENTRY_CT_MAX,
  diaryAddEntryArgsSchema,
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
    /an entry needs text, a photo or audio/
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
    /text is required unless photos or audio are given/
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
