/**
 * The other half of the boundary: `process.env` is external input too.
 *
 * SERVER ONLY. Every var the app reads at runtime is declared here with a
 * schema, and nothing outside this module reaches into `process.env` for a
 * secret or a piece of configuration.
 *
 * Two deliberate choices:
 *
 * 1. **Lazy, per access group, never memoised.** A single eager `parse()` at
 *    import time would run during `next build`, where the real secrets may not
 *    exist (a build needs only the three Keystatic variables, and previews get
 *    placeholders for those) — a build failure that says nothing about the
 *    code. Reading per call also keeps the live-read semantics the tests
 *    depend on: several swap env vars around a call and expect the next call
 *    to see the change.
 *    This module never caches; callers that snapshot an accessor's result in a
 *    module-level const (lib/redis.ts, lib/r2.ts, lib/webauthn/config.ts) keep
 *    the load-time behaviour they had before this module existed.
 *
 * 2. **Optional stays optional.** Most of these are genuinely absent in a valid
 *    deployment and the code already degrades (no Redis → no rate limiting; no
 *    R2 → 503; no enroll token → token recovery disabled). Schemas therefore
 *    validate *shape*, and nothing here throws on an absent variable.
 *
 * Not listed: KEYSTATIC_GITHUB_CLIENT_ID / KEYSTATIC_GITHUB_CLIENT_SECRET /
 * KEYSTATIC_SECRET, which @keystatic/next reads itself, and NEXT_PUBLIC_*,
 * which are inlined at build time and must stay literal `process.env.X` reads
 * for the bundler to substitute them.
 */

import { z } from 'zod';

/**
 * An empty string is treated as unset. Vercel and CI hand out `X=''` for a
 * variable that was declared but never given a value, and every consumer here
 * already tests truthiness.
 */
function optional<S extends z.ZodType>(schema: S) {
  return z.preprocess((v) => (v === '' ? undefined : v), schema.optional());
}

const secret = z.string().min(1).max(4096);
const url = z.string().url();
/**
 * Format is deliberately NOT enforced on the alert addresses. These are read on
 * the notification path, which is best-effort and must never turn a config typo
 * into a 503 on enrollment; a wrong address fails loudly at Resend instead.
 */
const emailish = z.string().min(1).max(320);

function parseGroup<S extends z.ZodType>(name: string, schema: S): z.output<S> {
  const result = schema.safeParse(process.env);
  if (result.success) return result.data;
  const detail = result.error.issues
    .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('; ');
  throw new Error(`Invalid environment for ${name} — ${detail}`);
}

// --- runtime mode ------------------------------------------------------------

const runtimeSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).catch('development'),
  // `.catch(undefined)` for the same reason as NODE_ENV below: these are set by
  // the platform, and an unrecognised value must degrade to "not production"
  // rather than take the process down.
  VERCEL_ENV: z
    .enum(['development', 'preview', 'production'])
    .optional()
    .catch(undefined),
  VERCEL_URL: optional(z.string().min(1)),
});

/**
 * `.catch()` rather than a hard failure: NODE_ENV is set by the toolchain, not
 * by an operator, and refusing to boot because a runner used an unexpected
 * value would be a self-inflicted outage. The fail-closed branches that read
 * this all treat "not production" as the safe default anyway.
 */
export function runtimeEnv(): z.output<typeof runtimeSchema> {
  return parseGroup('runtime', runtimeSchema);
}

export function isProduction(): boolean {
  return runtimeEnv().NODE_ENV === 'production';
}

// --- upstash redis -----------------------------------------------------------

const redisSchema = z.object({
  UPSTASH_REDIS_REST_URL: optional(url),
  UPSTASH_REDIS_REST_TOKEN: optional(secret),
});

export type RedisEnv = { url: string; token: string };

/**
 * Null unless BOTH halves are present, matching lib/redis.ts's contract: the
 * routes and limiters that import that client degrade on null, and a throw
 * here would 500 them instead.
 */
export function redisEnv(): RedisEnv | null {
  const env = parseGroup('redis', redisSchema);
  const url = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) return { url, token };
  return null;
}

export function redisHalfConfigured(): boolean {
  const env = parseGroup('redis', redisSchema);
  return Boolean(env.UPSTASH_REDIS_REST_URL) !== Boolean(env.UPSTASH_REDIS_REST_TOKEN);
}

// --- cloudflare r2 -----------------------------------------------------------

const r2Schema = z.object({
  R2_ACCOUNT_ID: optional(z.string().min(1).max(256)),
  R2_ACCESS_KEY_ID: optional(secret),
  R2_SECRET_ACCESS_KEY: optional(secret),
  WHISPER_BUCKET_NAME: optional(z.string().min(1).max(256)),
  R2_BACKUP_BUCKET_NAME: optional(z.string().min(1).max(256)),
  /** Tests only (the diary e2e's local S3 fake); never set on Vercel. */
  R2_ENDPOINT: optional(url),
});

export type R2Credentials = {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** The S3 API: Cloudflare's for the account unless R2_ENDPOINT is set. */
  endpoint: string;
};

export function r2Env(): {
  credentials: R2Credentials | null;
  partiallyConfigured: boolean;
  whisperBucketName?: string;
  backupBucketName?: string;
} {
  const env = parseGroup('r2', r2Schema);
  const accountId = env.R2_ACCOUNT_ID;
  const accessKeyId = env.R2_ACCESS_KEY_ID;
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY;
  const setCount = [accountId, accessKeyId, secretAccessKey].filter(Boolean).length;
  return {
    credentials:
      accountId && accessKeyId && secretAccessKey
        ? {
            accountId,
            accessKeyId,
            secretAccessKey,
            endpoint: env.R2_ENDPOINT ?? `https://${accountId}.r2.cloudflarestorage.com`,
          }
        : null,
    partiallyConfigured: setCount > 0 && setCount < 3,
    whisperBucketName: env.WHISPER_BUCKET_NAME,
    backupBucketName: env.R2_BACKUP_BUCKET_NAME,
  };
}

// --- diary -------------------------------------------------------------------

const diarySchema = z.object({
  /** Bearer token the ops Worker sends to POST /api/diary/backup. */
  DIARY_BACKUP_TOKEN: optional(z.string().min(32).max(256)),
});

export function diaryEnv(): z.output<typeof diarySchema> {
  return parseGroup('diary', diarySchema);
}

// --- diary mirror (Backblaze B2) ---------------------------------------------

const diaryMirrorSchema = z.object({
  /** The bucket's S3 API, e.g. https://s3.us-east-005.backblazeb2.com. */
  DIARY_MIRROR_ENDPOINT: optional(url),
  DIARY_MIRROR_REGION: optional(z.string().min(1).max(64)),
  DIARY_MIRROR_BUCKET: optional(z.string().min(1).max(256)),
  /** An add-only application key: no readFiles, no deleteFiles. */
  DIARY_MIRROR_KEY_ID: optional(secret),
  DIARY_MIRROR_APPLICATION_KEY: optional(secret),
});

export type DiaryMirrorEnv = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
};

/** Null unless all five are set: a partial mirror config is no mirror. */
export function diaryMirrorEnv(): DiaryMirrorEnv | null {
  const env = parseGroup('diary mirror', diaryMirrorSchema);
  const endpoint = env.DIARY_MIRROR_ENDPOINT;
  const region = env.DIARY_MIRROR_REGION;
  const bucket = env.DIARY_MIRROR_BUCKET;
  const accessKeyId = env.DIARY_MIRROR_KEY_ID;
  const secretAccessKey = env.DIARY_MIRROR_APPLICATION_KEY;
  if (endpoint && region && bucket && accessKeyId && secretAccessKey) {
    return { endpoint, region, bucket, accessKeyId, secretAccessKey };
  }
  return null;
}

// --- dashboard writings ------------------------------------------------------

const writingsSchema = z.object({
  /** AES-256 key sealing every note at rest: openssl rand -base64 32. */
  WRITINGS_KEY: optional(
    z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9+/]{43}=$/)
  ).catch(undefined),
});

/**
 * The 32-byte key, or null when unset or malformed: a key that is not exactly
 * 32 bytes of standard base64 is no key, and the writings routes answer 503.
 */
export function writingsKey(): Buffer | null {
  const raw = parseGroup('writings', writingsSchema).WRITINGS_KEY;
  if (!raw) return null;
  const key = Buffer.from(raw, 'base64');
  return key.length === 32 ? key : null;
}

// --- posthog query (dashboard analytics) -------------------------------------

const posthogQuerySchema = z.object({
  /** Personal API key with query read access. Server only; never NEXT_PUBLIC_. */
  POSTHOG_PERSONAL_API_KEY: optional(secret).catch(undefined),
  /** Numeric project id; it becomes a URL path segment, hence digits only. */
  POSTHOG_PROJECT_ID: optional(z.string().regex(/^\d{1,20}$/)).catch(undefined),
});

/** Null unless both are set and valid: the analytics page shows "not connected". */
export function posthogQueryEnv(): { key: string; projectId: string } | null {
  const env = parseGroup('posthog query', posthogQuerySchema);
  const key = env.POSTHOG_PERSONAL_API_KEY;
  const projectId = env.POSTHOG_PROJECT_ID;
  return key && projectId ? { key, projectId } : null;
}

// --- keystatic auth ----------------------------------------------------------

const authSchema = z.object({
  KEYSTATIC_SESSION_SECRET: optional(secret),
  KEYSTATIC_ENROLL_TOKEN: optional(secret),
  KEYSTATIC_RP_ID: optional(z.string().min(1).max(253)),
  KEYSTATIC_ALERT_EMAIL: optional(emailish),
});

export function authEnv(): z.output<typeof authSchema> {
  return parseGroup('keystatic auth', authSchema);
}

// --- whisper -----------------------------------------------------------------

const whisperSchema = z.object({
  WHISPER_TOKEN_SECRET: optional(secret),
  WHISPER_TO_EMAIL: optional(emailish),
  PROXYCHECK_API_KEY: optional(secret),
  RESEND_API_KEY: optional(secret),
});

export function whisperEnv(): z.output<typeof whisperSchema> {
  return parseGroup('whisper', whisperSchema);
}

// --- redacted lines ----------------------------------------------------------

const redactSchema = z.object({
  /** JSON map of id → { salt, iv, data }; produced by scripts/redact.mjs. */
  REDACTED_LINES: optional(z.string().min(2).max(65536)),
});

/** Raw JSON (validated for shape in lib/redact.ts). Undefined when unset. */
export function rawRedactedLines(): string | undefined {
  return parseGroup('redact', redactSchema).REDACTED_LINES;
}

/**
 * The question bank. Answers are personal data, which is why they live in an
 * env var and not in the repo; a malformed bank yields an empty one and the
 * route fails closed with a 503 rather than serving an ungated form.
 */
const quizQuestionSchema = z.object({
  // The id travels inside the `<ts>.<id>.<sig>` token, so it may not contain a `.`.
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'id must be [A-Za-z0-9_-]{1,64}'),
  question: z.string().min(1),
  answers: z.array(z.string().refine((a) => a.trim().length > 0)).min(1),
});

export const quizBankSchema = z
  .array(quizQuestionSchema)
  .min(1)
  // findQuestion() resolves by id; duplicates would make it ambiguous.
  .refine(
    (qs) => new Set(qs.map((q) => q.id)).size === qs.length,
    'WHISPER_QUIZ has duplicate ids'
  );

export function rawQuizBank(): string | undefined {
  return process.env.WHISPER_QUIZ || undefined;
}

// --- outbound mail -----------------------------------------------------------

const mailSchema = z.object({
  RESEND_API_KEY: optional(secret),
  KEYSTATIC_ALERT_EMAIL: optional(emailish),
  WHISPER_TO_EMAIL: optional(emailish),
});

export function mailEnv(): z.output<typeof mailSchema> {
  return parseGroup('mail', mailSchema);
}
