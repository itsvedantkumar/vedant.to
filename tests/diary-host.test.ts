// Covers lib/diary/host.ts: which Host headers count as the diary, and which
// origin the diary's routes expect from each. Production answers on the one
// configured host; every other environment on diary.localhost only.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { DIARY_HOST, DIARY_URL, SITE_HOST } from '@/lib/constants';
import { diaryOrigin, isDiaryHost } from '@/lib/diary/host';

const req = (host: string | null) => ({
  headers: { get: (name: string) => (name === 'host' ? host : null) },
});

afterEach(() => {
  delete process.env.VERCEL_ENV;
});

test('production: the configured diary host only, any case, any port', () => {
  process.env.VERCEL_ENV = 'production';
  assert.equal(isDiaryHost(DIARY_HOST), true);
  assert.equal(isDiaryHost(DIARY_HOST.toUpperCase()), true);
  assert.equal(isDiaryHost(`${DIARY_HOST}:443`), true);
  for (const host of [
    SITE_HOST,
    `${DIARY_HOST}.evil.com`,
    `x${DIARY_HOST}`,
    'diary.localhost:3000',
    '',
    null,
  ]) {
    assert.equal(isDiaryHost(host), false, String(host));
  }
  assert.equal(diaryOrigin(req(DIARY_HOST)), DIARY_URL);
  assert.equal(diaryOrigin(req(SITE_HOST)), null);
  assert.equal(diaryOrigin(req('diary.localhost:3000')), null);
});

for (const env of ['preview', undefined] as const) {
  test(`${env ?? 'local'}: diary.localhost only, never the production host`, () => {
    if (env) process.env.VERCEL_ENV = env;
    assert.equal(isDiaryHost('diary.localhost'), true);
    assert.equal(isDiaryHost('diary.localhost:3000'), true);
    for (const host of [
      DIARY_HOST,
      'localhost:3000',
      'xdiary.localhost',
      'diary.localhost.evil',
      'a.diary.localhost',
    ]) {
      assert.equal(isDiaryHost(host), false, host);
    }
    assert.equal(diaryOrigin(req('diary.localhost:3000')), 'http://diary.localhost:3000');
    assert.equal(diaryOrigin(req('diary.localhost')), 'http://diary.localhost');
    assert.equal(diaryOrigin(req('diary.localhost:3000/x')), null);
    assert.equal(diaryOrigin(req('diary.localhost:abc')), null);
    assert.equal(diaryOrigin(req(DIARY_HOST)), null);
    assert.equal(diaryOrigin(req(null)), null);
  });
}
