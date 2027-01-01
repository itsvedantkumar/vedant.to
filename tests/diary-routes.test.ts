// The diary's API routes (app/api/diary/**), driven with real WebAuthn
// cryptography from a software authenticator and real diary crypto, against
// the in-memory Upstash fake (tests/helpers/fake-upstash.ts and
// fake-diary-credentials.ts; the scripts they emulate are locked against
// redis-server in tests/integration/diary-{store,credentials}).
//
// Each test is one row of the abuse list in docs/diary.md: who calls what,
// and what stops them. Outside production the diary is http://diary.localhost,
// its own rpID; the production rows set VERCEL_ENV and use the real hosts.
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { stub } from '@/tests/alias-hook.mjs';
import { limiter, resetLimiter } from '@/tests/fakes/ratelimit';
import { setMirror } from '@/tests/fakes/mirror';
import { setR2 } from '@/tests/fakes/r2';
import { setRedis } from '@/tests/fakes/redis';
import { FakeR2 } from '@/tests/helpers/fake-r2';
import { FakeDiaryRedis } from '@/tests/helpers/fake-diary-credentials';
import {
  b64u,
  softAuthenticator,
  type Authenticator,
} from '@/tests/helpers/webauthn-authenticator';
import { DIARY_HOST, DIARY_URL, SITE_HOST, SITE_URL } from '@/lib/constants';
import {
  agentSecretHash,
  agentWrapId,
  audioAad,
  entryAad,
  generateRecoveryKeyPair,
  importDataKey,
  kekFromAgentSecret,
  kekFromPrf,
  manageProof,
  manageProofHash,
  newAgentToken,
  newDataKeyBytes,
  newEntryId,
  open,
  openBytes,
  photoAad,
  seal,
  sealBytes,
  unwrapForPasskey,
  videoAad,
  wrapForPasskey,
  wrapForRecovery,
} from '@/lib/diary/crypto.mjs';
import { presign } from '@/lib/diary/presign';
import { DIARY_AGENTS_MAX, DIARY_PASSKEYS_MAX } from '@/lib/validation';

const fake = new FakeDiaryRedis();
stub('@/lib/redis', '@/tests/fakes/redis');
stub('@/lib/r2', '@/tests/fakes/r2');
stub('@/lib/mirror', '@/tests/fakes/mirror');
stub('@upstash/ratelimit', '@/tests/fakes/ratelimit');
setRedis(fake);

const SECRET = 'diary-routes-session-secret-32-chars!!';
const BACKUP_TOKEN = 'b'.repeat(64);
process.env.KEYSTATIC_SESSION_SECRET = SECRET;

// Dynamic, not static: the stubs above have to be in place before the routes
// and their imports load, and static imports are hoisted above them.
const optionsRoute = await import('@/app/api/diary/unlock/options/route');
const verifyRoute = await import('@/app/api/diary/unlock/verify/route');
const initRoute = await import('@/app/api/diary/init/route');
const keysRoute = await import('@/app/api/diary/keys/route');
const entriesRoute = await import('@/app/api/diary/entries/route');
const entryRoute = await import('@/app/api/diary/entries/[id]/route');
const photoRoute = await import('@/app/api/diary/photos/[id]/route');
const audioRoute = await import('@/app/api/diary/audio/[id]/route');
const videoRoute = await import('@/app/api/diary/video/[id]/route');
const filesRoute = await import('@/app/api/diary/files/[id]/route');
const roomRoute = await import('@/app/api/diary/room/route');
const agentsRoute = await import('@/app/api/diary/agents/route');
const agentRoute = await import('@/app/api/diary/agents/[id]/route');
const lockRoute = await import('@/app/api/diary/lock/route');
const backupRoute = await import('@/app/api/diary/backup/route');
const mirrorRoute = await import('@/app/api/diary/mirror/route');
const enrollOptionsRoute = await import('@/app/api/diary/enroll/options/route');
const enrollVerifyRoute = await import('@/app/api/diary/enroll/verify/route');
const passkeysRoute = await import('@/app/api/diary/passkeys/route');
const passkeyRoute = await import('@/app/api/diary/passkeys/[id]/route');
const setupRoute = await import('@/app/api/auth/diary-setup/route');
const cmsOptions = await import('@/app/api/auth/webauthn/authenticate/options/route');
const cmsVerify = await import('@/app/api/auth/webauthn/authenticate/verify/route');
const webauthnStore = await import('@/lib/webauthn/store');
const { requireAdmin } = await import('@/lib/auth/guard');
const { signSession } = await import('@/lib/auth/session');
const { credentialHash } = await import('@/lib/diary/crypto.mjs');
const diaryStore = await import('@/lib/diary/store');
const diaryPhotos = await import('@/lib/diary/photos');
const diaryCreds = await import('@/lib/diary/credentials');
const { getDiaryRelyingParty } = await import('@/lib/webauthn/config');
const { NextRequest } = await import('next/server');

const cidOf = (a: Authenticator) => credentialHash(b64u(a.id));

fake.counterAdvances = webauthnStore.counterAdvances;

const r2 = new FakeR2();
setR2(r2);
const r2Puts = r2.puts;

/**
 * The data-key proof (X-Diary-Proof) of the diary setUp() created. `call`
 * sends it unless a test says otherwise, as the open page always does.
 */
let diaryProof: string | undefined;

beforeEach(() => {
  fake.reset();
  r2.reset();
  resetLimiter();
  diaryProof = undefined;
});

afterEach(() => {
  delete process.env.VERCEL_ENV;
  delete process.env.DIARY_BACKUP_TOKEN;
  delete process.env.R2_BACKUP_BUCKET_NAME;
  delete process.env.KEYSTATIC_ENROLL_TOKEN;
  mock.timers.reset();
  mock.restoreAll();
});

// --- callers --------------------------------------------------------------------

const DEV_HOST = 'diary.localhost:3000';
const DEV_ORIGIN = `http://${DEV_HOST}`;
const dev = softAuthenticator({ rpId: 'diary.localhost', origin: DEV_ORIGIN });

type Call = {
  method?: string;
  body?: unknown;
  /** Raw body text; overrides `body`. */
  raw?: string;
  /** Raw body bytes, sent as application/octet-stream; overrides `raw` and `body`. */
  bytes?: Uint8Array<ArrayBuffer>;
  cookies?: Record<string, string>;
  host?: string;
  /** null sends no Origin header. */
  origin?: string | null;
  contentType?: string | null;
  /** false sends no Content-Length header. */
  length?: boolean;
  headers?: Record<string, string>;
  /** The X-Diary-Proof header: null sends none; by default, the current diary's. */
  proof?: string | null;
};

function call(path: string, c: Call = {}) {
  const host = c.host ?? DEV_HOST;
  const headers = new Headers({
    host,
    'x-vercel-forwarded-for': '203.0.113.7',
    ...c.headers,
  });
  const origin =
    c.origin === undefined ? (host === DIARY_HOST ? DIARY_URL : DEV_ORIGIN) : c.origin;
  if (origin) headers.set('origin', origin);
  const proof = c.proof === undefined ? diaryProof : c.proof;
  if (proof) headers.set('x-diary-proof', proof);
  const method =
    c.method ??
    (c.body !== undefined || c.raw !== undefined || c.bytes !== undefined
      ? 'POST'
      : 'GET');
  const text = c.raw ?? (c.body !== undefined ? JSON.stringify(c.body) : undefined);
  const payload = c.bytes ?? text;
  if (payload !== undefined) {
    if (c.contentType !== null) {
      const fallback = c.bytes ? 'application/octet-stream' : 'application/json';
      headers.set('content-type', c.contentType ?? fallback);
    }
    if (c.length !== false)
      headers.set('content-length', String(Buffer.byteLength(payload)));
  }
  if (c.cookies) {
    headers.set(
      'cookie',
      Object.entries(c.cookies)
        .map(([k, v]) => `${k}=${v}`)
        .join('; ')
    );
  }
  const scheme = host === DIARY_HOST || host === SITE_HOST ? 'https' : 'http';
  return new NextRequest(`${scheme}://${host}${path}`, {
    method,
    headers,
    body: payload,
  });
}

const idParams = (id: string) => ({ params: Promise.resolve({ id }) });

function setCookies(res: Response): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const eq = pair.indexOf('=');
    out.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  return out;
}

/** Saves a diary passkey the way /api/diary/enroll/verify stores one. */
async function enroll(a: Authenticator, label = 'test'): Promise<void> {
  const saved = await diaryCreds.saveDiaryCredential(
    {
      id: b64u(a.id),
      publicKey: b64u(a.cose),
      counter: a.counter,
      transports: ['internal'],
      deviceType: 'multiDevice',
      backedUp: true,
      label,
      createdAt: Date.now(),
      prf: true,
    },
    { first: false }
  );
  assert.equal(saved, 'saved');
}

/** Enrolls a passkey the way the CMS enroll flow stores one. */
async function cmsEnroll(a: Authenticator): Promise<void> {
  await webauthnStore.saveCredential(
    {
      id: b64u(a.id),
      publicKey: b64u(a.cose),
      counter: a.counter,
      transports: ['internal'],
      deviceType: 'multiDevice',
      backedUp: true,
      label: 'test',
      createdAt: 1,
      lastUsedAt: null,
    },
    null
  );
}

type Started = { nonce: string; challenge: string };

async function unlockOptions(c: Call = {}): Promise<Started> {
  const res = await optionsRoute.POST(
    call('/api/diary/unlock/options', { body: {}, ...c })
  );
  assert.equal(res.status, 200, `options refused: ${res.status}`);
  const nonce = setCookies(res).get('diary_chal');
  assert.ok(nonce);
  return { nonce, challenge: ((await res.json()) as { challenge: string }).challenge };
}

function unlockVerify(response: unknown, nonce: string, c: Call = {}) {
  return verifyRoute.POST(
    call('/api/diary/unlock/verify', {
      body: response,
      cookies: { diary_chal: nonce },
      ...c,
    })
  );
}

/** A full unlock; returns the diary session cookie and the verify body. */
async function unlock(a: Authenticator, counter = 0) {
  const { nonce, challenge } = await unlockOptions();
  const res = await unlockVerify(dev.assertion(a, challenge, counter), nonce);
  assert.equal(res.status, 200, `unlock refused: ${res.status}`);
  const session = setCookies(res).get('diary_session');
  assert.ok(session, 'unlock set no diary session');
  return { session, res, body: (await res.json()) as Record<string, unknown> };
}

/**
 * Creates the diary under `session`, as its first unlock does: a data key
 * wrapped for passkey `cid` and to the recovery key, and its proof's hash.
 * Its proof becomes the one `call` sends.
 */
async function createDiary(session: string, cid: string) {
  const raw = newDataKeyBytes();
  const wrap = await wrapForPasskey(
    await kekFromPrf(new Uint8Array(32).fill(7)),
    raw,
    cid
  );
  const { publicJwk } = await generateRecoveryKeyPair();
  const recovery = await wrapForRecovery(publicJwk, raw);
  const proof = await manageProof(raw);
  const res = await initRoute.POST(
    call('/api/diary/init', {
      body: { wrap, recovery, manage: await manageProofHash(proof) },
      cookies: { diary_session: session },
    })
  );
  assert.equal(res.status, 201);
  diaryProof = proof;
  return { raw, key: await importDataKey(raw), wrap, recovery, proof };
}

/** Enrolls `a`, unlocks with it and creates the diary, as the first visit does. */
async function setUp(a: Authenticator) {
  await enroll(a);
  const first = await unlock(a);
  const cid = await cidOf(a);
  return {
    session: first.session,
    first: first.body,
    cid,
    ...(await createDiary(first.session, cid)),
  };
}

/** Stores an entry the way the agent link does: sealed and bound to its id. */
async function storeEntry(key: CryptoKey, a: number, text: string) {
  const id = newEntryId();
  const plain = JSON.stringify({
    v: 1,
    text,
    at: new Date(a).toISOString(),
    via: 'test',
  });
  assert.equal(
    await diaryStore.addEntry(id, a, await seal(key, plain, entryAad(id))),
    'added'
  );
  return id;
}

const PHOTO_BUCKET = 'backups-bucket';
/** The connection storePhoto and storeAudio upload for. */
const UPLOADING_AGENT = 'A'.repeat(16);

/** A photo uploaded the way the agent link stores one: pending until claimed. */
async function storePhoto(key: CryptoKey) {
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  const storage = diaryPhotos.photoStorage();
  assert.ok(storage);
  const image = await sharp({
    create: { width: 30, height: 20, channels: 3, background: '#a52' },
  })
    .jpeg()
    .toBuffer();
  const processed = await diaryPhotos.processPhoto(image);
  assert.ok(processed.ok);
  fake.hsetRaw('diary:agents', UPLOADING_AGENT, '{}');
  const saved = await diaryPhotos.savePhoto(
    storage,
    key,
    processed.photo,
    UPLOADING_AGENT
  );
  assert.ok(saved.ok);
  return saved.ref;
}

/** An entry with one photo, as add_entry stores it. */
async function storePhotoEntry(key: CryptoKey, a: number, text: string) {
  const ref = await storePhoto(key);
  const id = newEntryId();
  const plain = JSON.stringify({
    v: 1,
    text,
    at: new Date(a).toISOString(),
    via: 'test',
    photos: [ref],
  });
  assert.equal(
    await diaryStore.addEntry(id, a, await seal(key, plain, entryAad(id)), [ref.id]),
    'added'
  );
  return { id, photo: ref.id };
}

function getPhoto(id: string, session: string, c: Call = {}) {
  return photoRoute.GET(
    call(`/api/diary/photos/${id}`, { cookies: { diary_session: session }, ...c }),
    idParams(id)
  );
}

/** Synthetic stand-in bytes for an audio file: the read route never sniffs. */
const AUDIO_BYTES = Uint8Array.from({ length: 3000 }, (_, i) => (i * 31 + 7) & 0xff);

/**
 * An audio file uploaded the way the agent link stores one: a pending record
 * of an audio type, then its bytes sealed under the audio label in R2.
 */
async function storeAudio(key: CryptoKey) {
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  const id = newEntryId();
  const body = await sealBytes(key, AUDIO_BYTES, audioAad(id));
  const t = 'audio/ogg' as const;
  fake.hsetRaw('diary:agents', UPLOADING_AGENT, '{}');
  assert.equal(
    await diaryStore.addPendingPhoto(
      id,
      { b: body.length, t, w: 0, h: 0, at: Date.now() },
      UPLOADING_AGENT
    ),
    'added'
  );
  r2.objects.set(`${PHOTO_BUCKET}/diary/photos/${id}`, body);
  return { id, t };
}

/** An entry with one audio file and no text, as add_entry stores it. */
async function storeAudioEntry(key: CryptoKey, a: number) {
  const ref = await storeAudio(key);
  const id = newEntryId();
  const plain = JSON.stringify({
    v: 1,
    text: '',
    at: new Date(a).toISOString(),
    via: 'test',
    audio: [ref],
  });
  assert.equal(
    await diaryStore.addEntry(id, a, await seal(key, plain, entryAad(id)), [ref.id]),
    'added'
  );
  return { id, audio: ref.id };
}

function getAudio(id: string, session: string, c: Call = {}) {
  return audioRoute.GET(
    call(`/api/diary/audio/${id}`, { cookies: { diary_session: session }, ...c }),
    idParams(id)
  );
}

/** What the browser posts to connect an agent, and the link's secret. */
async function agentBody(raw: Uint8Array<ArrayBuffer>, label = 'instinct') {
  const { id, secret, token } = newAgentToken();
  const wrap = await wrapForPasskey(
    await kekFromAgentSecret(secret),
    raw,
    agentWrapId(id)
  );
  return {
    body: { id, hash: await agentSecretHash(secret), wrap, label, tz: 'Asia/Kolkata' },
    secret,
    token,
  };
}

function connect(body: unknown, session: string, c: Call = {}) {
  return agentsRoute.POST(
    call('/api/diary/agents', { body, cookies: { diary_session: session }, ...c })
  );
}

function listEntries(session: string, query = '', c: Call = {}) {
  return entriesRoute.GET(
    call(`/api/diary/entries${query}`, { cookies: { diary_session: session }, ...c })
  );
}

function deleteEntry(id: string, session: string, c: Call = {}) {
  return entryRoute.DELETE(
    call(`/api/diary/entries/${id}`, {
      method: 'DELETE',
      cookies: { diary_session: session },
      ...c,
    }),
    idParams(id)
  );
}

function turnOff(id: string, session: string, c: Call = {}) {
  return agentRoute.DELETE(
    call(`/api/diary/agents/${id}`, {
      method: 'DELETE',
      cookies: { diary_session: session },
      ...c,
    }),
    idParams(id)
  );
}

function keep(id: string, session: string, c: Call = {}) {
  return agentRoute.POST(
    call(`/api/diary/agents/${id}`, {
      body: { action: 'keep' },
      cookies: { diary_session: session },
      ...c,
    }),
    idParams(id)
  );
}

function listAgents(session: string) {
  return agentsRoute.GET(
    call('/api/diary/agents', { cookies: { diary_session: session } })
  );
}

const DAY_MS = 86_400_000;

/** Stores a connection made `ago` ms before now, as connecting would have. */
async function storedAgent(raw: Uint8Array<ArrayBuffer>, ago: number, label = 'old') {
  const { body } = await agentBody(raw, label);
  const { id, ...rest } = body;
  const [cid] = fake.hashes.get('diary:cred-cids')?.keys() ?? [];
  assert.equal(
    await diaryStore.addAgent(id, { v: 1, ...rest, at: Date.now() - ago }, cid),
    'added'
  );
  return id;
}

const SOME_ID = 'AAAAAAAAAAAAAAAA';

// A request to every data route, carrying whatever credential `c` adds.
function everyDataRoute(c: Call) {
  return [
    ['GET entries', () => entriesRoute.GET(call('/api/diary/entries', c))],
    [
      'GET photo',
      () => photoRoute.GET(call(`/api/diary/photos/${SOME_ID}`, c), idParams(SOME_ID)),
    ],
    [
      'GET audio',
      () => audioRoute.GET(call(`/api/diary/audio/${SOME_ID}`, c), idParams(SOME_ID)),
    ],
    [
      'GET video',
      () => videoRoute.GET(call(`/api/diary/video/${SOME_ID}`, c), idParams(SOME_ID)),
    ],
    ['GET room', () => roomRoute.GET(call('/api/diary/room', c))],
    [
      'PUT file',
      () =>
        filesRoute.PUT(
          call(`/api/diary/files/${SOME_ID}?t=video/mp4`, {
            method: 'PUT',
            bytes: new Uint8Array(64),
            ...c,
          }),
          idParams(SOME_ID)
        ),
    ],
    [
      'POST file slot',
      () =>
        filesRoute.POST(
          call(`/api/diary/files/${SOME_ID}`, { body: {}, ...c }),
          idParams(SOME_ID)
        ),
    ],
    [
      'DELETE file',
      () =>
        filesRoute.DELETE(
          call(`/api/diary/files/${SOME_ID}`, { method: 'DELETE', ...c }),
          idParams(SOME_ID)
        ),
    ],
    [
      'POST entry',
      () => entriesRoute.POST(call('/api/diary/entries', { body: {}, ...c })),
    ],
    [
      'DELETE entry',
      () =>
        entryRoute.DELETE(
          call(`/api/diary/entries/${SOME_ID}`, { method: 'DELETE', ...c }),
          idParams(SOME_ID)
        ),
    ],
    ['GET agents', () => agentsRoute.GET(call('/api/diary/agents', c))],
    [
      'POST agents',
      () => agentsRoute.POST(call('/api/diary/agents', { body: {}, ...c })),
    ],
    [
      'DELETE agent',
      () =>
        agentRoute.DELETE(
          call(`/api/diary/agents/${SOME_ID}`, { method: 'DELETE', ...c }),
          idParams(SOME_ID)
        ),
    ],
    [
      'POST agent (keep)',
      () =>
        agentRoute.POST(
          call(`/api/diary/agents/${SOME_ID}`, { body: { action: 'keep' }, ...c }),
          idParams(SOME_ID)
        ),
    ],
    ['POST init', () => initRoute.POST(call('/api/diary/init', { body: {}, ...c }))],
    ['POST keys', () => keysRoute.POST(call('/api/diary/keys', { body: {}, ...c }))],
    ['GET passkeys', () => passkeysRoute.GET(call('/api/diary/passkeys', c))],
    [
      'DELETE passkey',
      () =>
        passkeyRoute.DELETE(
          call(`/api/diary/passkeys/${SOME_ID}`, { method: 'DELETE', ...c }),
          idParams(SOME_ID)
        ),
    ],
    [
      'POST enroll options (no setup code)',
      () =>
        enrollOptionsRoute.POST(call('/api/diary/enroll/options', { body: {}, ...c })),
    ],
  ] as const;
}

// --- 1, 2: no diary session, no diary ---------------------------------------------

test('a stranger gets 401 from every data route and touches nothing', async () => {
  for (const [name, run] of everyDataRoute({})) {
    const res = await run();
    assert.equal(res.status, 401, name);
    assert.equal(res.headers.get('cache-control'), 'no-store', name);
  }
  assert.deepEqual(fake.calls, []);
});

test('a CMS session opens nothing on the diary, under either cookie name', async () => {
  const cms = await signSession({ m: 'passkey', cid: 'x', ep: 0 }, SECRET);
  const variants: Record<string, string>[] = [
    { ks_session: cms },
    { diary_session: cms },
  ];
  for (const cookies of variants) {
    for (const [name, run] of everyDataRoute({ cookies })) {
      assert.equal((await run()).status, 401, `${name} ${Object.keys(cookies)[0]}`);
    }
  }
});

// --- 3: a diary session never opens the CMS -----------------------------------------

test('a diary session opens nothing on the CMS', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  const { session } = await unlock(device);
  const auth = await requireAdmin(
    call('/api/auth/status', { cookies: { ks_session: session } })
  );
  assert.equal(auth.ok, false);
  const viaDiaryName = await requireAdmin(
    call('/api/auth/status', { cookies: { diary_session: session } })
  );
  assert.equal(viaDiaryName.ok, false);
});

test('the diary unlock never sets the CMS session cookie', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  const { res } = await unlock(device);
  assert.deepEqual([...setCookies(res).keys()].sort(), ['diary_chal', 'diary_session']);
});

// --- 4: assertions are pinned to their origin and their ceremony ----------------------

test("the diary's relying party is the diary host alone, never the apex", () => {
  const on = (host: string) => getDiaryRelyingParty({ headers: new Headers({ host }) });
  assert.deepEqual(on(DEV_HOST), {
    rpID: 'diary.localhost',
    rpName: 'diary',
    origins: [DEV_ORIGIN],
  });
  assert.equal(on('localhost:3000'), null);
  process.env.VERCEL_ENV = 'production';
  assert.deepEqual(on(DIARY_HOST), {
    rpID: DIARY_HOST,
    rpName: 'diary',
    origins: [DIARY_URL],
  });
  assert.notEqual(on(DIARY_HOST)?.rpID, SITE_HOST);
  assert.equal(on(SITE_HOST), null);
});

test('production: a passkey for the apex, or an assertion from the site origin, cannot unlock', async () => {
  process.env.VERCEL_ENV = 'production';
  const opts = { host: DIARY_HOST };
  // Scoped to the apex: what a CMS passkey is, and what a page anywhere on the
  // site could ask the browser for.
  const apex = softAuthenticator({ rpId: SITE_HOST, origin: DIARY_URL });
  const apexDevice = apex.newAuthenticator(0);
  await enroll(apexDevice);
  const a = await unlockOptions(opts);
  const apexRes = await unlockVerify(
    apex.assertion(apexDevice, a.challenge, 0),
    a.nonce,
    opts
  );
  assert.equal(apexRes.status, 401);

  const prod = softAuthenticator({ rpId: DIARY_HOST, origin: DIARY_URL });
  const device = prod.newAuthenticator(0);
  await enroll(device);
  const b = await unlockOptions(opts);
  const fromSite = prod.assertion(device, b.challenge, 0, SITE_URL);
  assert.equal((await unlockVerify(fromSite, b.nonce, opts)).status, 401);

  const c = await unlockOptions(opts);
  const res = await unlockVerify(prod.assertion(device, c.challenge, 0), c.nonce, opts);
  assert.equal(res.status, 200);
  assert.match(res.headers.getSetCookie().join('\n'), /diary_session=[^;]+;.*Secure/);
});

test('the unlock never consults the CMS passkeys: a CMS credential opens nothing', async () => {
  const cmsDevice = dev.newAuthenticator(0);
  await cmsEnroll(cmsDevice);
  const keysRead: string[] = [];
  const get = fake.get.bind(fake);
  mock.method(fake, 'get', async (key: string) => {
    keysRead.push(key);
    return get(key);
  });
  // Only CMS passkeys: the diary has none.
  const none = await optionsRoute.POST(call('/api/diary/unlock/options', { body: {} }));
  assert.equal(none.status, 409);

  await enroll(dev.newAuthenticator(0));
  const { nonce, challenge } = await unlockOptions();
  const res = await unlockVerify(dev.assertion(cmsDevice, challenge, 0), nonce);
  assert.equal(res.status, 401);
  assert.equal(setCookies(res).get('diary_session'), undefined);
  assert.deepEqual(
    keysRead.filter((k) => k.startsWith('ks:wa:cred') || k.startsWith('ks:wa:susp')),
    []
  );
});

test('production: an assertion made on the diary origin cannot log into the CMS', async () => {
  process.env.VERCEL_ENV = 'production';
  const prod = softAuthenticator({ rpId: DIARY_HOST, origin: DIARY_URL });
  const device = prod.newAuthenticator(0);
  // Even stored as a CMS passkey, a diary-host passkey is for another rpID.
  await cmsEnroll(device);
  const start = await cmsOptions.POST(
    call('/api/auth/webauthn/authenticate/options', {
      body: {},
      host: SITE_HOST,
      origin: SITE_URL,
    })
  );
  const nonce = setCookies(start).get('ks_chal') ?? '';
  const { challenge } = (await start.json()) as { challenge: string };
  const res = await cmsVerify.POST(
    call('/api/auth/webauthn/authenticate/verify', {
      body: prod.assertion(device, challenge, 0),
      host: SITE_HOST,
      origin: SITE_URL,
      cookies: { ks_chal: nonce },
    })
  );
  assert.equal(res.status, 401);
});

test('a CMS challenge cannot unlock the diary, nor a diary challenge log into the CMS', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  const cms = await cmsOptions.POST(
    call('/api/auth/webauthn/authenticate/options', {
      body: {},
      host: 'localhost:3000',
      origin: 'http://localhost:3000',
    })
  );
  const cmsNonce = setCookies(cms).get('ks_chal') ?? '';
  const { challenge } = (await cms.json()) as { challenge: string };
  const res = await unlockVerify(dev.assertion(device, challenge, 0), cmsNonce);
  assert.equal(res.status, 400);

  const diary = await unlockOptions();
  const cmsRes = await cmsVerify.POST(
    call('/api/auth/webauthn/authenticate/verify', {
      body: dev.assertion(device, diary.challenge, 0),
      host: 'localhost:3000',
      origin: 'http://localhost:3000',
      cookies: { ks_chal: diary.nonce },
    })
  );
  assert.equal(cmsRes.status, 400);
});

// --- 5, 7: cross-origin and form posts -------------------------------------------------

test('a cross-origin caller is refused, with or without a session', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key, raw } = await setUp(device);
  const id = await storeEntry(key, 1_000, 'keep me');
  const { body } = await agentBody(raw);
  for (const origin of [SITE_URL, 'http://localhost:3000', 'https://evil.example']) {
    const opts = await optionsRoute.POST(
      call('/api/diary/unlock/options', { body: {}, origin })
    );
    assert.equal(opts.status, 403, origin);
    assert.equal((await connect(body, session, { origin })).status, 403, origin);
    assert.equal((await deleteEntry(id, session, { origin })).status, 403, origin);
    assert.equal((await turnOff(body.id, session, { origin })).status, 403, origin);
    assert.equal((await keep(body.id, session, { origin })).status, 403, origin);
    assert.equal((await listEntries(session, '', { origin })).status, 403, origin);
    const agents = await agentsRoute.GET(
      call('/api/diary/agents', { cookies: { diary_session: session }, origin })
    );
    assert.equal(agents.status, 403, origin);
  }
  // A same-origin GET carries no Origin header; it is allowed.
  assert.equal((await listEntries(session, '', { origin: null })).status, 200);
  const agents = await agentsRoute.GET(
    call('/api/diary/agents', { cookies: { diary_session: session }, origin: null })
  );
  assert.equal(agents.status, 200);
  // A write with no Origin is refused.
  assert.equal((await connect(body, session, { origin: null })).status, 403);
  assert.equal((await deleteEntry(id, session, { origin: null })).status, 403);
  assert.equal((await turnOff(body.id, session, { origin: null })).status, 403);
  assert.equal((await keep(body.id, session, { origin: null })).status, 403);
  // Nothing changed.
  assert.equal((await diaryStore.listTimeline({ limit: 10 })).entries[0]?.id, id);
  assert.deepEqual(await diaryStore.listAgents(), []);
});

test('a form-encodable body is refused before it is read', async () => {
  const device = dev.newAuthenticator(0);
  const { session, raw } = await setUp(device);
  const { body } = await agentBody(raw);
  for (const contentType of [
    'text/plain',
    'application/x-www-form-urlencoded',
    'text/plain; charset=application/json',
  ]) {
    assert.equal((await connect(body, session, { contentType })).status, 415);
  }
  assert.deepEqual(await diaryStore.listAgents(), []);
});

// --- 6: replay ------------------------------------------------------------------------

test('an unlock challenge works once', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  const { nonce, challenge } = await unlockOptions();
  const assertion = dev.assertion(device, challenge, 0);
  assert.equal((await unlockVerify(assertion, nonce)).status, 200);
  assert.equal((await unlockVerify(assertion, nonce)).status, 400);
});

test('an unknown passkey or a bad signature does not unlock', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  const stranger = dev.newAuthenticator(0);
  const a = await unlockOptions();
  assert.equal(
    (await unlockVerify(dev.assertion(stranger, a.challenge, 0), a.nonce)).status,
    401
  );
  const b = await unlockOptions();
  const forged = dev.assertion(device, b.challenge, 0);
  forged.response.signature = b64u(new Uint8Array(70));
  assert.equal((await unlockVerify(forged, b.nonce)).status, 401);
  assert.equal(
    (await unlockVerify(dev.assertion(device, 'x', 0), 'no-such-nonce')).status,
    400
  );
});

// --- 8, 9, 10: overwrites ---------------------------------------------------------------

test('the diary key cannot be replaced once it exists', async () => {
  const device = dev.newAuthenticator(0);
  const { session, wrap, recovery, proof } = await setUp(device);
  const res = await initRoute.POST(
    call('/api/diary/init', {
      body: {
        wrap: { ...wrap, ct: 'Z'.repeat(64) },
        recovery,
        manage: await manageProofHash(await manageProof(newDataKeyBytes())),
      },
      cookies: { diary_session: session },
    })
  );
  assert.equal(res.status, 409);
  assert.deepEqual(await diaryStore.getKeyWrap(await cidOf(device)), wrap);
  assert.equal(await diaryStore.getManageHash(), await manageProofHash(proof));
});

test('a passkey wrap is stored under the session credential and never replaced', async () => {
  const first = dev.newAuthenticator(0);
  const { wrap } = await setUp(first);
  const second = dev.newAuthenticator(0);
  await enroll(second);
  const { session, body } = await unlock(second);
  assert.equal(body.initialized, true);
  assert.equal(body.wrap, null);
  const secondCid = await cidOf(second);
  assert.equal(body.credential, secondCid);

  const newWrap = { ...wrap, ct: 'Y'.repeat(64) };
  const linked = await keysRoute.POST(
    call('/api/diary/keys', {
      body: { wrap: newWrap },
      cookies: { diary_session: session },
    })
  );
  assert.equal(linked.status, 201);
  assert.deepEqual(await diaryStore.getKeyWrap(secondCid), newWrap);
  // The first passkey's wrap is untouched.
  assert.deepEqual(await diaryStore.getKeyWrap(await cidOf(first)), wrap);

  const again = await keysRoute.POST(
    call('/api/diary/keys', { body: { wrap }, cookies: { diary_session: session } })
  );
  assert.equal(again.status, 409);
  assert.deepEqual(await diaryStore.getKeyWrap(secondCid), newWrap);
});

test('an agent id is never reused: a second connection under it is refused', async () => {
  const device = dev.newAuthenticator(0);
  const { session, raw } = await setUp(device);
  const { body } = await agentBody(raw);
  assert.equal((await connect(body, session)).status, 201);
  const other = await agentBody(raw, 'impostor');
  const res = await connect({ ...other.body, id: body.id }, session);
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'already exists' });
  const stored = await diaryStore.getAgent(body.id);
  assert.equal(stored?.hash, body.hash);
  assert.equal(stored?.label, 'instinct');
});

// --- 11, 12: sizes and names ---------------------------------------------------------

test('oversized, unsized and malformed agent bodies are refused', async () => {
  const device = dev.newAuthenticator(0);
  const { session, raw } = await setUp(device);
  const { body } = await agentBody(raw);
  assert.equal(
    (await connect({ ...body, label: 'x'.repeat(10_000) }, session)).status,
    413
  );
  assert.equal((await connect(body, session, { length: false })).status, 411);
  for (const bad of [
    { ...body, label: 'x'.repeat(41) },
    { ...body, label: '   ' },
    { ...body, tz: 'Mars/Olympus' },
    { ...body, hash: 'not base64url!'.padEnd(43, 'A') },
    { ...body, id: 'short' },
    { ...body, wrap: { ...body.wrap, ct: 'A'.repeat(63) } },
  ]) {
    assert.equal((await connect(bad, session)).status, 400);
  }
  assert.equal((await connect(body, session, { raw: '{"id":' })).status, 400);
  assert.deepEqual(await diaryStore.listAgents(), []);
});

test('an entry or agent id must be 16 base64url characters', async () => {
  const device = dev.newAuthenticator(0);
  const { session } = await setUp(device);
  for (const id of [
    '../x',
    'diary:keys',
    'A'.repeat(15),
    'A'.repeat(17),
    'AAAAAAAA/AAAAAAA',
    'AAAAAAAA+AAAAAAA',
  ]) {
    assert.equal((await deleteEntry(id, session)).status, 400, id);
    assert.equal((await turnOff(id, session)).status, 400, id);
    assert.equal((await keep(id, session)).status, 400, id);
  }
});

test('the timeline query is bounded', async () => {
  const device = dev.newAuthenticator(0);
  const { session } = await setUp(device);
  for (const query of [
    '?limit=0',
    '?limit=501',
    '?limit=abc',
    '?before=-1',
    '?before=1.5',
  ]) {
    assert.equal((await listEntries(session, query)).status, 400, query);
  }
});

// --- 13: the diary does not exist on the site ------------------------------------------

test('on the site host, every diary route is a 404', async () => {
  const c: Call = { host: SITE_HOST, origin: SITE_URL };
  for (const [name, run] of everyDataRoute(c))
    assert.equal((await run()).status, 404, name);
  for (const run of [
    () => optionsRoute.POST(call('/api/diary/unlock/options', { body: {}, ...c })),
    () => verifyRoute.POST(call('/api/diary/unlock/verify', { body: {}, ...c })),
    () => lockRoute.POST(call('/api/diary/lock', { body: {}, ...c })),
    () => backupRoute.POST(call('/api/diary/backup', { body: {}, ...c })),
    () => enrollOptionsRoute.POST(call('/api/diary/enroll/options', { body: {}, ...c })),
    () => enrollVerifyRoute.POST(call('/api/diary/enroll/verify', { body: {}, ...c })),
  ]) {
    assert.equal((await run()).status, 404);
  }
  process.env.VERCEL_ENV = 'production';
  for (const [name, run] of everyDataRoute({ ...c, host: 'diary.localhost:3000' })) {
    assert.equal((await run()).status, 404, `production, dev host: ${name}`);
  }
});

// --- 17: nothing leaks through errors ---------------------------------------------------

test('a store failure answers 503 and logs neither the error nor the payload', async () => {
  const device = dev.newAuthenticator(0);
  const { session, raw } = await setUp(device);
  const logged: unknown[] = [];
  mock.method(console, 'error', (...args: unknown[]) => logged.push(...args));
  mock.method(fake, 'eval', async () => {
    throw new Error('ERR script failed near zebracorn42');
  });
  mock.method(fake, 'zrange', async () => {
    throw new Error('ERR zrange failed near zebracorn42');
  });
  mock.method(fake, 'hgetall', async () => {
    throw new Error('ERR hgetall failed near zebracorn42');
  });
  const { body } = await agentBody(raw, 'zebracorn42');
  for (const res of [
    await connect(body, session),
    await listEntries(session),
    await deleteEntry(SOME_ID, session),
    await agentsRoute.GET(
      call('/api/diary/agents', { cookies: { diary_session: session } })
    ),
  ]) {
    assert.equal(res.status, 503);
    assert.doesNotMatch(await res.text(), /zebracorn42|failed/);
  }
  assert.doesNotMatch(logged.map(String).join('\n'), /zebracorn42|failed near/);
});

// --- 18: metering ------------------------------------------------------------------------

test('unlock attempts are metered per IP', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  limiter.answer = (prefix) => ({ success: prefix !== 'diary-unlock' });
  const res = await optionsRoute.POST(call('/api/diary/unlock/options', { body: {} }));
  assert.equal(res.status, 429);
});

test('no passkeys enrolled answers 409 so the page can say so', async () => {
  const res = await optionsRoute.POST(call('/api/diary/unlock/options', { body: {} }));
  assert.equal(res.status, 409);
});

// --- 19: the backup trigger -------------------------------------------------------------

test('the backup needs its token before it reads anything, and returns no diary data', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key, raw, cid, wrap } = await setUp(device);
  const id = await storeEntry(key, 1_000, 'secret words');
  const agent = await agentBody(raw, 'backup-agent-label');
  assert.equal((await connect(agent.body, session)).status, 201);
  process.env.DIARY_BACKUP_TOKEN = BACKUP_TOKEN;
  process.env.R2_BACKUP_BUCKET_NAME = 'backups-bucket';

  fake.calls.length = 0;
  for (const authorization of [
    undefined,
    'Bearer wrong',
    `Basic ${BACKUP_TOKEN}`,
    BACKUP_TOKEN,
  ]) {
    const res = await backupRoute.POST(
      call('/api/diary/backup', {
        method: 'POST',
        origin: null,
        headers: authorization ? { authorization } : {},
      })
    );
    assert.equal(res.status, 401, String(authorization));
  }
  assert.deepEqual(fake.calls, []);
  assert.equal(r2Puts.length, 0);

  const res = await backupRoute.POST(
    call('/api/diary/backup', {
      method: 'POST',
      origin: null,
      headers: { authorization: `Bearer ${BACKUP_TOKEN}` },
    })
  );
  assert.equal(res.status, 200);
  const out = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(out).sort(), [
    'bytes',
    'entries',
    'key',
    'photos',
    'purgeFailed',
    'purged',
  ]);
  assert.equal(out.purgeFailed, false);
  assert.match(String(out.key), /^backups\/diary-\d{4}-\d{2}-\d{2}\.json$/);
  assert.equal(out.entries, 1);
  assert.equal(r2Puts.length, 1);
  assert.equal(r2Puts[0].Bucket, 'backups-bucket');
  const text = r2.text(String(out.key));
  assert.equal(out.bytes, Buffer.byteLength(text));
  assert.doesNotMatch(text, /secret words/);
  // Agent connections stay out: an old link plus a backup must open nothing.
  assert.doesNotMatch(
    text,
    new RegExp(`${agent.body.id}|${agent.body.hash}|backup-agent-label`)
  );
  const backup = JSON.parse(text);
  assert.deepEqual(Object.keys(backup).sort(), [
    'entries',
    'exportedAt',
    'keys',
    'photos',
    'recovery',
    'v',
  ]);
  assert.equal(backup.v, 2);
  // Nor does a passkey: its wrap stays out, so a removed one opens no backup.
  assert.deepEqual(backup.keys, {});
  assert.ok(!text.includes(wrap.ct) && !text.includes(cid));
  assert.equal(backup.entries.length, 1);
  assert.equal(backup.entries[0].id, id);
  assert.deepEqual(Object.keys(backup.entries[0]).sort(), ['a', 'ct', 'id', 'iv', 'v']);
  assert.deepEqual(backup.photos, []);
});

test('the backup stores the night’s export, then purges stale photos', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  process.env.DIARY_BACKUP_TOKEN = BACKUP_TOKEN;
  const HOUR = 3_600_000;
  const now = Date.now();
  const kept = await storePhotoEntry(key, 1_000, 'kept');
  const fresh = await storePhoto(key);
  const stale = await storePhoto(key);
  const recentlyDeleted = await storePhotoEntry(key, 2_000, 'deleted today');
  const longDeleted = await storePhotoEntry(key, 3_000, 'deleted long ago');
  for (const { id } of [recentlyDeleted, longDeleted]) {
    assert.equal((await deleteEntry(id, session)).status, 200);
  }
  // Backdate: an upload nobody claimed for over an hour, a delete 31 days ago.
  fake.zsets.get('diary:photo-pending')!.set(stale.id, now - 2 * HOUR);
  fake.zsets.get('diary:photo-trash')!.set(longDeleted.photo, now - 31 * 24 * HOUR);
  const counted = () => Number(fake.strings.get('diary:photo-bytes'));
  const trashed = () => Number(fake.strings.get('diary:photo-trash-bytes'));
  const photoBytes = (id: string) =>
    JSON.parse(fake.hashes.get('diary:photos')?.get(id) ?? '{}').b;
  const [countedBefore, trashedBefore] = [counted(), trashed()];
  // Pending and attached photos count toward the cap; trashed ones apart.
  assert.equal(
    countedBefore,
    photoBytes(kept.photo) + photoBytes(fresh.id) + photoBytes(stale.id)
  );
  assert.equal(
    trashedBefore,
    photoBytes(recentlyDeleted.photo) + photoBytes(longDeleted.photo)
  );
  const staleBytes = photoBytes(stale.id);
  const longDeletedBytes = photoBytes(longDeleted.photo);

  const res = await backupRoute.POST(
    call('/api/diary/backup', {
      method: 'POST',
      origin: null,
      headers: { authorization: `Bearer ${BACKUP_TOKEN}` },
    })
  );
  assert.equal(res.status, 200);
  const out = (await res.json()) as Record<string, unknown>;
  assert.equal(out.purged, 2);
  // The export ran first, so it still lists the photos purged after it.
  assert.equal(out.photos, 5);
  const object = (id: string) => `${PHOTO_BUCKET}/diary/photos/${id}`;
  assert.deepEqual(
    r2.deletes.sort(),
    [object(stale.id), object(longDeleted.photo)].sort()
  );
  for (const id of [kept.photo, fresh.id, recentlyDeleted.photo]) {
    assert.ok(r2.objects.has(object(id)), id);
  }
  assert.equal(fake.hashes.get('diary:photos')?.has(stale.id), false);
  assert.equal(fake.hashes.get('diary:photos')?.has(longDeleted.photo), false);
  assert.equal(counted(), countedBefore - staleBytes);
  assert.equal(trashed(), trashedBefore - longDeletedBytes);

  const backup = JSON.parse(r2.text(String(out.key)));
  const records = new Map(
    backup.photos.map((p: { id: string; e: string | null }) => [p.id, p.e])
  );
  assert.deepEqual(
    records,
    new Map([
      [kept.photo, kept.id],
      [fresh.id, null],
      [stale.id, null],
      [recentlyDeleted.photo, recentlyDeleted.id],
      [longDeleted.photo, longDeleted.id],
    ])
  );
  assert.deepEqual(Object.keys(backup.photos[0]).sort(), [
    'at',
    'b',
    'e',
    'h',
    'id',
    't',
    'v',
    'w',
  ]);
});

test('a backup whose export fails purges nothing', async () => {
  const device = dev.newAuthenticator(0);
  const { key } = await setUp(device);
  process.env.DIARY_BACKUP_TOKEN = BACKUP_TOKEN;
  const stale = await storePhoto(key);
  fake.zsets.get('diary:photo-pending')!.set(stale.id, Date.now() - 2 * 3_600_000);
  const failing = mock.method(r2, 'send', async () => {
    throw new Error('r2 down');
  });
  const res = await backupRoute.POST(
    call('/api/diary/backup', {
      method: 'POST',
      origin: null,
      headers: { authorization: `Bearer ${BACKUP_TOKEN}` },
    })
  );
  failing.mock.restore();
  assert.equal(res.status, 503);
  assert.deepEqual(r2.deletes, []);
  assert.ok(r2.objects.has(`${PHOTO_BUCKET}/diary/photos/${stale.id}`));
  assert.ok(fake.hashes.get('diary:photos')?.has(stale.id));
});

test('a stored backup answers 200 even when its purge fails, saying so', async () => {
  const device = dev.newAuthenticator(0);
  const { key } = await setUp(device);
  process.env.DIARY_BACKUP_TOKEN = BACKUP_TOKEN;
  const refused = await storePhoto(key);
  const deletable = await storePhoto(key);
  for (const { id } of [refused, deletable]) {
    fake.zsets.get('diary:photo-pending')!.set(id, Date.now() - 2 * 3_600_000);
  }
  const object = (id: string) => `${PHOTO_BUCKET}/diary/photos/${id}`;
  const backup = () =>
    backupRoute.POST(
      call('/api/diary/backup', {
        method: 'POST',
        origin: null,
        headers: { authorization: `Bearer ${BACKUP_TOKEN}` },
      })
    );
  mock.method(console, 'error', () => {});

  // R2 refuses one object: only the other photo is forgotten.
  r2.refusedDeletes.add(object(refused.id));
  const partly = await backup();
  assert.equal(partly.status, 200);
  const out = (await partly.json()) as Record<string, unknown>;
  assert.equal(out.purged, 1);
  assert.equal(out.purgeFailed, true);
  assert.ok(r2.text(String(out.key)));
  assert.ok(fake.hashes.get('diary:photos')?.has(refused.id));
  assert.equal(fake.hashes.get('diary:photos')?.has(deletable.id), false);
  assert.ok(r2.objects.has(object(refused.id)));

  // Every delete throws: the backup still stands.
  r2.deletesFail = true;
  const failed = await backup();
  assert.equal(failed.status, 200);
  const again = (await failed.json()) as Record<string, unknown>;
  assert.equal(again.purgeFailed, true);
  assert.equal(again.purged, 0);
  assert.ok(fake.hashes.get('diary:photos')?.has(refused.id));
});

test('the backup answers 503 when it is not configured', async () => {
  const res = await backupRoute.POST(
    call('/api/diary/backup', {
      method: 'POST',
      headers: { authorization: `Bearer ${BACKUP_TOKEN}` },
    })
  );
  assert.equal(res.status, 503);
});

// --- 20: the second copy ----------------------------------------------------------------

const MIRROR_BUCKET = 'mirror-bucket';
const b2 = new FakeR2();

/** A fresh, empty mirror bucket, installed as @/lib/mirror's `mirror`. */
function freshMirror() {
  b2.reset();
  setMirror({ client: b2, bucket: MIRROR_BUCKET });
}

function postMirror(c: Call = {}) {
  return mirrorRoute.POST(
    call('/api/diary/mirror', {
      method: 'POST',
      origin: null,
      headers: { authorization: `Bearer ${BACKUP_TOKEN}` },
      ...c,
    })
  );
}

function postBackup() {
  return backupRoute.POST(
    call('/api/diary/backup', {
      method: 'POST',
      origin: null,
      headers: { authorization: `Bearer ${BACKUP_TOKEN}` },
    })
  );
}

test('the mirror needs its token before it reads anything, and answers counts only', async () => {
  const device = dev.newAuthenticator(0);
  const { key } = await setUp(device);
  await storePhotoEntry(key, 1_000, 'mirrored words');
  process.env.DIARY_BACKUP_TOKEN = BACKUP_TOKEN;
  freshMirror();
  const r2Sent = mock.method(r2, 'send');
  const b2Sent = mock.method(b2, 'send');

  fake.calls.length = 0;
  for (const authorization of [
    undefined,
    'Bearer wrong',
    `Bearer ${BACKUP_TOKEN}x`,
    `Basic ${BACKUP_TOKEN}`,
    BACKUP_TOKEN,
  ]) {
    const res = await postMirror({
      headers: authorization ? { authorization } : {},
    });
    assert.equal(res.status, 401, String(authorization));
    assert.deepEqual(await res.json(), { error: 'unauthorized' });
  }
  assert.deepEqual(fake.calls, []);
  assert.equal(r2Sent.mock.callCount(), 0);
  assert.equal(b2Sent.mock.callCount(), 0);

  const res = await postMirror();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const out = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(out).sort(), [
    'bytes',
    'copied',
    'error',
    'failed',
    'files',
    'pending',
  ]);
  assert.equal(out.files, 1);
  assert.equal(out.copied, 1);
  // The photo records' ids, then the records: no entry is read.
  assert.deepEqual(fake.calls, ['hkeys', 'eval']);
});

test('off the diary host the mirror is a 404 and touches nothing', async () => {
  process.env.DIARY_BACKUP_TOKEN = BACKUP_TOKEN;
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  freshMirror();
  const b2Sent = mock.method(b2, 'send');
  fake.calls.length = 0;
  const res = await postMirror({ host: SITE_HOST });
  assert.equal(res.status, 404);
  assert.deepEqual(fake.calls, []);
  assert.equal(b2Sent.mock.callCount(), 0);
});

test('the mirror answers 503 when it, R2 or the token is not configured', async () => {
  const configs: [string, () => void][] = [
    ['no mirror', () => setMirror(null)],
    ['no token', () => delete process.env.DIARY_BACKUP_TOKEN],
    ['no backup bucket', () => delete process.env.R2_BACKUP_BUCKET_NAME],
  ];
  for (const [name, unset] of configs) {
    process.env.DIARY_BACKUP_TOKEN = BACKUP_TOKEN;
    process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
    freshMirror();
    unset();
    fake.calls.length = 0;
    const res = await postMirror();
    assert.equal(res.status, 503, name);
    assert.deepEqual(await res.json(), { error: 'mirror not configured' }, name);
    assert.deepEqual(fake.calls, [], name);
    assert.equal(b2.puts.length, 0, name);
  }
});

test('the mirror copies the export and the files of live and deleted entries, not uploads', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  process.env.DIARY_BACKUP_TOKEN = BACKUP_TOKEN;
  freshMirror();
  const kept = await storePhotoEntry(key, 1_000, 'kept');
  const deleted = await storePhotoEntry(key, 2_000, 'deleted');
  assert.equal((await deleteEntry(deleted.id, session)).status, 200);
  const pending = await storePhoto(key);
  const exported = (await (await postBackup()).json()) as { key: string };

  const first = await postMirror();
  assert.equal(first.status, 200);
  const objects = [
    exported.key,
    `diary/photos/${kept.photo}`,
    `diary/photos/${deleted.photo}`,
  ];
  const source = (k: string) => r2.objects.get(`${PHOTO_BUCKET}/${k}`);
  assert.deepEqual(await first.json(), {
    files: 3,
    copied: 3,
    bytes: objects.reduce((sum, k) => sum + (source(k)?.length ?? 0), 0),
    pending: 0,
    failed: 0,
    error: null,
  });
  assert.deepEqual(
    [...b2.objects.keys()].sort(),
    objects.map((k) => `${MIRROR_BUCKET}/${k}`).sort()
  );
  for (const k of objects) {
    const copy = b2.objects.get(`${MIRROR_BUCKET}/${k}`);
    assert.ok(copy && Buffer.from(copy).equals(Buffer.from(source(k) ?? [])), k);
  }
  assert.ok(r2.objects.has(`${PHOTO_BUCKET}/diary/photos/${pending.id}`));
  assert.equal(b2.objects.has(`${MIRROR_BUCKET}/diary/photos/${pending.id}`), false);

  const second = await postMirror();
  assert.equal(second.status, 200);
  const again = (await second.json()) as Record<string, unknown>;
  assert.equal(again.copied, 0);
  assert.equal(again.pending, 0);
  assert.deepEqual(b2.deletes, []);
});

test('a store or listing failure answers 503 and logs no detail', async () => {
  process.env.DIARY_BACKUP_TOKEN = BACKUP_TOKEN;
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  freshMirror();
  const logged: unknown[] = [];
  mock.method(console, 'error', (...args: unknown[]) => logged.push(...args));
  const redisDown = mock.method(fake, 'hkeys', async () => {
    throw new Error('ERR hkeys failed near zebracorn42');
  });
  const res = await postMirror();
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: 'diary unavailable' });
  redisDown.mock.restore();

  mock.method(b2, 'send', async () => {
    throw new Error('b2 listing failed near zebracorn42');
  });
  const listing = await postMirror();
  assert.equal(listing.status, 503);
  assert.deepEqual(await listing.json(), { error: 'diary unavailable' });
  assert.doesNotMatch(logged.map(String).join('\n'), /zebracorn42|failed near/);
});

// --- 21: session lifetime ---------------------------------------------------------------

test('an old-epoch, tampered or expired session is refused', async () => {
  const device = dev.newAuthenticator(0);
  const { session } = await setUp(device);
  assert.equal((await listEntries(session)).status, 200);
  assert.equal((await listEntries(`${session.slice(0, -2)}xx`)).status, 401);

  mock.timers.enable({ apis: ['Date'], now: Date.now() + 31 * 60_000 });
  assert.equal((await listEntries(session)).status, 401);
  mock.timers.reset();

  // A CMS logout or passkey removal bumps the shared epoch: the diary locks too.
  await webauthnStore.revokeSessions();
  assert.equal((await listEntries(session)).status, 401);
});

test('a session is refreshed after five minutes of use, so activity keeps it alive', async () => {
  const device = dev.newAuthenticator(0);
  const { session } = await setUp(device);
  assert.equal(setCookies(await listEntries(session)).get('diary_session'), undefined);

  mock.timers.enable({ apis: ['Date'], now: Date.now() + 6 * 60_000 });
  const refreshed = setCookies(await listEntries(session)).get('diary_session');
  assert.ok(refreshed && refreshed !== session);
  // 33 minutes after the unlock the first cookie (30 min) is dead; the one
  // refreshed at minute 6 lives to minute 36.
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 33 * 60_000 });
  assert.equal((await listEntries(session)).status, 401);
  assert.equal((await listEntries(refreshed)).status, 200);
});

test('lock clears the diary cookie and leaves the session epoch alone', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  await unlock(device);
  const epoch = await webauthnStore.getSessionEpoch();
  const res = await lockRoute.POST(call('/api/diary/lock', { body: {} }));
  assert.equal(res.status, 200);
  assert.match(res.headers.getSetCookie().join('\n'), /diary_session=; .*Max-Age=0/);
  assert.equal(await webauthnStore.getSessionEpoch(), epoch);
});

// --- agent connections -----------------------------------------------------------------

test('connecting an agent needs a passkey unlock in the last five minutes', async () => {
  const device = dev.newAuthenticator(0);
  const { session, raw } = await setUp(device);
  const start = Date.now();

  mock.timers.enable({ apis: ['Date'], now: start + 4 * 60_000 });
  assert.equal((await connect((await agentBody(raw)).body, session)).status, 201);

  // Past five minutes, a session kept alive by refreshes still carries the
  // old unlock time.
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: start + 6 * 60_000 });
  const refreshed = setCookies(await listEntries(session)).get('diary_session');
  assert.ok(refreshed);
  for (const s of [session, refreshed]) {
    const res = await connect((await agentBody(raw)).body, s);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'unlock again' });
  }
  assert.equal((await diaryStore.listAgents()).length, 1);

  // A fresh unlock opens it again.
  const { session: fresh } = await unlock(device);
  assert.equal((await connect((await agentBody(raw)).body, fresh)).status, 201);
});

test('connecting stores the wrap verbatim; the agent list never shows it', async () => {
  const device = dev.newAuthenticator(0);
  const { session, raw } = await setUp(device);
  const now = Date.now();
  mock.timers.enable({ apis: ['Date'], now });
  const a = await agentBody(raw, 'instinct');
  const res = await connect(a.body, session);
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { ok: true });
  const b = await agentBody(raw, 'laptop');
  assert.equal((await connect(b.body, session)).status, 201);

  const { id, ...rest } = a.body;
  assert.deepEqual(await diaryStore.getAgent(id), { v: 1, ...rest, at: now });
  // The link's secret opens the stored wrap, and nothing else does.
  const stored = await diaryStore.getAgent(id);
  assert.ok(stored);
  assert.deepEqual(
    await unwrapForPasskey(
      await kekFromAgentSecret(a.secret),
      stored.wrap,
      agentWrapId(id)
    ),
    raw
  );

  await diaryStore.touchAgent(b.body.id, now + 5);
  const list = await agentsRoute.GET(
    call('/api/diary/agents', { cookies: { diary_session: session } })
  );
  assert.equal(list.status, 200);
  const text = await list.text();
  for (const secretish of [a.body.hash, a.body.wrap.ct, b.body.hash, b.body.wrap.ct]) {
    assert.ok(!text.includes(secretish));
  }
  const { agents } = JSON.parse(text) as { agents: Record<string, unknown>[] };
  assert.equal(agents.length, 2);
  for (const agent of agents) {
    assert.deepEqual(Object.keys(agent).sort(), [
      'at',
      'expiresAt',
      'id',
      'label',
      'tz',
      'used',
    ]);
  }
  const byId = new Map(agents.map((x) => [x.id, x]));
  assert.deepEqual(byId.get(a.body.id), {
    id: a.body.id,
    label: 'instinct',
    tz: 'Asia/Kolkata',
    at: now,
    used: null,
    expiresAt: now + 90 * DAY_MS,
  });
  assert.equal(byId.get(b.body.id)?.used, now + 5);
  assert.equal(byId.get(b.body.id)?.expiresAt, now + 5 + 90 * DAY_MS);
});

test('no more than the agent limit can be connected', async () => {
  const device = dev.newAuthenticator(0);
  const { session, raw } = await setUp(device);
  for (let i = 0; i < DIARY_AGENTS_MAX; i++) {
    assert.equal(
      (await connect((await agentBody(raw, `a${i}`)).body, session)).status,
      201
    );
  }
  const res = await connect((await agentBody(raw, 'one too many')).body, session);
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'too many agents' });
  assert.equal((await diaryStore.listAgents()).length, DIARY_AGENTS_MAX);
});

test('an agent cannot be connected before the diary exists: there is no proof to give', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  const { session } = await unlock(device);
  const res = await connect((await agentBody(newDataKeyBytes())).body, session, {
    proof: await manageProof(newDataKeyBytes()),
  });
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: 'bad proof' });
  assert.deepEqual(await diaryStore.listAgents(), []);
});

test('turning an agent off removes it; an unknown one is 404', async () => {
  const device = dev.newAuthenticator(0);
  const { session, raw } = await setUp(device);
  const { body } = await agentBody(raw);
  assert.equal((await connect(body, session)).status, 201);
  const res = await turnOff(body.id, session);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(await diaryStore.getAgent(body.id), null);
  const again = await turnOff(body.id, session);
  assert.equal(again.status, 404);
  assert.deepEqual(await again.json(), { error: 'no agent' });
});

test('the list says when each link expires, and drops links already expired', async () => {
  const device = dev.newAuthenticator(0);
  const { session, raw } = await setUp(device);
  const now = Date.now();
  mock.timers.enable({ apis: ['Date'], now });
  const fresh = await storedAgent(raw, 0, 'fresh');
  const used = await storedAgent(raw, 100 * DAY_MS, 'used');
  await diaryStore.touchAgent(used, now - 30 * DAY_MS);
  const edge = await storedAgent(raw, 90 * DAY_MS, 'edge');
  const idle = await storedAgent(raw, 90 * DAY_MS + 1, 'idle');
  // Made 95 days ago and kept 10 days ago, while it still worked.
  const kept = await storedAgent(raw, 95 * DAY_MS, 'kept');
  assert.equal(
    await diaryStore.keepAgent(kept, now - 10 * DAY_MS),
    now - 10 * DAY_MS + 90 * DAY_MS
  );

  const res = await listAgents(session);
  assert.equal(res.status, 200);
  const { agents } = (await res.json()) as {
    agents: { id: string; expiresAt: number }[];
  };
  assert.deepEqual(Object.fromEntries(agents.map((a) => [a.id, a.expiresAt])), {
    [fresh]: now + 90 * DAY_MS,
    [used]: now + 60 * DAY_MS,
    [edge]: now,
    [kept]: now + 80 * DAY_MS,
  });
  // The one past its 90 days is removed, wrap and all.
  assert.equal(await diaryStore.getAgent(idle), null);
});

test("keep resets a link's 90 days; it needs the session, the proof and the diary origin", async () => {
  const device = dev.newAuthenticator(0);
  const { session, raw } = await setUp(device);
  const now = Date.now();
  mock.timers.enable({ apis: ['Date'], now });
  const id = await storedAgent(raw, 80 * DAY_MS);
  const expiresAt = async () => {
    const body: { agents: { expiresAt: number }[] } = await (
      await listAgents(session)
    ).json();
    return body.agents[0].expiresAt;
  };

  const stranger = await agentRoute.POST(
    call(`/api/diary/agents/${id}`, { body: { action: 'keep' } }),
    idParams(id)
  );
  assert.equal(stranger.status, 401);
  assert.equal((await keep(id, session, { proof: null })).status, 401);
  const wrongProof = await keep(id, session, {
    proof: await manageProof(newDataKeyBytes()),
  });
  assert.equal(wrongProof.status, 403);
  assert.equal((await keep(id, session, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await keep(id, session, { contentType: 'text/plain' })).status, 415);
  for (const body of [{}, { action: 'drop' }, { action: 'keep', extra: 1 }, []]) {
    const bad = await agentRoute.POST(
      call(`/api/diary/agents/${id}`, { body, cookies: { diary_session: session } }),
      idParams(id)
    );
    assert.equal(bad.status, 400, JSON.stringify(body));
  }
  const unknown = await keep(SOME_ID, session);
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: 'no agent' });
  assert.equal(await expiresAt(), now + 10 * DAY_MS);

  const res = await keep(id, session);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, expiresAt: now + 90 * DAY_MS });
  assert.equal(await expiresAt(), now + 90 * DAY_MS);
  // Keeping is not a use.
  assert.equal((await diaryStore.listAgents())[0].used, null);

  // A link already past its 90 days is not revived: it is removed.
  const idle = await storedAgent(raw, 91 * DAY_MS, 'idle');
  const late = await keep(idle, session);
  assert.equal(late.status, 404);
  assert.equal(await diaryStore.getAgent(idle), null);
});

// --- entries ---------------------------------------------------------------------------

test('deleting an entry removes it; an unknown one is 404', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const keep = await storeEntry(key, 1_000, 'keep');
  const gone = await storeEntry(key, 2_000, 'gone');
  const res = await deleteEntry(gone, session);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual(
    (await diaryStore.listTimeline({ limit: 10 })).entries.map((e) => e.id),
    [keep]
  );
  for (const id of [gone, SOME_ID]) {
    const again = await deleteEntry(id, session);
    assert.equal(again.status, 404);
    assert.deepEqual(await again.json(), { error: 'no entry' });
  }
});

// --- photos ----------------------------------------------------------------------------

test('a photo is served to the session as ciphertext that opens to the image', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const { photo } = await storePhotoEntry(key, 1_000, 'with a photo');
  const res = await getPhoto(photo, session, { origin: null });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual(body, r2.objects.get(`${PHOTO_BUCKET}/diary/photos/${photo}`));
  const image = await openBytes(key, body, photoAad(photo));
  assert.equal((await sharp(image).metadata()).format, 'jpeg');

  // A cross-site page cannot fetch it with the cookie.
  const foreign = await getPhoto(photo, session, { origin: 'https://evil.example' });
  assert.equal(foreign.status, 403);
});

test('an unknown, pending or deleted entry’s photo is 404; a bad id is 400', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const pending = await storePhoto(key);
  const { id, photo } = await storePhotoEntry(key, 1_000, 'soon gone');
  assert.equal((await getPhoto(photo, session)).status, 200);
  assert.equal((await deleteEntry(id, session)).status, 200);
  for (const missing of [photo, pending.id, SOME_ID]) {
    const res = await getPhoto(missing, session);
    assert.equal(res.status, 404, missing);
    assert.deepEqual(await res.json(), { error: 'no photo' });
  }
  // The deleted entry's photo is in the trash, its bytes still in R2.
  assert.ok(fake.zsets.get('diary:photo-trash')?.has(photo));
  assert.ok(r2.objects.has(`${PHOTO_BUCKET}/diary/photos/${photo}`));
  assert.equal((await getPhoto('not-an-id', session)).status, 400);
});

// --- audio -----------------------------------------------------------------------------

test('an audio file is served to the session as ciphertext that opens to its bytes', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const { audio } = await storeAudioEntry(key, 1_000);
  const res = await getAudio(audio, session, { origin: null });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const body = new Uint8Array(await res.arrayBuffer());
  assert.equal(res.headers.get('content-length'), String(body.length));
  assert.deepEqual(body, r2.objects.get(`${PHOTO_BUCKET}/diary/photos/${audio}`));
  assert.deepEqual(await openBytes(key, body, audioAad(audio)), AUDIO_BYTES);
  // Bound to the audio label: the photo label does not open it.
  await assert.rejects(openBytes(key, body, photoAad(audio)));

  const foreign = await getAudio(audio, session, { origin: 'https://evil.example' });
  assert.equal(foreign.status, 403);
});

test('an unknown, pending or deleted entry’s audio is 404; a bad id is 400', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const pending = await storeAudio(key);
  const { id, audio } = await storeAudioEntry(key, 1_000);
  assert.equal((await getAudio(audio, session)).status, 200);
  assert.equal((await deleteEntry(id, session)).status, 200);
  for (const missing of [audio, pending.id, SOME_ID]) {
    const res = await getAudio(missing, session);
    assert.equal(res.status, 404, missing);
    assert.deepEqual(await res.json(), { error: 'no audio' });
  }
  assert.ok(fake.zsets.get('diary:photo-trash')?.has(audio));
  assert.ok(r2.objects.has(`${PHOTO_BUCKET}/diary/photos/${audio}`));
  assert.equal((await getAudio('not-an-id', session)).status, 400);
});

test('a photo id on the audio route and an audio id on the photo route are 404', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const { photo } = await storePhotoEntry(key, 1_000, 'a photo');
  const { audio } = await storeAudioEntry(key, 2_000);
  assert.equal((await getPhoto(photo, session)).status, 200);
  assert.equal((await getAudio(audio, session)).status, 200);

  const photoAsAudio = await getAudio(photo, session);
  assert.equal(photoAsAudio.status, 404);
  assert.deepEqual(await photoAsAudio.json(), { error: 'no audio' });
  const audioAsPhoto = await getPhoto(audio, session);
  assert.equal(audioAsPhoto.status, 404);
  assert.deepEqual(await audioAsPhoto.json(), { error: 'no photo' });
});

test('an agent link’s token opens no photo, audio file or video, nor the room', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key, raw } = await setUp(device);
  const agent = await agentBody(raw);
  assert.equal((await connect(agent.body, session)).status, 201);
  const { photo } = await storePhotoEntry(key, 1_000, 'a photo');
  const { audio } = await storeAudioEntry(key, 2_000);
  const { parts } = await recordVideo(session, key, 1);
  const bearer = { headers: { authorization: `Bearer ${agent.token}` }, origin: null };
  for (const res of [
    await photoRoute.GET(call(`/api/diary/photos/${photo}`, bearer), idParams(photo)),
    await audioRoute.GET(call(`/api/diary/audio/${audio}`, bearer), idParams(audio)),
    await videoRoute.GET(
      call(`/api/diary/video/${parts[0]}`, bearer),
      idParams(parts[0])
    ),
    await roomRoute.GET(call('/api/diary/room', bearer)),
  ]) {
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
});

// --- video: the owner's own sealed uploads ---------------------------------------------

const MiB = 1024 * 1024;
const PART_BYTES = Uint8Array.from({ length: 5000 }, (_, i) => (i * 17 + 3) & 0xff);

function putFile(
  id: string,
  bytes: Uint8Array<ArrayBuffer>,
  session: string,
  { query = 't=video/mp4', ...c }: Call & { query?: string } = {}
) {
  return filesRoute.PUT(
    call(`/api/diary/files/${id}?${query}`, {
      method: 'PUT',
      bytes,
      cookies: { diary_session: session },
      ...c,
    }),
    idParams(id)
  );
}

/** A part sealed the way /record seals one: under the video label, bound to a fresh id. */
async function sealedPart(key: CryptoKey, plain = PART_BYTES) {
  const id = newEntryId();
  return { id, body: await sealBytes(key, plain, videoAad(id)) };
}

function postEntry(body: unknown, session: string, c: Call = {}) {
  return entriesRoute.POST(
    call('/api/diary/entries', { body, cookies: { diary_session: session }, ...c })
  );
}

/** The body /record posts: its sealed entry, naming the parts in order. */
async function entryBody(key: CryptoKey, files: string[], a = Date.now()) {
  const id = newEntryId();
  const plain = JSON.stringify({
    v: 1,
    text: '',
    at: new Date(a).toISOString(),
    via: 'record',
    video: [{ t: 'video/mp4', parts: files, ms: 3000, w: 1280, h: 720 }],
  });
  return { id, ...(await seal(key, plain, entryAad(id))), a, files };
}

/** Uploads `n` sealed parts and posts their entry, as /record does on stop. */
async function recordVideo(session: string, key: CryptoKey, n = 2) {
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    const { id, body } = await sealedPart(key);
    assert.equal((await putFile(id, body, session)).status, 201);
    parts.push(id);
  }
  const body = await entryBody(key, parts);
  assert.equal((await postEntry(body, session)).status, 201);
  return { id: body.id, parts };
}

function getVideo(id: string, session: string, c: Call = {}) {
  return videoRoute.GET(
    call(`/api/diary/video/${id}`, { cookies: { diary_session: session }, ...c }),
    idParams(id)
  );
}

/** Everything an upload counts against, for "nothing changed" checks. */
function photoState() {
  return {
    records: Object.fromEntries(fake.hashes.get('diary:photos') ?? []),
    pending: Object.fromEntries(fake.zsets.get('diary:photo-pending') ?? []),
    bytes: Number(fake.strings.get('diary:photo-bytes') ?? 0),
    budget: Object.fromEntries(fake.zsets.get('diary:photo-budget:owner') ?? []),
    objects: [...r2.objects.keys()],
  };
}

test('only the open diary page can upload a file: session, origin, type, length, proof', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  const { id, body } = await sealedPart(key);
  const before = photoState();
  const cms = await signSession({ m: 'passkey', cid: 'x', ep: 0 }, SECRET);
  const refused: [string, Call, number, string][] = [
    ['no session', { cookies: {} }, 401, 'locked'],
    ['a CMS session', { cookies: { ks_session: cms } }, 401, 'locked'],
    ['the site host', { host: SITE_HOST, origin: SITE_URL }, 404, 'not found'],
    ['another origin', { origin: 'https://evil.example' }, 403, 'bad origin'],
    ['no origin', { origin: null }, 403, 'bad origin'],
    [
      'JSON',
      { contentType: 'application/json' },
      415,
      'expected application/octet-stream',
    ],
    ['a form', { contentType: 'text/plain' }, 415, 'expected application/octet-stream'],
    ['no length', { length: false }, 411, 'length required'],
    ['no proof', { proof: null }, 401, 'proof required'],
    ['a wrong proof', { proof: await manageProof(newDataKeyBytes()) }, 403, 'bad proof'],
  ];
  for (const [name, c, status, error] of refused) {
    const res = await putFile(id, body, session, c);
    assert.equal(res.status, status, name);
    assert.deepEqual(await res.json(), { error }, name);
    assert.equal(res.headers.get('cache-control'), 'no-store', name);
  }
  const huge = await putFile(id, new Uint8Array(4 * MiB + 1), session);
  assert.equal(huge.status, 413);
  assert.deepEqual(await huge.json(), { error: 'too large' });
  assert.deepEqual(photoState(), before);
  assert.equal(r2.puts.length, 0);
});

test('a file id, type and size are checked before anything is stored', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  const { id, body } = await sealedPart(key);
  for (const bad of ['not-an-id', 'A'.repeat(17), 'AAAAAAAA/AAAAAAA']) {
    assert.equal((await putFile(bad, body, session)).status, 400, bad);
  }
  for (const query of ['t=audio/ogg', 't=image/png', '', 't=video/mp4&w=-1', 't=x']) {
    assert.equal((await putFile(id, body, session, { query })).status, 400, query);
  }
  const small = await putFile(id, new Uint8Array(28), session);
  assert.equal(small.status, 400);
  assert.deepEqual(await small.json(), { error: 'too small' });
  assert.equal(r2.puts.length, 0);
  assert.equal(fake.hashes.has('diary:photos'), false);
});

test('an uploaded part is stored as sent, pending for the owner and marked as video', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  const part = await sealedPart(key);
  const res = await putFile(part.id, part.body, session, {
    query: 't=video/mp4&w=9&h=9',
  });
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual(r2.objects.get(`${PHOTO_BUCKET}/diary/photos/${part.id}`), part.body);
  const record = JSON.parse(fake.hashes.get('diary:photos')?.get(part.id) ?? 'null');
  assert.deepEqual(record, {
    v: 1,
    e: null,
    b: part.body.length,
    t: 'video/mp4',
    w: 0,
    h: 0,
    at: record.at,
    k: 'v',
  });
  assert.ok(await diaryStore.pendingPhoto(part.id));

  // The first frame is an ordinary photo: no kind marker, its size kept.
  const posterId = newEntryId();
  const poster = await sealBytes(key, new Uint8Array(300).fill(4), photoAad(posterId));
  const posted = await putFile(posterId, poster, session, {
    query: 't=image/jpeg&w=640&h=360',
  });
  assert.equal(posted.status, 201);
  const posterRecord = JSON.parse(fake.hashes.get('diary:photos')?.get(posterId) ?? '');
  assert.equal(posterRecord.t, 'image/jpeg');
  assert.equal(posterRecord.k, undefined);
  assert.deepEqual([posterRecord.w, posterRecord.h], [640, 360]);

  const state = photoState();
  assert.equal(state.bytes, part.body.length + poster.length);
  assert.deepEqual(
    Object.keys(state.budget).sort(),
    [`${part.id}:${part.body.length}`, `${posterId}:${poster.length}`].sort()
  );

  // The same id again never overwrites what is stored.
  const again = await putFile(part.id, new Uint8Array(500).fill(1), session);
  assert.equal(again.status, 409);
  assert.deepEqual(await again.json(), { error: 'exists' });
  assert.deepEqual(r2.objects.get(`${PHOTO_BUCKET}/diary/photos/${part.id}`), part.body);
  assert.deepEqual(photoState(), state);
});

test('a full diary, a spent daily budget or R2 down refuses an upload and counts nothing', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  const { id, body } = await sealedPart(key);

  fake.strings.set('diary:photo-bytes', String(diaryStore.DIARY_PHOTO_BYTES_MAX));
  const full = await putFile(id, body, session);
  assert.equal(full.status, 409);
  assert.deepEqual(await full.json(), { error: 'no room' });
  fake.strings.set('diary:photo-bytes', '0');

  fake.zsets.set(
    'diary:photo-budget:owner',
    new Map([[`${SOME_ID}:${1024 ** 3}`, Date.now() - 1_000]])
  );
  const spent = await putFile(id, body, session);
  assert.equal(spent.status, 429);
  assert.deepEqual(await spent.json(), { error: 'daily storage budget used up' });
  fake.zsets.delete('diary:photo-budget:owner');

  const before = photoState();
  mock.method(console, 'error', () => {});
  r2.putsFail = true;
  const down = await putFile(id, body, session);
  assert.equal(down.status, 503);
  assert.deepEqual(await down.json(), { error: 'could not store the file' });
  assert.deepEqual(photoState(), before);
  assert.equal(fake.hashes.get('diary:photos')?.has(id) ?? false, false);
  r2.putsFail = false;

  delete process.env.R2_BACKUP_BUCKET_NAME;
  const unset = await putFile(id, body, session);
  assert.equal(unset.status, 503);
  assert.deepEqual(await unset.json(), { error: 'video unavailable' });
  assert.deepEqual(photoState(), before);
});

test('the page posts a sealed entry that claims its parts in order', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const { id, parts } = await recordVideo(session, key, 3);
  const listed = (await (await listEntries(session)).json()) as {
    entries: { id: string; iv: string; ct: string }[];
  };
  assert.deepEqual(
    listed.entries.map((e) => e.id),
    [id]
  );
  const plain = JSON.parse(await open(key, listed.entries[0], entryAad(id)));
  assert.deepEqual(plain.video[0].parts, parts);
  for (const part of parts) {
    const record = await diaryStore.livePhoto(part);
    assert.equal(record?.e, id, part);
    assert.equal(record?.k, 'v', part);
  }
  assert.equal(fake.hashes.get('diary:entry-photos')?.get(id), parts.join(' '));
  assert.deepEqual(photoState().pending, {});

  // The same entry again is refused, and changes nothing.
  const again = await postEntry({ ...(await entryBody(key, parts)), id }, session);
  assert.equal(again.status, 409);
  assert.deepEqual(await again.json(), { error: 'exists' });

  // Deleting it sends every part to the trash; none is served any more.
  assert.equal((await getVideo(parts[1], session)).status, 200);
  assert.equal((await deleteEntry(id, session)).status, 200);
  for (const part of parts) {
    assert.ok(fake.zsets.get('diary:photo-trash')?.has(part), part);
    assert.equal((await getVideo(part, session)).status, 404, part);
  }
});

test('an entry post is checked like every write: origin, proof, size and shape', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  const part = await sealedPart(key);
  assert.equal((await putFile(part.id, part.body, session)).status, 201);
  const body = await entryBody(key, [part.id]);
  const refused: [string, Call, number][] = [
    ['another origin', { origin: 'https://evil.example' }, 403],
    ['no origin', { origin: null }, 403],
    ['a form', { contentType: 'text/plain' }, 415],
    ['no length', { length: false }, 411],
    ['no proof', { proof: null }, 401],
    ['a wrong proof', { proof: await manageProof(newDataKeyBytes()) }, 403],
    ['8 001 bytes', { raw: `"${'x'.repeat(7_999)}"` }, 413],
    ['not JSON', { raw: '{"id":' }, 400],
  ];
  for (const [name, c, status] of refused) {
    assert.equal((await postEntry(body, session, c)).status, status, name);
  }
  for (const [name, bad] of [
    ['a part twice', { ...body, files: [part.id, part.id] }],
    ['no files', { ...body, files: [] }],
    ['82 files', { ...body, files: Array.from({ length: 82 }, () => newEntryId()) }],
    ['an extra field', { ...body, via: 'record' }],
    ['a bad id', { ...body, id: 'short' }],
    ['no time', { ...body, a: undefined }],
  ] as const) {
    assert.equal((await postEntry(bad, session)).status, 400, name);
  }
  // A file that is not waiting for an entry: refused, nothing stored.
  const gone = await postEntry({ ...body, files: [part.id, SOME_ID] }, session);
  assert.equal(gone.status, 409);
  assert.deepEqual(await gone.json(), { error: 'files expired' });
  assert.deepEqual((await diaryStore.listTimeline({ limit: 10 })).entries, []);
  assert.ok(await diaryStore.pendingPhoto(part.id));

  // A full diary refuses it and leaves the part waiting.
  fake.strings.set('diary:bytes', String(diaryStore.DIARY_BYTES_MAX));
  const full = await postEntry(body, session);
  assert.equal(full.status, 409);
  assert.deepEqual(await full.json(), { error: 'diary full' });
  assert.ok(await diaryStore.pendingPhoto(part.id));
});

test('an entry never sits later than the server’s clock; an old one keeps its time', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  const score = (id: string) => fake.zsets.get('diary:timeline')?.get(id);

  const ahead = await sealedPart(key);
  assert.equal((await putFile(ahead.id, ahead.body, session)).status, 201);
  const future = await entryBody(key, [ahead.id], Date.now() + 3_600_000);
  assert.equal((await postEntry(future, session)).status, 201);
  const stored = score(future.id);
  assert.ok(stored !== undefined && stored <= Date.now(), String(stored));

  const late = await sealedPart(key);
  assert.equal((await putFile(late.id, late.body, session)).status, 201);
  const old = await entryBody(key, [late.id], Date.now() - 30 * DAY_MS);
  assert.equal((await postEntry(old, session)).status, 201);
  assert.equal(score(old.id), old.a);
});

test('a video part is served to the session as ciphertext that opens under the video label', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const { parts } = await recordVideo(session, key, 1);
  const [part] = parts;
  const res = await getVideo(part, session, { origin: null });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const body = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual(body, r2.objects.get(`${PHOTO_BUCKET}/diary/photos/${part}`));
  assert.deepEqual(await openBytes(key, body, videoAad(part)), PART_BYTES);
  await assert.rejects(openBytes(key, body, audioAad(part)));
  await assert.rejects(openBytes(key, body, photoAad(part)));

  assert.equal((await getVideo(part, session, { cookies: {} })).status, 401);
  assert.equal(
    (await getVideo(part, session, { origin: 'https://evil.example' })).status,
    403
  );
  assert.equal((await getVideo('not-an-id', session)).status, 400);
});

test('each kind has its own route: photo, audio and video ids never cross; pending is 404', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const { photo } = await storePhotoEntry(key, 1_000, 'a photo');
  const { audio } = await storeAudioEntry(key, 2_000);
  const { parts } = await recordVideo(session, key, 1);
  const pending = await sealedPart(key);
  assert.equal((await putFile(pending.id, pending.body, session)).status, 201);

  for (const id of [photo, audio, pending.id, SOME_ID]) {
    const res = await getVideo(id, session);
    assert.equal(res.status, 404, id);
    assert.deepEqual(await res.json(), { error: 'no video' });
  }
  const asPhoto = await getPhoto(parts[0], session);
  assert.equal(asPhoto.status, 404);
  assert.deepEqual(await asPhoto.json(), { error: 'no photo' });
  const asAudio = await getAudio(parts[0], session);
  assert.equal(asAudio.status, 404);
  assert.deepEqual(await asAudio.json(), { error: 'no audio' });
});

test('the room says how much of the 100 GiB the files use', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const room = (c: Call = {}) =>
    roomRoute.GET(call('/api/diary/room', { cookies: { diary_session: session }, ...c }));
  const empty = await room({ origin: null });
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await empty.json(), { used: 0, max: 100 * 1024 ** 3 });
  await recordVideo(session, key, 2);
  assert.deepEqual(await (await room()).json(), {
    used: photoState().bytes,
    max: 100 * 1024 ** 3,
  });
  assert.equal((await room({ cookies: {} })).status, 401);
  assert.equal((await room({ origin: 'https://evil.example' })).status, 403);
});

test('the backup lists audio records and purges audio trashed 31 days ago', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  process.env.DIARY_BACKUP_TOKEN = BACKUP_TOKEN;
  const kept = await storeAudioEntry(key, 1_000);
  const longDeleted = await storeAudioEntry(key, 2_000);
  assert.equal((await deleteEntry(longDeleted.id, session)).status, 200);
  fake.zsets
    .get('diary:photo-trash')!
    .set(longDeleted.audio, Date.now() - 31 * 24 * 3_600_000);
  const trashed = () => Number(fake.strings.get('diary:photo-trash-bytes'));
  const trashedBefore = trashed();
  const audioBytes = JSON.parse(
    fake.hashes.get('diary:photos')!.get(longDeleted.audio)!
  ).b;

  const res = await backupRoute.POST(
    call('/api/diary/backup', {
      method: 'POST',
      origin: null,
      headers: { authorization: `Bearer ${BACKUP_TOKEN}` },
    })
  );
  assert.equal(res.status, 200);
  const out = (await res.json()) as Record<string, unknown>;
  assert.equal(out.purged, 1);
  assert.equal(out.photos, 2);
  const object = (id: string) => `${PHOTO_BUCKET}/diary/photos/${id}`;
  assert.deepEqual(r2.deletes, [object(longDeleted.audio)]);
  assert.ok(r2.objects.has(object(kept.audio)));
  assert.equal(fake.hashes.get('diary:photos')?.has(longDeleted.audio), false);
  assert.equal(trashed(), trashedBefore - audioBytes);

  const backup = JSON.parse(r2.text(String(out.key)));
  const records = new Map(
    backup.photos.map((p: { id: string; e: string | null; t: string; w: number }) => [
      p.id,
      { e: p.e, t: p.t, w: p.w },
    ])
  );
  assert.deepEqual(
    records,
    new Map([
      [kept.audio, { e: kept.id, t: 'audio/ogg', w: 0 }],
      [longDeleted.audio, { e: longDeleted.id, t: 'audio/ogg', w: 0 }],
    ])
  );
});

test('the timeline pages newest first by `before`, and says where the next page starts', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const ids = [];
  for (const a of [1_000, 2_000, 3_000, 4_000, 5_000])
    ids.push(await storeEntry(key, a, `at ${a}`));
  type Page = { entries: { id: string; a: number }[]; next: number | null };
  const page = async (query: string) => {
    const res = await listEntries(session, query);
    assert.equal(res.status, 200, query);
    const body = (await res.json()) as Page;
    return [body.entries.map((e) => e.a), body.next];
  };
  assert.deepEqual(await page('?limit=2'), [[5_000, 4_000], 4_000]);
  assert.deepEqual(await page('?before=4000&limit=2'), [[3_000, 2_000], 2_000]);
  assert.deepEqual(await page('?before=2000&limit=2'), [[1_000], null]);
  assert.deepEqual(await page('?before=1000&limit=2'), [[], null]);
  assert.deepEqual(await page(''), [[5_000, 4_000, 3_000, 2_000, 1_000], null]);
  // A full last page still names a next page; that page is then empty.
  assert.deepEqual(await page('?limit=5'), [[5_000, 4_000, 3_000, 2_000, 1_000], 1_000]);
});

test('entries written in the same millisecond all show, and paging misses none', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const written = [];
  for (const text of ['one', 'two', 'three'])
    written.push(await storeEntry(key, 7_000, text));
  type Page = {
    entries: { id: string; iv: string; ct: string; a: number }[];
    next: number | null;
  };
  const first = (await (await listEntries(session, '?limit=2')).json()) as Page;
  assert.deepEqual(
    first.entries.map((e) => e.a),
    [7_002, 7_001]
  );
  assert.equal(first.next, 7_001);
  const before = first.next;
  const second = (await (
    await listEntries(session, `?before=${before}&limit=2`)
  ).json()) as Page;
  assert.deepEqual(
    second.entries.map((e) => e.a),
    [7_000]
  );
  const all = [...first.entries, ...second.entries];
  assert.deepEqual(
    all.map((e) => e.id),
    [...written].reverse()
  );
  // Moving the instant left the sealed text as written, still bound to its id.
  const texts = await Promise.all(
    all.map(async (e) => JSON.parse(await open(key, e, entryAad(e.id))).text)
  );
  assert.deepEqual(texts, ['three', 'two', 'one']);
});

// --- the happy path --------------------------------------------------------------------

test('unlock, set up, connect an agent, and read back what it wrote', async () => {
  const device = dev.newAuthenticator(0);
  const { session, first, key, raw, wrap, cid } = await setUp(device);
  assert.equal(first.initialized, false);
  assert.equal(first.wrap, null);
  assert.equal(first.credential, cid);

  // The next unlock finds the diary and this passkey's wrap.
  const again = await unlock(device);
  assert.equal(again.body.initialized, true);
  assert.deepEqual(again.body.wrap, wrap);

  const agent = await agentBody(raw);
  assert.equal((await connect(agent.body, session)).status, 201);
  // The agent link, holding only its secret, writes an entry.
  const stored = await diaryStore.getAgent(agent.body.id);
  assert.ok(stored);
  const agentKey = await importDataKey(
    await unwrapForPasskey(
      await kekFromAgentSecret(agent.secret),
      stored.wrap,
      agentWrapId(agent.body.id)
    )
  );
  const id = await storeEntry(agentKey, Date.UTC(2026, 11, 11, 14, 12), 'hello');

  const list = await listEntries(session);
  assert.equal(list.status, 200);
  const { entries, next } = (await list.json()) as {
    entries: { id: string; iv: string; ct: string; a: number }[];
    next: number | null;
  };
  assert.equal(next, null);
  assert.deepEqual(
    entries.map((e) => e.id),
    [id]
  );
  const plain = JSON.parse(await open(key, entries[0], entryAad(id)));
  assert.equal(plain.text, 'hello');
});

// --- diary passkeys: the first one, more, the list --------------------------------------

const SITE_DEV_HOST = 'localhost:3000';
const SITE_DEV_ORIGIN = 'http://localhost:3000';
const cmsSession = () => signSession({ m: 'passkey', cid: 'x', ep: 0 }, SECRET);

function mintSetup(c: Call = {}) {
  return setupRoute.POST(
    call('/api/auth/diary-setup', {
      body: {},
      host: SITE_DEV_HOST,
      origin: SITE_DEV_ORIGIN,
      ...c,
    })
  );
}

/** A setup code, minted the way the CMS page does it. */
async function setupCode(): Promise<string> {
  const res = await mintSetup({ cookies: { ks_session: await cmsSession() } });
  assert.equal(res.status, 200);
  const { url }: { url: string } = await res.json();
  const found = /^http:\/\/diary\.localhost:3000\/#setup=([A-Za-z0-9_-]{43})$/.exec(url);
  assert.ok(found, url);
  return found[1];
}

function enrollOptions(body: unknown, c: Call = {}) {
  return enrollOptionsRoute.POST(call('/api/diary/enroll/options', { body, ...c }));
}

type RegOptions = {
  challenge: string;
  rp: { id: string };
  user: { id: string };
  authenticatorSelection: unknown;
  extensions: { prf?: unknown };
  excludeCredentials: { id: string }[];
};
type Enrolling = { nonce: string; options: RegOptions };

async function startEnroll(body: unknown, c: Call = {}): Promise<Enrolling> {
  const res = await enrollOptions(body, c);
  assert.equal(res.status, 200, `enroll options refused: ${res.status}`);
  const nonce = setCookies(res).get('diary_chal');
  assert.ok(nonce);
  return { nonce, options: (await res.json()) as Enrolling['options'] };
}

function enrollVerify(body: unknown, nonce: string, c: Call = {}) {
  return enrollVerifyRoute.POST(
    call('/api/diary/enroll/verify', { body, cookies: { diary_chal: nonce }, ...c })
  );
}

/** What the browser reports from navigator.credentials.create(). */
function registration(a: Authenticator, challenge: string, prf = true) {
  return {
    ...dev.attest(a, challenge),
    clientExtensionResults: prf ? { prf: { enabled: true } } : {},
  };
}

/** Options then verify for `a`, with a setup code or a diary session. */
async function addPasskey(
  a: Authenticator,
  auth: { setup: string } | { session: string },
  prf = true
) {
  const body = 'setup' in auth ? { setup: auth.setup } : {};
  const cookies: Record<string, string> =
    'session' in auth ? { diary_session: auth.session } : {};
  const { nonce, options } = await startEnroll(body, { cookies });
  return enrollVerify(
    { ...body, response: registration(a, options.challenge, prf) },
    nonce,
    { cookies: { ...cookies, diary_chal: nonce } }
  );
}

function listPasskeys(session: string) {
  return passkeysRoute.GET(
    call('/api/diary/passkeys', { cookies: { diary_session: session } })
  );
}

function removePasskey(id: string, session: string, c: Call = {}) {
  return passkeyRoute.DELETE(
    call(`/api/diary/passkeys/${id}`, {
      method: 'DELETE',
      cookies: { diary_session: session },
      ...c,
    }),
    idParams(id)
  );
}

test('the setup code needs the CMS session cookie; the enroll token never mints one', async () => {
  process.env.KEYSTATIC_ENROLL_TOKEN = 't'.repeat(48);
  const token = { 'x-enroll-token': 't'.repeat(48) };
  const session = await cmsSession();
  assert.equal((await mintSetup()).status, 401);
  assert.equal((await mintSetup({ headers: token })).status, 401);
  assert.equal(
    (await mintSetup({ headers: token, cookies: { ks_session: session } })).status,
    401
  );
  // A diary session is not a CMS session, under either name.
  const device = dev.newAuthenticator(0);
  await enroll(device);
  const diary = (await unlock(device)).session;
  const variants: Record<string, string>[] = [
    { ks_session: diary },
    { diary_session: diary },
  ];
  for (const cookies of variants) {
    assert.equal((await mintSetup({ cookies })).status, 401);
  }
  await diaryCreds.removeDiaryCredential(b64u(device.id));
  assert.equal(
    (await mintSetup({ cookies: { ks_session: session }, origin: DEV_ORIGIN })).status,
    403
  );
  assert.equal(
    (
      await mintSetup({
        cookies: { ks_session: session },
        host: DEV_HOST,
        origin: DEV_ORIGIN,
      })
    ).status,
    404
  );
  assert.equal(
    [...fake.strings.keys()].filter((k) => k.startsWith('diary:setup:')).length,
    0
  );

  const code = await setupCode();
  const stored = [...fake.strings].filter(([k]) => k.startsWith('diary:setup:'));
  assert.equal(stored.length, 1);
  assert.equal(stored[0][0], `diary:setup:${diaryCreds.setupCodeHash(code)}`);
  assert.ok(!stored[0][1].includes(code), 'the code itself was stored');
});

test('the first passkey: a setup code makes it, once, and no session comes with it', async () => {
  const code = await setupCode();
  const device = dev.newAuthenticator(0);
  const { nonce, options } = await startEnroll({ setup: code });
  assert.equal(options.rp.id, 'diary.localhost');
  assert.equal(options.user.id, b64u(new TextEncoder().encode('diary-owner')));
  assert.deepEqual(options.authenticatorSelection, {
    residentKey: 'required',
    userVerification: 'required',
    requireResidentKey: true,
  });
  assert.deepEqual(options.extensions.prf, {});
  assert.deepEqual(options.excludeCredentials, []);

  const res = await enrollVerify(
    { setup: code, response: registration(device, options.challenge) },
    nonce
  );
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { ok: true, id: b64u(device.id) });
  assert.equal(setCookies(res).get('diary_session'), undefined);
  const saved = await diaryCreds.getDiaryCredential(b64u(device.id));
  assert.equal(saved?.prf, true);
  assert.equal(saved?.lastUsedAt, null);
  // Never in the CMS store.
  assert.equal(await webauthnStore.getCredential(b64u(device.id)), null);

  // Used up: the same code makes nothing more.
  const again = await enrollOptions({ setup: code });
  assert.equal(again.status, 401);
  assert.deepEqual(await again.json(), { error: 'setup code expired' });

  // The passkey it made unlocks.
  await unlock(device);
});

test('until the diary is created a fresh setup code replaces the passkey; after, nothing adds one', async () => {
  const first = dev.newAuthenticator(0);
  assert.equal((await addPasskey(first, { setup: await setupCode() })).status, 201);

  // Its first unlock created no diary (say, the browser gave no PRF output):
  // the owner sets up again from the CMS, even on the same device.
  const fresh = await setupCode();
  const { options } = await startEnroll({ setup: fresh });
  assert.deepEqual(options.excludeCredentials, []);
  const second = dev.newAuthenticator(0);
  assert.equal((await addPasskey(second, { setup: fresh })).status, 201);
  assert.deepEqual(
    (await diaryCreds.listDiaryCredentials()).map((c) => c.id),
    [b64u(second.id)]
  );

  // A code minted, and a registration started, before the diary existed.
  const early = await setupCode();
  const late = await setupCode();
  const lateStart = await startEnroll({ setup: late });

  const { session } = await unlock(second);
  await createDiary(session, await cidOf(second));

  const mint = await mintSetup({ cookies: { ks_session: await cmsSession() } });
  assert.equal(mint.status, 409);
  assert.deepEqual(await mint.json(), { error: 'diary already set up' });
  const options409 = await enrollOptions({ setup: early });
  assert.equal(options409.status, 409);
  assert.deepEqual(await options409.json(), { error: 'diary already set up' });
  const verify409 = await enrollVerify(
    {
      setup: late,
      response: registration(dev.newAuthenticator(0), lateStart.options.challenge),
    },
    lateStart.nonce
  );
  assert.equal(verify409.status, 409);
  assert.deepEqual(await verify409.json(), { error: 'diary already set up' });
  assert.equal((await diaryCreds.listDiaryCredentials()).length, 1);
});

test('before the diary exists, a setup passkey evicts the one before it and ends its sessions', async () => {
  const owner = dev.newAuthenticator(0);
  assert.equal((await addPasskey(owner, { setup: await setupCode() })).status, 201);
  const { session: ownerSession } = await unlock(owner);

  // Someone else holding a CMS session sets up their own passkey.
  const other = dev.newAuthenticator(0);
  assert.equal((await addPasskey(other, { setup: await setupCode() })).status, 201);
  assert.deepEqual(
    (await diaryCreds.listDiaryCredentials()).map((c) => c.id),
    [b64u(other.id)]
  );
  const ended = await listEntries(ownerSession);
  assert.equal(ended.status, 401);
  assert.deepEqual(await ended.json(), { error: 'locked' });
  // So the evicted passkey's session cannot create the diary either.
  const init = await initRoute.POST(
    call('/api/diary/init', { body: {}, cookies: { diary_session: ownerSession } })
  );
  assert.equal(init.status, 401);

  // However many setups run, there is one passkey, and the next setup works.
  for (let i = 0; i < DIARY_PASSKEYS_MAX; i++) {
    const res = await addPasskey(dev.newAuthenticator(0), { setup: await setupCode() });
    assert.equal(res.status, 201);
  }
  assert.equal((await diaryCreds.listDiaryCredentials()).length, 1);
  assert.equal(fake.hashes.get('diary:cred-cids')?.size, 1);
});

test('a diary missing only its recovery record still counts as created', async () => {
  const { key } = await setUp(dev.newAuthenticator(0));
  await storeEntry(key, 1_000, 'kept');
  await fake.del('diary:recovery');

  const mint = await mintSetup({ cookies: { ks_session: await cmsSession() } });
  assert.equal(mint.status, 409);
  const code = diaryCreds.newSetupCode();
  await diaryCreds.putSetupCode(code, 0);
  const options = await enrollOptions({ setup: code });
  assert.equal(options.status, 409);
  assert.deepEqual(await options.json(), { error: 'diary already set up' });
  const device = dev.newAuthenticator(0);
  const saved = await diaryCreds.saveDiaryCredential(
    {
      id: b64u(device.id),
      publicKey: b64u(device.cose),
      counter: 0,
      transports: ['internal'],
      deviceType: 'multiDevice',
      backedUp: true,
      label: 'test',
      createdAt: Date.now(),
      prf: true,
    },
    { first: true }
  );
  assert.equal(saved, 'diary-exists');
  assert.equal((await diaryCreds.listDiaryCredentials()).length, 1);
});

test('a wrong, malformed or expired setup code adds nothing', async () => {
  const wrong = b64u(new Uint8Array(32).fill(1));
  const res = await enrollOptions({ setup: wrong });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: 'setup code expired' });
  assert.equal((await enrollOptions({ setup: 'short' })).status, 400);

  const code = await setupCode();
  const device = dev.newAuthenticator(0);
  const { nonce, options } = await startEnroll({ setup: code });
  const wrongVerify = await enrollVerify(
    { setup: wrong, response: registration(device, options.challenge) },
    nonce
  );
  assert.equal(wrongVerify.status, 401);

  const late = await startEnroll({ setup: code });
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
  const expired = await enrollVerify(
    { setup: code, response: registration(device, late.options.challenge) },
    late.nonce
  );
  assert.equal(expired.status, 401);
  assert.equal((await enrollOptions({ setup: code })).status, 401);
  assert.equal(await diaryCreds.hasDiaryCredentials(), false);
});

test('a setup code ends with the CMS sessions: a logout refuses it at both steps', async () => {
  const code = await setupCode();
  const device = dev.newAuthenticator(0);
  const { nonce, options } = await startEnroll({ setup: code });
  await webauthnStore.revokeSessions();

  const step1 = await enrollOptions({ setup: code });
  assert.equal(step1.status, 401);
  assert.deepEqual(await step1.json(), { error: 'setup code expired' });
  const step2 = await enrollVerify(
    { setup: code, response: registration(device, options.challenge) },
    nonce
  );
  assert.equal(step2.status, 401);
  assert.deepEqual(await step2.json(), { error: 'setup code expired' });
  assert.equal(await diaryCreds.hasDiaryCredentials(), false);
});

test('a passkey without PRF is refused, nothing is saved, and the code still works', async () => {
  const code = await setupCode();
  const device = dev.newAuthenticator(0);
  const res = await addPasskey(device, { setup: code }, false);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'no prf' });
  assert.equal(await diaryCreds.hasDiaryCredentials(), false);
  // `enabled: false` is the same refusal.
  const { nonce, options } = await startEnroll({ setup: code });
  const off = await enrollVerify(
    {
      setup: code,
      response: {
        ...dev.attest(device, options.challenge),
        clientExtensionResults: { prf: { enabled: false } },
      },
    },
    nonce
  );
  assert.equal(off.status, 400);
  assert.equal(await diaryCreds.hasDiaryCredentials(), false);

  assert.equal((await addPasskey(device, { setup: code })).status, 201);
});

test('a passkey its own record could not hold is refused, nothing is saved, and the code still works', async () => {
  const code = await setupCode();
  const fits = dev.newAuthenticator(0);
  const longId = { ...fits, id: new Uint8Array(1024).fill(1) };
  // A valid key with an unknown parameter that makes it too long to store.
  const cose = new Uint8Array([
    0xa6,
    ...fits.cose.subarray(1),
    ...[0x39, 0xff, 0xff, 0x59, 0x0f, 0xa0],
    ...new Uint8Array(4000),
  ]);
  const longKey = { ...fits, cose };
  for (const device of [longId, longKey]) {
    const res = await addPasskey(device, { setup: code });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'registration failed' });
    assert.equal(await diaryCreds.hasDiaryCredentials(), false);
  }
  assert.equal((await addPasskey(fits, { setup: code })).status, 201);
});

test('a passkey with the longest id WebAuthn allows is listed, unlocks and can be removed', async () => {
  const first = dev.newAuthenticator(0);
  const { session } = await setUp(first);
  const long = { ...dev.newAuthenticator(0), id: new Uint8Array(1023).fill(7) };
  assert.equal((await addPasskey(long, { session })).status, 201);
  const { passkeys } = (await (await listPasskeys(session)).json()) as {
    passkeys: { id: string }[];
  };
  assert.deepEqual(
    passkeys.map((p) => p.id).sort(),
    [b64u(first.id), b64u(long.id)].sort()
  );
  await unlock(long);
  assert.equal((await removePasskey(b64u(long.id), session)).status, 200);
  assert.equal((await diaryCreds.listDiaryCredentials()).length, 1);
});

test('an enroll challenge is its own: an unlock challenge cannot register, nor the reverse', async () => {
  const code = await setupCode();
  const device = dev.newAuthenticator(0);
  const enrolling = await startEnroll({ setup: code });
  await enroll(dev.newAuthenticator(0));
  const u = await unlockOptions();
  const res = await enrollVerify(
    { setup: code, response: registration(device, u.challenge) },
    u.nonce
  );
  assert.equal(res.status, 400);

  await enroll(device);
  const reverse = await unlockVerify(
    dev.assertion(device, enrolling.options.challenge, 0),
    enrolling.nonce
  );
  assert.equal(reverse.status, 400);
});

test('another passkey needs a recent unlock, and the page links it with that passkey alone', async () => {
  const first = dev.newAuthenticator(0);
  const { session, raw } = await setUp(first);
  const start = Date.now();

  mock.timers.enable({ apis: ['Date'], now: start + 6 * 60_000 });
  const stale = await enrollOptions({}, { cookies: { diary_session: session } });
  assert.equal(stale.status, 401);
  assert.deepEqual(await stale.json(), { error: 'unlock again' });
  mock.timers.reset();

  const { session: fresh } = await unlock(first);
  const second = dev.newAuthenticator(0);
  const { options } = await startEnroll({}, { cookies: { diary_session: fresh } });
  assert.deepEqual(
    options.excludeCredentials.map((c) => c.id),
    [b64u(first.id)]
  );
  const added = await addPasskey(second, { session: fresh });
  assert.equal(added.status, 201);
  assert.equal(setCookies(added).get('diary_session'), undefined);
  const noPrf = await addPasskey(dev.newAuthenticator(0), { session: fresh }, false);
  assert.equal(noPrf.status, 400);
  assert.equal((await diaryCreds.listDiaryCredentials()).length, 2);

  // The unlock offers the new passkey alone, and its session links it.
  const restricted = await optionsRoute.POST(
    call('/api/diary/unlock/options', { body: { credential: b64u(second.id) } })
  );
  assert.equal(restricted.status, 200);
  const nonce = setCookies(restricted).get('diary_chal') ?? '';
  const opts = (await restricted.json()) as {
    challenge: string;
    allowCredentials: { id: string }[];
  };
  assert.deepEqual(
    opts.allowCredentials.map((c) => c.id),
    [b64u(second.id)]
  );
  const linked = await unlockVerify(dev.assertion(second, opts.challenge, 0), nonce);
  assert.equal(linked.status, 200);
  const body = (await linked.json()) as { credential: string; wrap: unknown };
  assert.equal(body.credential, await cidOf(second));
  assert.equal(body.wrap, null);
  const secondSession = setCookies(linked).get('diary_session') ?? '';
  const wrap = await wrapForPasskey(
    await kekFromPrf(new Uint8Array(32).fill(9)),
    raw,
    body.credential
  );
  const keys = await keysRoute.POST(
    call('/api/diary/keys', { body: { wrap }, cookies: { diary_session: secondSession } })
  );
  assert.equal(keys.status, 201);
  assert.deepEqual(await diaryStore.getKeyWrap(body.credential), wrap);
});

test('no more than the passkey limit can be added', async () => {
  const first = dev.newAuthenticator(0);
  const { session } = await setUp(first);
  for (let i = 1; i < DIARY_PASSKEYS_MAX; i++) await enroll(dev.newAuthenticator(0));
  const res = await enrollOptions({}, { cookies: { diary_session: session } });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'too many passkeys' });
});

test('the passkeys list: names and times, linked or not, never a key', async () => {
  const first = dev.newAuthenticator(0);
  const { session, cid } = await setUp(first);
  const phone = dev.newAuthenticator(0);
  await enroll(phone, 'iphone');
  const res = await listPasskeys(session);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes(b64u(first.cose)) && !text.includes(cid));
  const { passkeys } = JSON.parse(text) as { passkeys: Record<string, unknown>[] };
  assert.equal(passkeys.length, 2);
  for (const p of passkeys) {
    assert.deepEqual(Object.keys(p).sort(), [
      'createdAt',
      'current',
      'id',
      'label',
      'lastUsedAt',
      'linked',
      'suspended',
    ]);
  }
  const byId = new Map(passkeys.map((p) => [p.id, p]));
  assert.equal(byId.get(b64u(first.id))?.linked, true);
  assert.equal(byId.get(b64u(first.id))?.current, true);
  assert.equal(typeof byId.get(b64u(first.id))?.lastUsedAt, 'number');
  assert.equal(byId.get(b64u(phone.id))?.label, 'iphone');
  assert.equal(byId.get(b64u(phone.id))?.linked, false);
  assert.equal(byId.get(b64u(phone.id))?.current, false);
  assert.equal(byId.get(b64u(phone.id))?.lastUsedAt, null);
  assert.equal(byId.get(b64u(phone.id))?.suspended, false);
});

test('removing a passkey: a recent unlock, never the one in use, never the last linked', async () => {
  const first = dev.newAuthenticator(0);
  const { session, cid, raw } = await setUp(first);
  const spare = dev.newAuthenticator(0);
  await enroll(spare);

  const inUse = await removePasskey(b64u(first.id), session);
  assert.equal(inUse.status, 409);
  assert.deepEqual(await inUse.json(), { error: 'in use' });

  mock.timers.enable({ apis: ['Date'], now: Date.now() + 6 * 60_000 });
  const stale = await removePasskey(b64u(spare.id), session);
  assert.equal(stale.status, 401);
  assert.deepEqual(await stale.json(), { error: 'unlock again' });
  mock.timers.reset();

  // An unlinked one goes; the sessions it minted end with it.
  const { session: spareSession } = await unlock(spare);
  const { session: fresh } = await unlock(first);
  assert.equal((await removePasskey(b64u(spare.id), fresh)).status, 200);
  assert.equal(await diaryCreds.getDiaryCredential(b64u(spare.id)), null);
  const orphan = await keysRoute.POST(
    call('/api/diary/keys', {
      body: {
        wrap: await wrapForPasskey(
          await kekFromPrf(new Uint8Array(32)),
          raw,
          await cidOf(spare)
        ),
      },
      cookies: { diary_session: spareSession },
    })
  );
  assert.equal(orphan.status, 401);
  assert.deepEqual(await orphan.json(), { error: 'locked' });
  assert.equal(await diaryStore.getKeyWrap(await cidOf(spare)), null);

  // The only linked passkey stays, even asked by another passkey's session.
  const other = dev.newAuthenticator(0);
  await enroll(other);
  const { session: otherSession, body } = await unlock(other);
  const last = await removePasskey(b64u(first.id), otherSession);
  assert.equal(last.status, 409);
  assert.deepEqual(await last.json(), { error: 'last linked' });

  // Once `other` is linked, `first` can go, with its wrap.
  const otherCid = String(body.credential);
  const wrap = await wrapForPasskey(await kekFromPrf(new Uint8Array(32)), raw, otherCid);
  assert.equal(
    (
      await keysRoute.POST(
        call('/api/diary/keys', {
          body: { wrap },
          cookies: { diary_session: otherSession },
        })
      )
    ).status,
    201
  );
  const removed = await removePasskey(b64u(first.id), otherSession);
  assert.equal(removed.status, 200);
  assert.equal(await diaryCreds.getDiaryCredential(b64u(first.id)), null);
  assert.equal(await diaryStore.getKeyWrap(cid), null);
  assert.deepEqual(await diaryStore.getKeyWrap(otherCid), wrap);

  const unknown = await removePasskey(b64u(first.id), otherSession);
  assert.equal(unknown.status, 404);
  assert.equal((await removePasskey('../x', otherSession)).status, 400);
});

test('a diary passkey whose counter goes backwards is suspended', async () => {
  const device = dev.newAuthenticator(5);
  await enroll(device);
  await unlock(device, 6);
  const a = await unlockOptions();
  const replay = await unlockVerify(dev.assertion(device, a.challenge, 6), a.nonce);
  assert.equal(replay.status, 403);
  const b = await unlockOptions();
  const after = await unlockVerify(dev.assertion(device, b.challenge, 7), b.nonce);
  assert.equal(after.status, 401);
});

test('setup codes and enrollment are metered per IP', async () => {
  limiter.answer = (prefix) => ({ success: prefix !== 'diary-setup' });
  assert.equal(
    (await mintSetup({ cookies: { ks_session: await cmsSession() } })).status,
    429
  );
  limiter.answer = (prefix) => ({ success: prefix !== 'diary-enroll' });
  assert.equal((await enrollOptions({ setup: b64u(new Uint8Array(32)) })).status, 429);
});

// --- a removed or suspended passkey's sessions end ------------------------------------

test('removing a passkey ends every session it opened, at once', async () => {
  const a = dev.newAuthenticator(0);
  const { session: first, key } = await setUp(a);
  const entry = await storeEntry(key, 1_000, 'kept');
  const b = dev.newAuthenticator(0);
  assert.equal((await addPasskey(b, { session: first })).status, 201);
  const { session: bSession } = await unlock(b);
  assert.equal((await listEntries(bSession)).status, 200);

  const { session: aSession } = await unlock(a);
  assert.equal((await removePasskey(b64u(b.id), aSession)).status, 200);
  for (const res of [
    await listEntries(bSession),
    await enrollOptions({}, { cookies: { diary_session: bSession } }),
    await deleteEntry(entry, bSession),
  ]) {
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'locked' });
  }
  const kept = (await (await listEntries(aSession)).json()) as { entries: unknown[] };
  assert.equal(kept.entries.length, 1);
});

test('a passkey removed while its request to connect an agent is under way connects none', async () => {
  const a = dev.newAuthenticator(0);
  const { session: first, raw } = await setUp(a);
  const b = dev.newAuthenticator(0);
  assert.equal((await addPasskey(b, { session: first })).status, 201);
  const { session: bSession } = await unlock(b);
  const { session: aSession } = await unlock(a);

  const { body } = await agentBody(raw);
  const checked = call('/api/diary/agents', {
    body,
    cookies: { diary_session: bSession },
  });
  // The body arrives only after every check on the session has passed.
  const late = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        assert.equal((await removePasskey(b64u(b.id), aSession)).status, 200);
        c.enqueue(new TextEncoder().encode(JSON.stringify(body)));
        c.close();
      },
    },
    { highWaterMark: 0 }
  );
  const res = await agentsRoute.POST(
    new NextRequest(checked.url, {
      method: 'POST',
      headers: checked.headers,
      body: late,
      duplex: 'half',
    })
  );
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'no such passkey' });
  assert.deepEqual(await diaryStore.listAgents(), []);
  // The passkey still current connects one as before.
  assert.equal((await connect(body, aSession)).status, 201);
});

test('a passkey suspended for a counter regression ends its sessions and shows so', async () => {
  const device = dev.newAuthenticator(0);
  const { session } = await setUp(device);
  const { session: later } = await unlock(device, 3);
  const replay = await unlockOptions();
  assert.equal(
    (await unlockVerify(dev.assertion(device, replay.challenge, 2), replay.nonce)).status,
    403
  );
  for (const s of [session, later]) assert.equal((await listEntries(s)).status, 401);

  const spare = dev.newAuthenticator(0);
  await enroll(spare);
  const { session: spareSession } = await unlock(spare);
  const { passkeys } = (await (await listPasskeys(spareSession)).json()) as {
    passkeys: { id: string; suspended: boolean }[];
  };
  assert.deepEqual(Object.fromEntries(passkeys.map((p) => [p.id, p.suspended])), {
    [b64u(device.id)]: true,
    [b64u(spare.id)]: false,
  });
});

// --- the data-key proof: a session cookie alone manages nothing --------------------------

test('init stores the hash of the data-key proof, and is refused without one', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  const { session } = await unlock(device);
  const raw = newDataKeyBytes();
  const wrap = await wrapForPasskey(
    await kekFromPrf(new Uint8Array(32)),
    raw,
    await cidOf(device)
  );
  const recovery = await wrapForRecovery(
    (await generateRecoveryKeyPair()).publicJwk,
    raw
  );
  const bare = await initRoute.POST(
    call('/api/diary/init', {
      body: { wrap, recovery },
      cookies: { diary_session: session },
    })
  );
  assert.equal(bare.status, 400);
  assert.equal(await diaryStore.getRecovery(), null);

  const { proof } = await createDiary(session, await cidOf(device));
  assert.equal(await fake.get('diary:manage'), await manageProofHash(proof));
});

test('every route that manages the diary needs the data-key proof', async () => {
  const owner = dev.newAuthenticator(0);
  const { session, raw, key, proof } = await setUp(owner);
  const entry = await storeEntry(key, 1_000, 'kept');
  const agent = await agentBody(raw);
  assert.equal((await connect(agent.body, session)).status, 201);
  const spare = dev.newAuthenticator(0);
  await enroll(spare);
  const newcomer = dev.newAuthenticator(0);
  const cookies = { diary_session: session };

  const routes = (c: Call) =>
    [
      [
        'POST keys',
        () =>
          keysRoute.POST(
            call('/api/diary/keys', {
              body: { wrap: { ...agent.body.wrap } },
              cookies,
              ...c,
            })
          ),
      ],
      ['POST enroll options', () => enrollOptions({}, { cookies, ...c })],
      [
        'POST enroll verify',
        // A challenge of its own each time: verify spends it before anything else.
        async () => {
          const enrolling = await startEnroll({}, { cookies });
          return enrollVerify(
            { response: registration(newcomer, enrolling.options.challenge) },
            enrolling.nonce,
            { cookies: { ...cookies, diary_chal: enrolling.nonce }, ...c }
          );
        },
      ],
      ['DELETE passkey', () => removePasskey(b64u(spare.id), session, c)],
      ['POST agents', async () => connect((await agentBody(raw)).body, session, c)],
      ['DELETE entry', () => deleteEntry(entry, session, c)],
      ['DELETE agent', () => turnOff(agent.body.id, session, c)],
    ] as const;

  const wrong = await manageProof(newDataKeyBytes());
  for (const [name, run] of routes({ proof: null })) {
    const res = await run();
    assert.equal(res.status, 401, name);
    assert.deepEqual(await res.json(), { error: 'proof required' }, name);
  }
  // The first character carries six bits of the proof; the last carries padding.
  const flipped = `${proof[0] === 'A' ? 'B' : 'A'}${proof.slice(1)}`;
  for (const bad of [wrong, 'short', flipped]) {
    for (const [name, run] of routes({ proof: bad })) {
      const res = await run();
      assert.equal(res.status, 403, `${name} with ${bad}`);
      assert.deepEqual(await res.json(), { error: 'bad proof' }, name);
    }
  }

  // Nothing changed.
  assert.equal((await diaryCreds.listDiaryCredentials()).length, 2);
  assert.equal((await diaryStore.listAgents()).length, 1);
  assert.equal((await diaryStore.listTimeline({ limit: 10 })).entries.length, 1);
  assert.equal(await diaryStore.getKeyWrap(await cidOf(spare)), null);

  // The proof itself opens each of them.
  assert.equal((await removePasskey(b64u(spare.id), session)).status, 200);
  assert.equal((await deleteEntry(entry, session)).status, 200);
  assert.equal((await turnOff(agent.body.id, session)).status, 200);
});

test('a stolen session cookie cannot add a passkey, so it cannot get to removing the owner’s', async () => {
  const owner = dev.newAuthenticator(0);
  const { session: stolen } = await setUp(owner);
  const thief = dev.newAuthenticator(0);
  const cookies = { diary_session: stolen };
  const first = await enrollOptions({}, { cookies, proof: null });
  assert.equal(first.status, 401);
  assert.deepEqual(await first.json(), { error: 'proof required' });
  const guessed = await enrollOptions(
    {},
    { cookies, proof: await manageProof(newDataKeyBytes()) }
  );
  assert.equal(guessed.status, 403);
  assert.equal((await diaryCreds.listDiaryCredentials()).length, 1);
  assert.equal(await diaryCreds.getDiaryCredential(b64u(thief.id)), null);
});

test('the first passkey, by setup code, needs no proof: there is no diary yet', async () => {
  const code = await setupCode();
  const device = dev.newAuthenticator(0);
  assert.equal((await addPasskey(device, { setup: code })).status, 201);
});

// --- the last-linked rule ---------------------------------------------------------------

test('the last-linked rule counts only wraps of passkeys that can still open the diary', async () => {
  const owner = dev.newAuthenticator(0);
  const { raw } = await setUp(owner);
  // A wrap under a hash no diary passkey has does not count.
  await fake.hset('diary:keys', {
    ['S'.repeat(43)]: { v: 1, iv: 'A'.repeat(16), ct: 'B'.repeat(64), at: 1 },
  });
  const spare = dev.newAuthenticator(0);
  await enroll(spare);
  const { session: spareSession } = await unlock(spare);
  const stray = await removePasskey(b64u(owner.id), spareSession);
  assert.equal(stray.status, 409);
  assert.deepEqual(await stray.json(), { error: 'last linked' });

  // Nor does the wrap of a passkey that is suspended.
  const spareWrap = await wrapForPasskey(
    await kekFromPrf(new Uint8Array(32)),
    raw,
    await cidOf(spare)
  );
  const linked = await keysRoute.POST(
    call('/api/diary/keys', {
      body: { wrap: spareWrap },
      cookies: { diary_session: spareSession },
    })
  );
  assert.equal(linked.status, 201);
  await unlock(spare, 3);
  const replay = await unlockOptions();
  assert.equal(
    (await unlockVerify(dev.assertion(spare, replay.challenge, 1), replay.nonce)).status,
    403
  );
  const other = dev.newAuthenticator(0);
  await enroll(other);
  const { session: otherSession } = await unlock(other);
  const suspended = await removePasskey(b64u(owner.id), otherSession);
  assert.equal(suspended.status, 409);
  assert.deepEqual(await suspended.json(), { error: 'last linked' });
  assert.ok(await diaryCreds.getDiaryCredential(b64u(owner.id)));
});

test('a malformed passkey record is left out of the list, not an outage', async () => {
  const { session } = await setUp(dev.newAuthenticator(0));
  fake.hsetRaw('diary:creds', b64u(new Uint8Array(16)), 'not json');
  const res = await listPasskeys(session);
  assert.equal(res.status, 200);
  const { passkeys } = (await res.json()) as { passkeys: unknown[] };
  assert.equal(passkeys.length, 1);
});

// --- metering and the first-passkey flag -------------------------------------------------

test('verifying a registration or an unlock is metered before the challenge is spent', async () => {
  const code = await setupCode();
  const device = dev.newAuthenticator(0);
  const enrolling = await startEnroll({ setup: code });
  const body = {
    setup: code,
    response: registration(device, enrolling.options.challenge),
  };
  limiter.answer = (prefix) => ({ success: prefix !== 'diary-enroll-verify' });
  assert.equal((await enrollVerify(body, enrolling.nonce)).status, 429);
  resetLimiter();
  assert.equal((await enrollVerify(body, enrolling.nonce)).status, 201);

  const { nonce, challenge } = await unlockOptions();
  const assertion = dev.assertion(device, challenge, 0);
  limiter.answer = (prefix) => ({ success: prefix !== 'diary-unlock-verify' });
  assert.equal((await unlockVerify(assertion, nonce)).status, 429);
  resetLimiter();
  assert.equal((await unlockVerify(assertion, nonce)).status, 200);
});

test('only a setup code asks the store for the first passkey', async () => {
  const firsts: string[] = [];
  const real = FakeDiaryRedis.prototype.eval;
  mock.method(fake, 'eval', (script: string, keys: string[], args: string[]) => {
    if (script === diaryCreds.SAVE_CREDENTIAL_LUA) firsts.push(args[3]);
    return real.call(fake, script, keys, args);
  });
  const device = dev.newAuthenticator(0);
  assert.equal((await addPasskey(device, { setup: await setupCode() })).status, 201);
  const { session } = await unlock(device);
  await createDiary(session, await cidOf(device));
  const second = dev.newAuthenticator(0);
  assert.equal((await addPasskey(second, { session })).status, 201);
  assert.deepEqual(firsts, ['1', '0']);
});

// --- file links: sealed files read straight from storage ------------------------------

// Dynamic, as the routes at the top: the stubs must be in place before it loads.
const linksRoute = await import('@/app/api/diary/files/route');

/** R2's keys, as production has them: without them no link can be signed. */
const R2_KEYS = {
  R2_ACCOUNT_ID: 'f'.repeat(32),
  R2_ACCESS_KEY_ID: 'k'.repeat(32),
  R2_SECRET_ACCESS_KEY: 's'.repeat(64),
};

async function withR2Keys<T>(fn: () => Promise<T>): Promise<T> {
  Object.assign(process.env, R2_KEYS);
  try {
    return await fn();
  } finally {
    for (const name of Object.keys(R2_KEYS)) delete process.env[name];
  }
}

/** GET /api/diary/files for `ids`, or with the raw query string given. */
function getLinks(ids: string[] | string, c: Call = {}) {
  const query = typeof ids === 'string' ? ids : `ids=${ids.join(',')}`;
  return linksRoute.GET(call(`/api/diary/files?${query}`, c));
}

test('file links: 404 off the diary host; 401 to a stranger, a CMS session and an agent link', async () => {
  const device = dev.newAuthenticator(0);
  const { raw } = await setUp(device);
  const agent = await agentBody(raw);
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  await withR2Keys(async () => {
    assert.equal(
      (await getLinks([SOME_ID], { host: SITE_HOST, origin: SITE_URL })).status,
      404
    );
    process.env.VERCEL_ENV = 'production';
    assert.equal((await getLinks([SOME_ID])).status, 404);
    delete process.env.VERCEL_ENV;

    fake.calls.length = 0;
    const stranger = await getLinks([SOME_ID]);
    assert.equal(stranger.status, 401);
    assert.equal(stranger.headers.get('cache-control'), 'no-store');
    assert.deepEqual(fake.calls, []);

    const cms = await signSession({ m: 'passkey', cid: 'x', ep: 0 }, SECRET);
    const variants: Record<string, string>[] = [
      { ks_session: cms },
      { diary_session: cms },
    ];
    for (const cookies of variants) {
      assert.equal((await getLinks([SOME_ID], { cookies })).status, 401);
    }
    const bearer = { headers: { authorization: `Bearer ${agent.token}` }, origin: null };
    assert.equal((await getLinks([SOME_ID], bearer)).status, 401);
  });
});

test('file links: a live photo, audio file and video part each get a 5-minute read link; nothing else does', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const { photo } = await storePhotoEntry(key, 1_000, 'a photo');
  const { audio } = await storeAudioEntry(key, 2_000);
  const { parts } = await recordVideo(session, key, 2);
  const pendingPhoto = await storePhoto(key);
  const pendingPart = await sealedPart(key);
  assert.equal((await putFile(pendingPart.id, pendingPart.body, session)).status, 201);
  const gone = await storePhotoEntry(key, 3_000, 'soon deleted');
  assert.equal((await deleteEntry(gone.id, session)).status, 200);

  await withR2Keys(async () => {
    const res = await getLinks(
      [photo, audio, ...parts, pendingPhoto.id, pendingPart.id, gone.photo, SOME_ID],
      { cookies: { diary_session: session }, origin: null }
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = (await res.json()) as { links: Record<string, string>; ttl: number };
    assert.equal(body.ttl, 300);
    assert.deepEqual(Object.keys(body.links).sort(), [photo, audio, ...parts].sort());
    for (const [id, link] of Object.entries(body.links)) {
      const url = new URL(link);
      assert.equal(
        url.origin,
        `https://${R2_KEYS.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
      );
      assert.equal(url.pathname, `/${PHOTO_BUCKET}/diary/photos/${id}`);
      assert.equal(url.searchParams.get('X-Amz-Expires'), '300');
      assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'host');
      assert.match(
        url.searchParams.get('X-Amz-Credential') ?? '',
        new RegExp(`^${R2_KEYS.R2_ACCESS_KEY_ID}/\\d{8}/auto/s3/aws4_request$`)
      );
      assert.match(url.searchParams.get('X-Amz-Signature') ?? '', /^[0-9a-f]{64}$/);
    }

    // A cross-site page cannot ask with the cookie.
    const foreign = await getLinks([photo], {
      cookies: { diary_session: session },
      origin: 'https://evil.example',
    });
    assert.equal(foreign.status, 403);
  });
});

test('file links: at most 100 well-formed ids', async () => {
  const device = dev.newAuthenticator(0);
  const { session } = await setUp(device);
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  const c = { cookies: { diary_session: session } };
  const many = Array.from({ length: 101 }, () => newEntryId());
  await withR2Keys(async () => {
    assert.equal((await getLinks(many.slice(0, 100), c)).status, 200);
    for (const bad of [many, [SOME_ID, 'not-an-id'], 'ids=', '']) {
      const res = await getLinks(bad, c);
      assert.equal(res.status, 400, String(bad).slice(0, 40));
    }
  });
});

test('file links: 503 without storage, none signed without R2 keys, 503 when Redis fails', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const { photo } = await storePhotoEntry(key, 1_000, 'a photo');
  const c = { cookies: { diary_session: session } };

  const noKeys = await getLinks([photo], c);
  assert.equal(noKeys.status, 200);
  assert.deepEqual(await noKeys.json(), { links: {}, ttl: 300 });

  await withR2Keys(async () => {
    delete process.env.R2_BACKUP_BUCKET_NAME;
    const noBucket = await getLinks([photo], c);
    assert.equal(noBucket.status, 503);
    assert.deepEqual(await noBucket.json(), { error: 'files unavailable' });

    process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
    mock.method(fake, 'pipeline', () => {
      throw new Error('down');
    });
    const down = await getLinks([photo], c);
    assert.equal(down.status, 503);
    assert.deepEqual(await down.json(), { error: 'diary unavailable' });
  });
});

// --- upload slots: the owner's sealed files straight to storage ------------------------

/** The headers the page must send with a slot's PUT, as POST answers them. */
const SLOT_HEADERS = { 'Content-Type': 'application/octet-stream', 'If-None-Match': '*' };

function postSlot(id: string, body: unknown, session: string, c: Call = {}) {
  return filesRoute.POST(
    call(`/api/diary/files/${id}`, { body, cookies: { diary_session: session }, ...c }),
    idParams(id)
  );
}

function dropFile(id: string, session: string, c: Call = {}) {
  return filesRoute.DELETE(
    call(`/api/diary/files/${id}`, {
      method: 'DELETE',
      cookies: { diary_session: session },
      ...c,
    }),
    idParams(id)
  );
}

/** A sealed part with a slot, its bytes then written to storage as the link allows. */
async function slotPart(session: string, key: CryptoKey) {
  const part = await sealedPart(key);
  const res = await postSlot(part.id, { t: 'video/mp4', b: part.body.length }, session);
  assert.equal(res.status, 201);
  r2.objects.set(`${PHOTO_BUCKET}/diary/photos/${part.id}`, part.body);
  return part;
}

test('upload slots: only the open diary page can ask for one or drop a file', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  const part = await sealedPart(key);
  const slot = { t: 'video/mp4', b: part.body.length };
  const before = photoState();
  const cms = await signSession({ m: 'passkey', cid: 'x', ep: 0 }, SECRET);
  const refused: [string, Call, number, string][] = [
    ['the site host', { host: SITE_HOST, origin: SITE_URL }, 404, 'not found'],
    ['no session', { cookies: {} }, 401, 'locked'],
    ['a CMS session', { cookies: { ks_session: cms } }, 401, 'locked'],
    ['another origin', { origin: 'https://evil.example' }, 403, 'bad origin'],
    ['no origin', { origin: null }, 403, 'bad origin'],
    ['no proof', { proof: null }, 401, 'proof required'],
    ['a wrong proof', { proof: await manageProof(newDataKeyBytes()) }, 403, 'bad proof'],
  ];
  await withR2Keys(async () => {
    for (const [name, c, status, error] of refused) {
      const asked = await postSlot(part.id, slot, session, c);
      const dropped = await dropFile(part.id, session, c);
      for (const [verb, res] of [
        ['POST', asked],
        ['DELETE', dropped],
      ] as const) {
        assert.equal(res.status, status, `${verb} ${name}`);
        assert.deepEqual(await res.json(), { error }, `${verb} ${name}`);
        assert.equal(res.headers.get('cache-control'), 'no-store', `${verb} ${name}`);
      }
    }
    // A slot is asked for in JSON only, and a short one.
    const form = await postSlot(part.id, slot, session, { contentType: 'text/plain' });
    assert.equal(form.status, 415);
    const bytes = await postSlot(part.id, slot, session, {
      contentType: 'application/octet-stream',
    });
    assert.equal(bytes.status, 415);
    const long = await postSlot(part.id, slot, session, {
      raw: JSON.stringify({ ...slot, pad: 'x'.repeat(200) }),
    });
    assert.equal(long.status, 413);
  });
  assert.deepEqual(photoState(), before);
  assert.equal(r2.puts.length, 0);
});

test('upload slots: the id, type and size are checked before anything is counted', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  const { id } = await sealedPart(key);
  const before = photoState();
  await withR2Keys(async () => {
    for (const bad of ['not-an-id', 'A'.repeat(17), 'AAAAAAAA/AAAAAAA']) {
      const asked = await postSlot(bad, { t: 'video/mp4', b: 100 }, session);
      assert.equal(asked.status, 400, bad);
      assert.equal((await dropFile(bad, session)).status, 400, bad);
    }
    for (const [name, body] of [
      ['28 bytes', { t: 'video/mp4', b: 28 }],
      ['4 MiB + 1', { t: 'video/mp4', b: 4 * MiB + 1 }],
      ['a fraction', { t: 'video/mp4', b: 100.5 }],
      ['a string size', { t: 'video/mp4', b: '100' }],
      ['no size', { t: 'video/mp4' }],
      ['no type', { b: 100 }],
      ['an audio type', { t: 'audio/ogg', b: 100 }],
      ['a PNG', { t: 'image/png', b: 100 }],
      ['a negative width', { t: 'image/jpeg', b: 100, w: -1 }],
      ['an extra field', { t: 'video/mp4', b: 100, k: 'v' }],
    ] as const) {
      assert.equal((await postSlot(id, body, session)).status, 400, name);
    }
  });
  assert.deepEqual(photoState(), before);
});

test('upload slots: a slot is a 2-minute PUT link signed for its exact size, type and a first write only', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  await withR2Keys(async () => {
    const part = await sealedPart(key);
    const res = await postSlot(
      part.id,
      { t: 'video/mp4', w: 9, h: 9, b: part.body.length },
      session
    );
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = (await res.json()) as { url: string; headers: Record<string, string> };
    assert.deepEqual(body.headers, SLOT_HEADERS);
    const url = new URL(body.url);
    const endpoint = `https://${R2_KEYS.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
    assert.equal(url.origin, endpoint);
    assert.equal(url.pathname, `/${PHOTO_BUCKET}/diary/photos/${part.id}`);
    assert.equal(url.searchParams.get('X-Amz-Expires'), '120');
    assert.equal(
      url.searchParams.get('X-Amz-SignedHeaders'),
      'content-length;content-type;host;if-none-match'
    );
    // The signature is that of a PUT of exactly this many bytes.
    const stamp = url.searchParams.get('X-Amz-Date') ?? '';
    const now = new Date(
      stamp.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z')
    );
    const signed = (method: 'GET' | 'PUT', b: number) =>
      presign({
        method,
        endpoint,
        path: url.pathname,
        region: 'auto',
        accessKeyId: R2_KEYS.R2_ACCESS_KEY_ID,
        secretAccessKey: R2_KEYS.R2_SECRET_ACCESS_KEY,
        seconds: 120,
        now,
        headers: {
          'content-length': String(b),
          'content-type': 'application/octet-stream',
          'if-none-match': '*',
        },
      });
    assert.equal(body.url, signed('PUT', part.body.length));
    assert.notEqual(body.url, signed('PUT', part.body.length + 1));
    assert.notEqual(body.url, signed('GET', part.body.length));

    // Nothing went through the function; the file is pending, a video part,
    // and already counted against the cap and the owner's budget.
    assert.equal(r2.puts.length, 0);
    const record = JSON.parse(fake.hashes.get('diary:photos')?.get(part.id) ?? 'null');
    assert.deepEqual(record, {
      v: 1,
      e: null,
      b: part.body.length,
      t: 'video/mp4',
      w: 0,
      h: 0,
      at: record.at,
      k: 'v',
    });
    assert.ok(await diaryStore.pendingPhoto(part.id));

    // The first frame is an ordinary photo: no kind marker, its size kept.
    const posterId = newEntryId();
    const poster = { t: 'image/jpeg', w: 640, h: 360, b: 300 };
    assert.equal((await postSlot(posterId, poster, session)).status, 201);
    const posterRecord = JSON.parse(fake.hashes.get('diary:photos')?.get(posterId) ?? '');
    assert.equal(posterRecord.k, undefined);
    assert.deepEqual(
      [posterRecord.t, posterRecord.w, posterRecord.h],
      ['image/jpeg', 640, 360]
    );

    const state = photoState();
    assert.equal(state.bytes, part.body.length + 300);
    assert.deepEqual(
      Object.keys(state.budget).sort(),
      [`${part.id}:${part.body.length}`, `${posterId}:300`].sort()
    );

    // A taken id gets no link and counts nothing twice.
    const again = await postSlot(part.id, { t: 'video/mp4', b: 500 }, session);
    assert.equal(again.status, 409);
    assert.deepEqual(await again.json(), { error: 'exists' });
    assert.deepEqual(photoState(), state);
  });
});

test('upload slots: a full diary, a spent daily budget or no R2 keys refuse a slot and count nothing', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  const { id, body } = await sealedPart(key);
  const slot = { t: 'video/mp4', b: body.length };

  await withR2Keys(async () => {
    fake.strings.set('diary:photo-bytes', String(diaryStore.DIARY_PHOTO_BYTES_MAX));
    const full = await postSlot(id, slot, session);
    assert.equal(full.status, 409);
    assert.deepEqual(await full.json(), { error: 'no room' });
    fake.strings.set('diary:photo-bytes', '0');

    fake.zsets.set(
      'diary:photo-budget:owner',
      new Map([[`${SOME_ID}:${1024 ** 3}`, Date.now() - 1_000]])
    );
    const spent = await postSlot(id, slot, session);
    assert.equal(spent.status, 429);
    assert.deepEqual(await spent.json(), { error: 'daily storage budget used up' });
    fake.zsets.delete('diary:photo-budget:owner');
  });

  const before = photoState();
  const unsigned = await postSlot(id, slot, session);
  assert.equal(unsigned.status, 503);
  assert.deepEqual(await unsigned.json(), { error: 'could not store the file' });
  assert.deepEqual(photoState(), before);
  assert.equal(fake.hashes.get('diary:photos')?.has(id) ?? false, false);

  await withR2Keys(async () => {
    delete process.env.R2_BACKUP_BUCKET_NAME;
    const unset = await postSlot(id, slot, session);
    assert.equal(unset.status, 503);
    assert.deepEqual(await unset.json(), { error: 'video unavailable' });
    const unsetDrop = await dropFile(id, session);
    assert.equal(unsetDrop.status, 503);
    assert.deepEqual(await unsetDrop.json(), { error: 'video unavailable' });
  });
  assert.deepEqual(photoState(), before);
});

/** Sets the clock Date sees to `ms`. */
function clockAt(ms: number) {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: ms });
}

test('upload slots: a file dropped while its link still works stays counted, and the purge deletes a late write', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  await withR2Keys(async () => {
    const before = photoState();
    const start = Date.now();
    clockAt(start);
    const written = await slotPart(session, key);
    const reserved = await sealedPart(key);
    const slot = { t: 'video/mp4', b: reserved.body.length };
    assert.equal((await postSlot(reserved.id, slot, session)).status, 201);
    const kept = photoState();

    // The page drops a slot whose write failed, but its link still works:
    // the answer is the same, yet the record stays pending and counted.
    for (const at of [start, start + diaryPhotos.FILE_SLOT_KEEP_MS - 1_000]) {
      clockAt(at);
      for (const id of [written.id, reserved.id]) {
        const res = await dropFile(id, session);
        assert.equal(res.status, 204, id);
        assert.equal(await res.text(), '');
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.ok(await diaryStore.pendingPhoto(id), id);
      }
      assert.deepEqual(photoState(), kept);
    }

    // A write that lands late is still the purge's to delete, record and bytes.
    const late = `${PHOTO_BUCKET}/diary/photos/${reserved.id}`;
    r2.objects.set(late, reserved.body);
    const storage = diaryPhotos.photoStorage();
    assert.ok(storage);
    const purgeAt = start + diaryStore.PHOTO_PENDING_MS + 6 * 60_000;
    const purged = await diaryPhotos.purgeStalePhotos(storage, purgeAt, 10, {
      trash: false,
    });
    assert.deepEqual(purged, { purged: 2, failed: 0 });
    const after = photoState();
    assert.deepEqual(
      [after.records, after.pending, after.bytes, after.objects],
      [before.records, before.pending, before.bytes, before.objects]
    );
    assert.equal(r2.objects.has(late), false);
  });
});

test('upload slots: dropping a file after its link died undoes a pending upload and leaves a claimed or an agent’s one alone', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const { parts } = await recordVideo(session, key, 2);
  const agentPhoto = await storePhoto(key);
  await withR2Keys(async () => {
    const before = photoState();
    const start = Date.now();
    clockAt(start);

    const written = await slotPart(session, key);
    const reserved = await sealedPart(key);
    const slot = { t: 'video/mp4', b: 500 };
    assert.equal((await postSlot(reserved.id, slot, session)).status, 201);
    clockAt(start + diaryPhotos.FILE_SLOT_KEEP_MS + 1_000);
    for (const id of [written.id, reserved.id]) {
      const res = await dropFile(id, session);
      assert.equal(res.status, 204, id);
      assert.equal(await res.text(), '');
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
    assert.deepEqual(photoState(), before);

    for (const id of [parts[0], agentPhoto.id, SOME_ID]) {
      assert.equal((await dropFile(id, session)).status, 204, id);
    }
    assert.deepEqual(photoState(), before);
    assert.ok(await diaryStore.livePhoto(parts[0]));
    assert.ok(await diaryStore.pendingPhoto(agentPhoto.id));
    assert.equal((await getVideo(parts[0], session)).status, 200);
  });
});

test('entries: a file whose bytes never reached storage, or arrived another size, is not claimed', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;
  const timeline = async () =>
    (await diaryStore.listTimeline({ limit: 10 })).entries.map((e) => e.id);
  await withR2Keys(async () => {
    // Parts written through their slots are claimed in order.
    const first = await slotPart(session, key);
    const second = await slotPart(session, key);
    const posted = await entryBody(key, [first.id, second.id]);
    assert.equal((await postEntry(posted, session)).status, 201);
    assert.equal((await diaryStore.livePhoto(second.id))?.e, posted.id);

    // A slot whose PUT never landed.
    const written = await slotPart(session, key);
    const never = await sealedPart(key);
    const slot = { t: 'video/mp4', b: never.body.length };
    assert.equal((await postSlot(never.id, slot, session)).status, 201);
    const missing = await postEntry(
      await entryBody(key, [written.id, never.id]),
      session
    );
    assert.equal(missing.status, 409);
    assert.deepEqual(await missing.json(), { error: 'files expired' });

    // An object one byte longer than its slot said.
    const longer = await sealedPart(key);
    const longSlot = { t: 'video/mp4', b: longer.body.length };
    assert.equal((await postSlot(longer.id, longSlot, session)).status, 201);
    const grown = new Uint8Array(longer.body.length + 1);
    grown.set(longer.body);
    r2.objects.set(`${PHOTO_BUCKET}/diary/photos/${longer.id}`, grown);
    const tooLong = await postEntry(
      await entryBody(key, [written.id, longer.id]),
      session
    );
    assert.equal(tooLong.status, 409);
    assert.deepEqual(await tooLong.json(), { error: 'files expired' });

    // Storage cannot be asked: nothing is claimed.
    mock.method(console, 'error', () => {});
    r2.headsFail = true;
    const down = await postEntry(await entryBody(key, [written.id]), session);
    assert.equal(down.status, 503);
    assert.deepEqual(await down.json(), { error: 'diary unavailable' });
    r2.headsFail = false;

    delete process.env.R2_BACKUP_BUCKET_NAME;
    const unset = await postEntry(await entryBody(key, [written.id]), session);
    assert.equal(unset.status, 503);
    assert.deepEqual(await unset.json(), { error: 'video unavailable' });
    process.env.R2_BACKUP_BUCKET_NAME = PHOTO_BUCKET;

    assert.deepEqual(await timeline(), [posted.id]);
    for (const id of [written.id, never.id, longer.id]) {
      assert.ok(await diaryStore.pendingPhoto(id), id);
    }
    // The file that was there all along is claimed once asked again.
    const again = await entryBody(key, [written.id]);
    assert.equal((await postEntry(again, session)).status, 201);
    assert.equal((await diaryStore.livePhoto(written.id))?.e, again.id);
  });
});
