import { PutObjectCommand } from '@aws-sdk/client-s3';
import type { Ratelimit } from '@upstash/ratelimit';
import { after, NextRequest, NextResponse } from 'next/server';
import { Resend } from 'resend';
import { getIP, getTrustedIP } from '@/lib/request';
import { r2 } from '@/lib/r2';
import { redis } from '@/lib/redis';
import { limitStrict, makeRatelimit } from '@/lib/ratelimit';
import { timingSafeEqual } from '@/lib/timing';
import { r2Env, isProduction, whisperEnv } from '@/lib/env';
import { parseInput, whisperBodySchema } from '@/lib/validation';
import {
  LEGACY_ORIGIN_RE,
  LEGACY_URL,
  SITE_ORIGIN_RE,
  WHISPER_EMAIL,
} from '@/lib/constants';
import {
  findQuestion,
  isCorrectAnswer,
  questionAt,
  randomQuestion,
  QUIZ_COUNT,
  type QuizQuestion,
} from '@/lib/whisper-quiz';
const { RESEND_API_KEY, WHISPER_TOKEN_SECRET, WHISPER_TO_EMAIL } = whisperEnv();

const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

// 3 requests per IP per 24h sliding window
const ratelimit = makeRatelimit('whisper', 3, '24 h');

// Wrong quiz answers are cheap and retryable (a typo must not cost a submission
// slot), so they need their own throttle or the gate becomes a brute-force
// oracle over a tiny answer space. Only spent on a WRONG guess — correct
// answers never consume it, so a fumbling human can still submit.
const quizRatelimit = makeRatelimit('whisper-quiz', 10, '10 m');

// Backstop for the per-IP quiz limiter, which IP rotation via a proxy pool
// defeats outright. One global bucket can't be evaded by rotating anything.
// 100 wrong guesses per 10 min is ~2 orders of magnitude above real traffic on
// this site (a wrong guess means a human typo'd), so it only trips under an
// actual distributed brute force. Tradeoff: while it's tripped, a genuine typo
// also gets a 429 — but a CORRECT answer never touches this limiter, so the
// gate degrades for fumblers instead of closing for everyone.
const globalQuizRatelimit = makeRatelimit('whisper-quiz-global', 100, '10 m');

// GET is unauthenticated and mints tokens, so it needs its own cap. 20 per
// 10 min per IP: a human reloading the page a few times is nowhere near it,
// while bulk token minting and question probing now cost real IPs.
const getRatelimit = makeRatelimit('whisper-get', 20, '10 m');

// --- The archived site's forms ---
// The archive at LEGACY_URL is a byte-for-byte mirror of the previous Framer
// site. Its two forms are a single Message textarea with nowhere to render a
// quiz question, so tokens minted for that origin carry a sentinel question id
// and POST skips the quiz for them.
//
// Be honest about what this path is worth. `Origin` is unforgeable inside a
// browser and freely forged everywhere else, and LEGACY_URL is public. So this
// is CSRF protection, not authentication: any scripted client can mint an
// `!legacy` token and skip the quiz. The HMAC only stops a token minted for
// the main site from being replayed here, and vice versa — it does not make the
// origin claim trustworthy. The quiz is this endpoint's real bot gate and this
// path does not have one. That is the accepted tradeoff for keeping the
// archive's forms pixel-identical.
//
// What actually bounds abuse here, then: the trustedIp-keyed quotas below
// (2/24h on this path, charged on top of the normal 3/24h), the site-wide
// daily cap, the VPN/datacenter block, the single-use token burn, the
// 3-second minimum token age, the honeypot, and the message dedup. Ceiling is
// two whispers per real egress IP per day. If that stops being enough, the fix
// is a quiz field in the two forms and a visibly different archive — see
// docs/ops.md.
// lib/env.ts restricts real quiz ids to [A-Za-z0-9_-], which this can't match.
const LEGACY_QUIZ_ID = '!legacy';
const legacyRatelimit = makeRatelimit('whisper-legacy', 2, '24 h');

// Site-wide ceiling on stored messages, whoever sends them. The per-IP quotas
// are what a pool of residential IPs defeats, and every stored message is an
// email on the Resend free plan (100 a day) that the passkey security alerts
// share: a flood must close this form for the day before it can silence those.
// Counted on accept and checked before anything is spent, so a burst of
// concurrent requests can overshoot by its own size; the quota has the room.
const DAILY_CAP = 50;

function dailyKey(): string {
  return `whisper:accepted:${new Date().toISOString().slice(0, 10)}`;
}

const slowDown = () => NextResponse.json({ error: 'slow down' }, { status: 429 });
const unavailable = () => NextResponse.json({ error: 'unavailable' }, { status: 503 });

/**
 * One limiter check: denied → 429. In production a missing store, an error or
 * an Upstash timeout (limitStrict turns that into a throw) → 503, because an
 * unmetered gate is no gate. Outside production those pass. `failOpen` is for
 * GET only: nothing it hands out can be cashed in without a metered POST.
 */
async function limited(
  limiter: Ratelimit | null,
  id: string,
  label: string,
  failOpen = false
): Promise<NextResponse | null> {
  if (!limiter) return !failOpen && isProduction() ? unavailable() : null;
  try {
    return (await limitStrict(limiter, id)) ? null : slowDown();
  } catch (err) {
    console.error(`[whisper] ${label} rate limit failed:`, err);
    return !failOpen && isProduction() ? unavailable() : null;
  }
}

/** The daily cap as a limiter check: full → 429, unreadable in production → 503. */
async function overDailyCap(): Promise<NextResponse | null> {
  if (!redis) return isProduction() ? unavailable() : null;
  try {
    return Number((await redis.get(dailyKey())) ?? 0) >= DAILY_CAP ? slowDown() : null;
  } catch (err) {
    console.error('[whisper] daily cap check failed:', err);
    return isProduction() ? unavailable() : null;
  }
}

/** Counts a stored message against the cap. The message is already stored, so a failure only logs. */
async function countAccepted(): Promise<void> {
  if (!redis) return;
  const key = dailyKey();
  try {
    if ((await redis.incr(key)) === 1) await redis.expire(key, 2 * 86_400);
  } catch (err) {
    console.error('[whisper] daily count failed:', err);
  }
}

type OriginKind = 'site' | 'legacy' | null;

function classifyOrigin(req: NextRequest): OriginKind {
  const origin = req.headers.get('origin') ?? '';
  if (SITE_ORIGIN_RE.test(origin)) return 'site';
  if (LEGACY_ORIGIN_RE.test(origin)) return 'legacy';
  if (!isProduction() && /^https?:\/\/localhost(:\d+)?$/.test(origin)) return 'site';
  return null;
}

/** The archive is a separate origin, so it needs CORS. Nothing else does. */
function withCors(req: NextRequest, res: NextResponse): NextResponse {
  if (classifyOrigin(req) === 'legacy') {
    res.headers.set('access-control-allow-origin', LEGACY_URL);
    res.headers.set('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.headers.set('access-control-allow-headers', 'content-type');
    res.headers.set('access-control-max-age', '600');
  }
  res.headers.append('vary', 'Origin');
  return res;
}

export async function OPTIONS(req: NextRequest) {
  return withCors(req, new NextResponse(null, { status: 204 }));
}

// --- Submission proof token (HMAC-SHA256, 30-minute TTL) ---
// GET /api/whisper issues a token; POST validates it.
// Proves the submitter loaded the page — stops bulk scripted submissions.
// Payload is `<ts>.<quizId>`, signed as one string: the question id is bound
// into the signature so a client can't shop for an easy question and then
// answer a different one, and can't tamper with the id at all.
const TOKEN_SECRET = WHISPER_TOKEN_SECRET ?? '';
const TOKEN_TTL_MS = 30 * 60 * 1000;

// A whisper is 1000 chars max, so 4 KB of JSON is already generous.
const MAX_BODY_BYTES = 4096;

/**
 * The body as text, or null as soon as it passes `max` bytes. Content-Length
 * is the client's claim and may be absent, so the cap is applied to the bytes
 * as they arrive, and reading stops there instead of buffering the rest.
 */
async function readCapped(req: NextRequest, max: number): Promise<string | null> {
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// No fallback to R2_BUCKET_NAME: that bucket is served publicly at
// the public assets host, so a missing var would publish anonymous private messages.
const WHISPER_BUCKET = r2Env().whisperBucketName;

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

const TOKEN_MIN_AGE_MS = 3_000; // quiz already gates humans; 3s only catches scripted instant-submit

/**
 * Stateless half of token validation: signature, TTL, minimum age.
 * Deliberately does NOT burn the token — a wrong quiz answer has to be free to
 * retry, and the answer can't be checked until the question id is recovered
 * from here.
 *
 * Reports WHY it failed, because the caller must not collapse these into one
 * response: 'too_soon' on the quiz check is an honest fast human, and rendering
 * that as "wrong answer" tells a correct answerer they were wrong.
 */
type TokenCheck =
  | { ok: true; quizId: string }
  | { ok: false; reason: 'invalid' }
  | { ok: false; reason: 'expired' }
  | { ok: false; reason: 'too_soon'; waitMs: number };

const TOKEN_INVALID = { ok: false, reason: 'invalid' } as const;

async function verifyTokenSignature(token: string): Promise<TokenCheck> {
  try {
    const [tsStr, quizId, sig] = token.split('.');
    if (!tsStr || !quizId || !sig) return TOKEN_INVALID;
    if (!TOKEN_SECRET) {
      // Fail-closed in prod — missing secret means misconfiguration
      if (isProduction()) return TOKEN_INVALID;
      return { ok: true, quizId }; // dev: skip signature + age checks
    }
    const expected = await hmac(TOKEN_SECRET, `${tsStr}.${quizId}`);
    // Shared primitive — folds the length difference into the XOR instead of
    // early-returning on it, and keeps every secret compare in this repo on one
    // implementation.
    if (!timingSafeEqual(sig, expected)) return TOKEN_INVALID;
    // Age checks come AFTER the signature: only then is `ts` a value we minted,
    // so a forged token can never talk its way into a distinguishable reason.
    const ts = parseInt(tsStr, 36);
    if (!Number.isFinite(ts)) return TOKEN_INVALID;
    const age = Date.now() - ts;
    if (age > TOKEN_TTL_MS) return { ok: false, reason: 'expired' };
    if (age < TOKEN_MIN_AGE_MS) {
      return { ok: false, reason: 'too_soon', waitMs: TOKEN_MIN_AGE_MS - age };
    }
    return { ok: true, quizId };
  } catch {
    return TOKEN_INVALID;
  }
}

/**
 * Stateful half: single-use burn, called only once every limit and the VPN
 * check have passed, so a typo, a 429 or a 503 never costs the user their token.
 */
function burnKey(token: string): string | null {
  const sig = token.split('.')[2];
  return sig ? `whisper:token:${sig}` : null;
}

async function burnToken(token: string): Promise<boolean> {
  if (!TOKEN_SECRET) return !isProduction(); // dev: nothing to burn
  const key = burnKey(token);
  if (!key) return false;
  // Burn token in Redis so it can't be replayed.
  // Fail-closed in prod — without Redis a valid token is replayable ~600×
  // within its 30-min TTL, exhausting Resend quota and filling R2.
  if (redis) {
    try {
      const burned = await redis.set(key, 1, {
        nx: true,
        ex: TOKEN_TTL_MS / 1000 + 60,
      });
      if (burned === null) return false; // already used
    } catch (err) {
      // Outage mid-burn: single use can't be proven, so refuse in prod rather
      // than let the token be replayed. Uncaught, this would have been a 500.
      console.error('[whisper] token burn failed:', err);
      return !isProduction();
    }
  } else if (isProduction()) {
    return false; // no dedup store → refuse rather than allow replay
  }
  return true;
}

// Check if IP is a known VPN, proxy, or datacenter via proxycheck.io (HTTPS, free tier).
// 'unknown' = no verdict: timeout, non-2xx, or a status other than ok/warning
// (v2 answers an exhausted quota with HTTP 200, `status: "denied"` and no entry
// for the IP). Kept distinct from 'no' so it is never cached as a clean verdict.
type ProxyVerdict = 'yes' | 'no' | 'unknown';

async function proxyVerdict(ip: string): Promise<ProxyVerdict> {
  if (ip === 'unknown' || ip === '127.0.0.1' || ip.startsWith('::')) return 'no';
  // Validate IP format before interpolating into URL
  const ipRegex = /^(\d{1,3}\.){3}\d{1,3}$|^[0-9a-fA-F:]+$/;
  if (!ipRegex.test(ip)) return 'no';
  try {
    const apiKey = whisperEnv().PROXYCHECK_API_KEY;
    const key = apiKey ? `&key=${apiKey}` : '';
    const res = await fetch(`https://proxycheck.io/v2/${ip}?vpn=1&asn=1${key}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return 'unknown';
    const data: unknown = await res.json();
    if (!data || typeof data !== 'object') return 'unknown';
    if (!('status' in data) || (data.status !== 'ok' && data.status !== 'warning')) {
      return 'unknown';
    }
    const entry: unknown = Reflect.get(data, ip);
    if (!entry || typeof entry !== 'object' || !('proxy' in entry)) return 'unknown';
    return entry.proxy === 'yes' ? 'yes' : 'no';
  } catch {
    return 'unknown'; // fail-open below — never block legitimate users on a timeout
  }
}

// Consult proxycheck.io only once a client has already produced this many wrong
// guesses. Keeps the paid/quota'd lookup off the happy path entirely — a visitor
// who answers correctly never triggers one.
const PROXY_CHECK_AFTER_WRONG_GUESSES = 3;
// proxycheck's own caching guidance: at most 1 h for a clean IP and 15 min for
// an anonymous one (mobile and CG-NAT addresses change hands).
const PROXY_CLEAN_TTL_S = 3_600;
const PROXY_POSITIVE_TTL_S = 900;
// A failed lookup is re-tried soon instead of being trusted: caching it long
// would let one proxycheck outage whitelist every attacking IP.
const PROXY_UNKNOWN_TTL_S = 60;
const WRONG_GUESS_WINDOW_S = 600;

/** Wrong guesses from this IP in the 10 min since its first one, this one included. */
async function countWrongGuess(ip: string): Promise<number> {
  if (!redis) return 0;
  try {
    const key = `whisper:wrong:${ip}`;
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, WRONG_GUESS_WINDOW_S); // TTL on create only → fixed window
    return n;
  } catch (err) {
    // 0 = "not enough wrong guesses yet", so an outage skips the proxy lookup
    // instead of 500ing. Fail-open matches the rest of this path.
    console.error('[whisper] wrong-guess count failed:', err);
    return 0;
  }
}

/**
 * proxyVerdict behind a Redis cache: a sustained attack from one IP costs one
 * external lookup per TTL, not one per guess. Cache is guess-path only — the
 * submission path stays uncached so a stale false positive can't lock a real
 * sender out.
 */
async function isVpnOrProxyCached(ip: string): Promise<boolean> {
  if (!redis) return (await proxyVerdict(ip)) === 'yes';
  const key = `whisper:proxy:${ip}`;
  try {
    // 'yes'/'no', not '1'/'0': Upstash JSON-parses values on read, so numeric
    // strings would come back as numbers.
    const cached = await redis.get<string>(key);
    // A cached 'unknown' is honoured too (short TTL): during a proxycheck outage
    // this stops every guess turning into another doomed external call.
    if (cached === 'yes' || cached === 'no' || cached === 'unknown')
      return cached === 'yes';
    const verdict = await proxyVerdict(ip);
    const ttl = {
      yes: PROXY_POSITIVE_TTL_S,
      no: PROXY_CLEAN_TTL_S,
      unknown: PROXY_UNKNOWN_TTL_S,
    };
    await redis.set(key, verdict, { ex: ttl[verdict] });
    return verdict === 'yes'; // 'unknown' → fail-open
  } catch (err) {
    // Cache unavailable → fall back to the uncached lookup, which fails open on
    // its own errors. Never a 500.
    console.error('[whisper] proxy cache failed:', err);
    return (await proxyVerdict(ip)) === 'yes';
  }
}

// Question is derived per IP per hour rather than picked at random, keyed on the
// PLATFORM-VERIFIED IP: keying on the spoofable one would have let a client roll
// a new question per request just by editing a header, which is the whole
// property this is meant to have. What this actually buys: re-rolling GET from
// ONE IP is useless — same question every time. What it does NOT stop: anyone
// with N egress IPs (cheap residential
// proxies) gets N independent rolls per hour and reads the question text
// straight out of the GET body, so shopping for the low-entropy question is
// still possible at the cost of a proxy pool. GET stays free of the proxycheck
// lookup on purpose — an external round-trip on every page load is the wrong
// trade for a personal-site spam gate.
// Keyed by TOKEN_SECRET so the IP → question map isn't precomputable offline.
// Window (1h) exceeds the token TTL (30m), so a token in flight never has its
// question rotate out from under the user.
const QUESTION_WINDOW_MS = 60 * 60 * 1000;

// Returns undefined only when the bank is unconfigured; callers answer 503.
async function questionForClient(ip: string): Promise<QuizQuestion | undefined> {
  // Nothing stable to key on (or no secret to key with) → fall back to random.
  if (ip === 'unknown' || !TOKEN_SECRET) return randomQuestion();
  const window = Math.floor(Date.now() / QUESTION_WINDOW_MS);
  const digest = await hmac(TOKEN_SECRET, `question:${ip}:${window}`);
  // hmac() returns base64; fold 4 decoded bytes into a uint32 before reducing,
  // so the modulo bias stays ~QUIZ_COUNT/2^32 whatever the bank size grows to.
  const bytes = atob(digest);
  let acc = 0;
  for (let i = 0; i < 4; i++) acc = (acc * 256 + bytes.charCodeAt(i)) % QUIZ_COUNT;
  return questionAt(acc);
}

// SHA-256 hash of message for dedup
async function msgHash(msg: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(msg));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// --- GET: issue a submission proof token + the question to ask ---
// Only the question TEXT and its opaque id go out. Answers never leave the server.
export async function GET(req: NextRequest) {
  return withCors(req, await handleGet(req));
}

async function handleGet(req: NextRequest) {
  const ip = getIP(req); // rate limiting only — spoofable by design
  // Skip when IP is 'unknown': one shared bucket would lock out every visitor.
  // Fails OPEN when redis is null or errors — a limiter outage must not take the
  // page down, and POST already fails closed in prod without redis, so nothing
  // that this endpoint hands out can be cashed in anyway.
  if (ip !== 'unknown') {
    const refused = await limited(getRatelimit, ip, 'GET', true);
    if (refused) return refused;
  }

  // The archive's forms cannot render a quiz, so they get a token that attests
  // to skipping it. Minted only for that exact origin, and only ever honoured
  // by a POST from that same origin.
  if (classifyOrigin(req) === 'legacy') {
    const ts = Date.now().toString(36);
    if (!TOKEN_SECRET) {
      if (isProduction()) {
        return NextResponse.json({ error: 'misconfigured' }, { status: 503 });
      }
      return NextResponse.json({ token: `${ts}.${LEGACY_QUIZ_ID}.dev` });
    }
    const sig = await hmac(TOKEN_SECRET, `${ts}.${LEGACY_QUIZ_ID}`);
    return NextResponse.json({ token: `${ts}.${LEGACY_QUIZ_ID}.${sig}` });
  }

  const q = await questionForClient(getTrustedIP(req));
  // No bank configured (WHISPER_QUIZ missing or malformed) — fail closed rather
  // than serve an ungated form.
  if (!q) {
    return NextResponse.json({ error: 'misconfigured' }, { status: 503 });
  }
  const ts = Date.now().toString(36);
  const quiz = { id: q.id, question: q.question };

  if (!TOKEN_SECRET) {
    if (isProduction()) {
      return NextResponse.json({ error: 'misconfigured' }, { status: 503 });
    }
    // dev: unsigned token, but keep the shape so POST can recover the quiz id
    return NextResponse.json({ token: `${ts}.${q.id}.dev`, quiz });
  }
  const sig = await hmac(TOKEN_SECRET, `${ts}.${q.id}`);
  return NextResponse.json({ token: `${ts}.${q.id}.${sig}`, quiz });
}

// --- POST: receive a whisper ---
export async function POST(req: NextRequest) {
  return withCors(req, await handlePost(req));
}

async function handlePost(req: NextRequest) {
  if (!WHISPER_BUCKET) {
    return NextResponse.json({ error: 'storage not configured' }, { status: 503 });
  }

  // Origin check — require a known origin; reject missing or cross-origin.
  // The archived site at LEGACY_URL is the only other origin allowed here, and
  // only it can cash in a LEGACY_QUIZ_ID token (checked again below).
  const originKind = classifyOrigin(req);
  if (!originKind) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  // Read against the cap before anything parses the bytes.
  const raw = await readCapped(req, MAX_BODY_BYTES);
  if (raw === null) {
    return NextResponse.json({ error: 'too large' }, { status: 413 });
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: 'bad request' }, { status: 400 });
  }

  // Wrong-typed fields are rejected here, before ANY of them is read. `??` only
  // substitutes null/undefined, so a `quizAnswer: {}` used to reach `.slice()`
  // and throw — past the quiz limiters and burnToken, leaving the token that
  // minted the request unmetered. See tests/whisper-route.test.ts. The response
  // keeps its bare `bad request` shape: this endpoint is public and tells a
  // caller nothing it did not already know.
  const parsed = parseInput(json, whisperBodySchema, {
    error: 'bad request',
    includeIssues: false,
  });
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  // Honeypot
  if (body._trap) return NextResponse.json({ ok: true });

  // Submission proof token — must have loaded the page within last 30 min.
  // Signature only here; the burn happens further down, once every limit has
  // passed and the request is actually going to be stored.
  const token = body.token ?? '';
  const verified = await verifyTokenSignature(token);
  if (!verified.ok) {
    if (verified.reason === 'too_soon') {
      // 425, NOT 403: the answer was never even looked at, so the client must
      // not paint this as "wrong". The gate itself is unchanged — waiting is the
      // only way through, and the retry is re-checked here against the signed ts.
      return NextResponse.json(
        { error: 'too soon', code: 'too_soon', retryAfterMs: verified.waitMs },
        { status: 425 }
      );
    }
    // Distinct codes so the client can refresh a stale token silently instead of
    // reporting a correct answer as wrong. Both stay 403 + generic message.
    const code = verified.reason === 'expired' ? 'expired' : 'invalid';
    return NextResponse.json({ error: 'invalid token', code }, { status: 403 });
  }

  // The question is recovered from the signed payload, never from the body,
  // so the client can't answer a different question than the one it was asked.
  // A quiz-free token is only worth anything to the origin it was minted for.
  const isLegacyToken = verified.quizId === LEGACY_QUIZ_ID;
  if (isLegacyToken && originKind !== 'legacy') {
    return NextResponse.json(
      { error: 'invalid token', code: 'invalid' },
      { status: 403 }
    );
  }
  const question = isLegacyToken ? undefined : findQuestion(verified.quizId);
  if (!isLegacyToken && !question) {
    return NextResponse.json({ error: 'invalid token' }, { status: 403 });
  }

  // Two IPs, two jobs (see lib/request.ts): `ip` is best-effort and spoofable,
  // fine for throttling; `trustedIp` is platform-verified and is the only one
  // allowed to key a security decision or an identity.
  const ip = getIP(req);
  const trustedIp = getTrustedIP(req);

  if (question && !isCorrectAnswer((body.quizAnswer ?? '').slice(0, 200), question)) {
    // Throttle only wrong guesses: keeps typos free while capping brute force
    // over a small answer space. Skip the per-IP bucket when IP is 'unknown'
    // (see below); the global one still applies, and without Redis it refuses
    // in production, where the quiz would otherwise be an unmetered oracle.
    // The global bucket is the backstop: the per-IP limiter is exactly what a
    // proxy pool defeats, so total wrong guesses are capped site-wide as well.
    const refused =
      (ip !== 'unknown' ? await limited(quizRatelimit, ip, 'quiz') : null) ??
      (await limited(globalQuizRatelimit, 'all', 'global quiz'));
    if (refused) return refused;

    // VPN/proxy block on the guessing path too — otherwise IP rotation walks
    // straight past the per-IP cap. Deferred until this client has actually
    // shown it's guessing, and cached, so the external lookup never runs for a
    // visitor who answers correctly. A VPN user who typos three times is
    // blocked here, which matches the submission path: it already refuses VPN
    // IPs outright, so they could not have submitted anyway.
    // The counter stays on the throttling IP (it's part of the guess throttle),
    // but the verdict itself is a block decision, so it keys on trustedIp.
    if (
      redis &&
      ip !== 'unknown' &&
      trustedIp !== 'unknown' &&
      (await countWrongGuess(ip)) >= PROXY_CHECK_AFTER_WRONG_GUESSES &&
      (await isVpnOrProxyCached(trustedIp))
    ) {
      return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    }

    // Distinct + non-revealing: no hint about the answer or which part matched.
    // Tagged so the client shows "wrong." for THIS and not for a token problem.
    return NextResponse.json(
      { error: 'wrong answer', code: 'wrong_answer' },
      { status: 403 }
    );
  }

  // Gate check only — the client asking "was that right?" before showing the
  // message box. Costs no token burn and no submission slot.
  if (body.quizOnly) {
    return NextResponse.json({ ok: true });
  }

  const message = (body.message ?? '').trim().slice(0, 1000);
  if (!message || message.length < 5) {
    return NextResponse.json({ error: 'too short' }, { status: 400 });
  }

  // The archive's quiz-free path refuses an unverifiable IP outright rather
  // than waving it through. Elsewhere 'unknown' costs a caller only its quota,
  // because the quiz still stands between it and a stored message. Here
  // nothing would.
  if (isLegacyToken && trustedIp === 'unknown' && isProduction()) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  // A half-configured R2 env exports `r2` as null. Checked before any quota is
  // charged, so the sender's retry once storage is back costs nothing extra.
  if (!r2) {
    return NextResponse.json({ error: 'storage unavailable' }, { status: 503 });
  }

  // Every limit comes before anything that costs: the proxycheck lookup, the
  // token burn, the dedup key. A 429 or 503 here leaves the token valid and
  // the message unrecorded, so the same request succeeds once the limit clears.
  // The quotas key on trustedIp: on the spoofable one, 3-per-24h was a header
  // edit away from unlimited. 'unknown' skips them (one shared bucket would
  // lock out everyone) and is bounded by the daily cap instead. The archive's
  // quiz-free path buys a smaller quota and pays it on top of the normal one.
  const refused =
    (isLegacyToken && trustedIp !== 'unknown'
      ? await limited(legacyRatelimit, trustedIp, 'legacy')
      : null) ??
    (trustedIp !== 'unknown'
      ? await limited(ratelimit, trustedIp, 'submission')
      : null) ??
    (await overDailyCap());
  if (refused) return refused;

  // Block VPN/proxy/datacenter IPs — fail-open on API timeout. trustedIp only:
  // a spoofed header would otherwise let anyone pick an IP the lookup clears.
  // After the limits, so each lookup has already cost its caller a quota slot.
  if ((await proxyVerdict(trustedIp)) === 'yes') {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  if (!(await burnToken(token))) {
    return NextResponse.json({ error: 'invalid token' }, { status: 403 });
  }

  // Silent drop for an exact duplicate message from the same IP within 24h.
  // After the burn, so a refused burn leaves no key that would swallow the
  // sender's retry. Computed unconditionally (cheap, no I/O) so the R2-failure
  // handler below can roll this key back.
  const dedupHash = await msgHash(message);
  const dedupKey = `whisper:dedup:${trustedIp}:${dedupHash}`;
  if (redis) {
    try {
      const seen = await redis.set(dedupKey, 1, { nx: true, ex: 86400 });
      if (seen === null) {
        return NextResponse.json({ ok: true }); // silent — don't confirm dedup to sender
      }
    } catch (err) {
      // Non-fatal: dedup is spam hygiene, not a security control. A Redis blip
      // must not cost someone their message.
      console.error('[whisper] dedup check failed:', err);
    }
  }

  const ts = new Date().toISOString();
  const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  const key = `whispers/${ts}-${rand}.json`;

  try {
    await r2.send(
      new PutObjectCommand({
        Bucket: WHISPER_BUCKET,
        Key: key,
        Body: JSON.stringify({ message, ts }),
        ContentType: 'application/json',
      })
    );
  } catch (err) {
    console.error('[whisper] R2 write failed:', err);
    // Roll back so a genuine retry of this message isn't silently
    // short-circuited by dedup (a false `{ok:true}` on retry, message never
    // stored), and so the token — still within its TTL —
    // is usable again instead of burned for nothing. This reopens the dedup
    // window for the span of one R2 PutObject call: a genuine double-submit
    // racing exactly inside that window is possible, but it's bounded by the
    // 3-per-24h submission cap upstream and by burnToken's own single-use
    // check (rolled back here in lockstep, not left dangling ahead of it).
    if (redis) {
      const key = burnKey(token);
      const [dedupResult, tokenResult] = await Promise.allSettled([
        redis.del(dedupKey),
        key ? redis.del(key) : Promise.resolve(),
      ]);
      if (dedupResult.status === 'rejected') {
        console.error('[whisper] dedup rollback failed:', dedupResult.reason);
      }
      if (tokenResult.status === 'rejected') {
        console.error('[whisper] token rollback failed:', tokenResult.reason);
      }
    }
    return NextResponse.json({ error: 'storage error' }, { status: 500 });
  }

  await countAccepted();

  // After the response: the sender is told once the message is stored, and a
  // slow or hanging Resend can't turn a stored message into a client error.
  if (resend && WHISPER_TO_EMAIL) {
    const mail = {
      from: WHISPER_EMAIL,
      to: WHISPER_TO_EMAIL,
      subject: 'new whisper',
      text: message,
    };
    // Resend reports API failures (bad key, quota) as a returned `error`, not
    // a rejection. Only its name and status are logged.
    after(async () => {
      const { error } = await resend.emails
        .send(mail)
        .catch((err: unknown) => ({ error: err }));
      if (error) {
        const { name, statusCode } = error as { name?: unknown; statusCode?: unknown };
        console.error('[whisper] email send failed:', { name, statusCode });
      }
    });
  }

  return NextResponse.json({ ok: true });
}
