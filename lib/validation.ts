/**
 * Boundary validation for every external input the app accepts.
 *
 * One rule: data crossing in from a client is `unknown` until a schema has
 * parsed it, and nothing past this module re-checks it. Handlers get a typed
 * value or a ready-made `NextResponse`; they never see a ZodError and never
 * have to `try`. See lib/env.ts for the env-var half.
 *
 * The 400 body is `{ error, issues }` where `issues` names the failing path and
 * the zod issue code only. Input values are NEVER echoed back — an error
 * response is not a place to reflect attacker-supplied bytes — and no stack
 * trace ever leaves the process.
 */

import { NextResponse } from 'next/server';
import { z } from 'zod';
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { readCapped } from '@/lib/request';
import { isCalendarDay, isTimeZone } from '@/lib/diary/day';
import {
  DIARY_AUDIO_PER_ENTRY,
  DIARY_AUDIO_TYPES,
  DIARY_PHOTO_TYPES,
  DIARY_PHOTOS_PER_ENTRY,
  DIARY_TEXT_MAX,
  DIARY_VIDEO_PARTS_MAX,
  DIARY_VIDEO_PER_ENTRY,
  DIARY_VIDEO_TYPES,
} from '@/lib/diary/schema';

// --- result type -------------------------------------------------------------

/**
 * Discriminated so a handler cannot use `data` without having narrowed away the
 * failure case: `if (!parsed.ok) return parsed.response;`.
 */
export type ParseResult<T> =
  { ok: true; data: T } | { ok: false; response: NextResponse };

/** Path + code + message. Never the offending value. */
export type IssueSummary = { path: string; code: string; message: string };

/**
 * Per-route override of the 400 body. Defaults produce
 * `{ error: 'invalid_request', issues: [...] }`.
 *
 * Routes that already answer with a deliberately generic string (the WebAuthn
 * verify endpoints, whose wording is an enumeration-oracle concern, and
 * /api/whisper, whose `bad request` body is asserted by tests) pass their own
 * here rather than leaking a second, more descriptive failure mode.
 */
export type FailureShape = {
  status?: number;
  error?: string;
  includeIssues?: boolean;
  headers?: HeadersInit;
};

export type ParseJsonOptions = {
  /** Body parsed as JSON but did not match the schema. */
  invalid?: FailureShape;
  /** Body was not JSON at all. Defaults to the `invalid` shape. */
  malformedJson?: FailureShape;
  /** The longest body to read, in bytes; past it the answer is 413. */
  maxBytes?: number;
};

/** Room for a WebAuthn response (each field up to 64 KB), the largest JSON body most routes take. */
const JSON_BODY_MAX = 200_000;

const DEFAULT_FAILURE = {
  status: 400,
  error: 'invalid_request',
  includeIssues: true,
} as const;

function summarize(error: z.ZodError): IssueSummary[] {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    code: issue.code,
    // zod's messages describe the expectation ("expected string, received
    // number"), not the value, so they are safe to return verbatim.
    message: issue.message,
  }));
}

function failure(issues: IssueSummary[], shape: FailureShape = {}): NextResponse {
  const status = shape.status ?? DEFAULT_FAILURE.status;
  const error = shape.error ?? DEFAULT_FAILURE.error;
  const includeIssues = shape.includeIssues ?? DEFAULT_FAILURE.includeIssues;
  return NextResponse.json(
    includeIssues ? { error, issues } : { error },
    shape.headers ? { status, headers: shape.headers } : { status }
  );
}

const NOT_JSON: IssueSummary[] = [
  { path: '', code: 'invalid_json', message: 'body is not valid JSON' },
];

/** Validate an already-obtained value (query params, form fields, parsed JSON). */
export function parseInput<S extends z.ZodType>(
  value: unknown,
  schema: S,
  shape?: FailureShape
): ParseResult<z.output<S>> {
  const result = schema.safeParse(value);
  if (result.success) return { ok: true, data: result.data };
  return { ok: false, response: failure(summarize(result.error), shape) };
}

/**
 * Read a JSON body and validate it. Never throws across the handler boundary:
 * a malformed body, an aborted stream, a body over the cap and a schema mismatch
 * all come back as a `{ ok: false }` carrying the response to return. Reading
 * stops at the cap, whatever length the client declared.
 */
export async function parseJson<S extends z.ZodType>(
  req: { body: ReadableStream<Uint8Array> | null },
  schema: S,
  options: ParseJsonOptions = {}
): Promise<ParseResult<z.output<S>>> {
  let raw: unknown;
  try {
    const text = await readCapped(req, options.maxBytes ?? JSON_BODY_MAX);
    if (text === null) {
      return {
        ok: false,
        response: NextResponse.json({ error: 'too large' }, { status: 413 }),
      };
    }
    raw = JSON.parse(text);
  } catch {
    return {
      ok: false,
      response: failure(NOT_JSON, options.malformedJson ?? options.invalid),
    };
  }
  return parseInput(raw, schema, options.invalid);
}

/** Validate query/search params. `URLSearchParams` is flattened last-wins. */
export function parseSearchParams<S extends z.ZodType>(
  params: URLSearchParams,
  schema: S,
  shape?: FailureShape
): ParseResult<z.output<S>> {
  return parseInput(Object.fromEntries(params), schema, shape);
}

// --- shared field schemas ----------------------------------------------------

/** Empty string is not a value here: every caller of these treats `''` the same as absent. */
const nonEmpty = z.string().min(1);

/**
 * base64url payloads from the authenticator. Length caps are generous but
 * finite — an unbounded string is a free allocation for any caller.
 */
const b64u = nonEmpty.max(4096);
const b64uLarge = nonEmpty.max(65536);

/**
 * A WebAuthn credential id, base64url: at most the 1023 bytes the standard
 * allows. One schema wherever an id is enrolled, signed in with or removed, so
 * no passkey is ever stored that a removal would refuse. The alphabet matters:
 * the id goes into Redis keys and an alert email.
 */
export const credentialId = nonEmpty.max(1364).regex(/^[A-Za-z0-9_-]+$/);

const transports = z.array(
  z.enum(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb'])
);

/**
 * Mirrors the DOM's `AuthenticationExtensionsClientOutputs`. Unknown extension
 * outputs are stripped rather than rejected: @simplewebauthn/server does not
 * read this field at all (it only declares it), and a browser shipping a new
 * extension must not break login.
 */
const clientExtensionResults = z
  .object({
    appid: z.boolean().optional(),
    credProps: z.object({ rk: z.boolean().optional() }).optional(),
    hmacCreateSecret: z.boolean().optional(),
  })
  .default({});

const authenticatorAttachment = z.enum(['cross-platform', 'platform']).optional();

// --- WebAuthn ----------------------------------------------------------------

export const authenticationResponseSchema = z.object({
  id: credentialId,
  rawId: credentialId,
  response: z.object({
    clientDataJSON: b64uLarge,
    authenticatorData: b64uLarge,
    signature: b64u,
    userHandle: b64u.optional(),
  }),
  authenticatorAttachment,
  clientExtensionResults,
  type: z.literal('public-key'),
});

const registrationResponseSchema = z.object({
  id: credentialId,
  rawId: credentialId,
  response: z.object({
    clientDataJSON: b64uLarge,
    attestationObject: b64uLarge,
    authenticatorData: b64uLarge.optional(),
    transports: transports.optional(),
    publicKeyAlgorithm: z.number().int().optional(),
    publicKey: b64uLarge.optional(),
  }),
  authenticatorAttachment,
  clientExtensionResults,
  type: z.literal('public-key'),
});

/**
 * Compile-time proof that what the schemas produce is what
 * @simplewebauthn/server accepts. Without these, a drifting upstream type would
 * surface as a cast or an `any` at the call site instead of a build error.
 */
type Assignable<T extends U, U> = T;

/** What the assertion route hands to verifyAuthenticationResponse. */
export type AuthenticationResponseInput = Assignable<
  z.output<typeof authenticationResponseSchema>,
  AuthenticationResponseJSON
>;

/** What the enrollment route hands to verifyRegistrationResponse. */
export type RegistrationResponseInput = Assignable<
  z.output<typeof registrationResponseSchema>,
  RegistrationResponseJSON
>;

export const registerVerifyBodySchema = z.object({
  response: registrationResponseSchema,
  // Sanitised (control characters, length) after parsing — see the route.
  label: z.string().max(512).optional(),
});

/** The DELETE query string of the credentials route. */
export const credentialIdSchema = z.object({ id: credentialId });

// --- whisper -----------------------------------------------------------------

/**
 * Every field is optional because the client sends different subsets on the
 * quiz-check and submit paths, but none may be wrong-typed: the handler reads
 * them with `?? ''`, which only substitutes null/undefined, so a `{}` used to
 * reach `.slice()` and throw past the rate limiters. See tests/whisper-route.
 *
 * Bounds match what the handler does with each value (message is truncated to
 * 1000 after trim; quizAnswer to 200) with headroom for whitespace, so a valid
 * submission is never rejected here.
 */
export const whisperBodySchema = z.object({
  message: z.string().max(4096).optional(),
  _trap: z.string().max(1024).optional(),
  token: z.string().max(1024).optional(),
  quizAnswer: z.string().max(1024).optional(),
  quizOnly: z.boolean().optional(),
});

// --- dashboard ---------------------------------------------------------------

/** `?range=` on /dashboard/analytics. Anything else reads as the default. */
export const analyticsRangeSchema = z
  .enum(['today', '7d', '30d', '90d', '12m'])
  .catch('7d');
export type AnalyticsRange = z.output<typeof analyticsRangeSchema>;

/** `?me=1` counts V's own visitors; anything else leaves them out. */
export const includeMineSchema = z
  .literal('1')
  .transform(() => true)
  .catch(false);

/**
 * `?group=<dim>:<value>` on the visitors list. Values are lowercase section
 * keys and group words only; anything else reads as no group.
 */
export const visitorGroupSchema = z
  .string()
  .regex(/^(loyalty|reads|depth|network):[a-z0-9-]{1,40}$/)
  .transform((s) => {
    const at = s.indexOf(':');
    return {
      dim: s.slice(0, at) as 'loyalty' | 'reads' | 'depth' | 'network',
      value: s.slice(at + 1),
    };
  })
  .optional()
  .catch(undefined);

/**
 * `?seen=` on the visitors list: readers the server saw page views of
 * (`server`), readers the page script reported (`script`), or readers the
 * server saw while the script sent nothing (`blocked`). Anything else reads as
 * everyone.
 */
export const visitorSeenSchema = z
  .enum(['server', 'script', 'blocked'])
  .optional()
  .catch(undefined);
export type VisitorSeen = NonNullable<z.output<typeof visitorSeenSchema>>;

/** `?kind=quick` on the visitors list lists quick looks; anything else reads as readers. */
export const visitorKindSchema = z.enum(['quick']).optional().catch(undefined);

/**
 * `POST /api/seen`: what the page script saw since it last reported (a click
 * `c`, or staying, a second page `s`) and the WebRTC addresses it found. It
 * names no visitor: the id comes from the `vid` cookie alone.
 */
export const seenReportSchema = z
  .object({
    did: z.enum(['s', 'c']).optional(),
    ips: z.array(z.string().max(45)).max(4).optional(),
  })
  .strict();

/** A PostHog distinct id in a visitor page's path; a failed parse is a 404. */
export const visitorIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

// --- diary -------------------------------------------------------------------

/**
 * Everything the diary stores is ciphertext (lib/diary/crypto.mjs), so the
 * server checks shape and size only. Exact lengths where the plaintext is
 * fixed: a 12-byte IV or id is 16 base64url characters, a SHA-256 hash 43, a
 * wrapped 32-byte key with its tag 64, a P-256 point 87.
 */
const B64U = /^[A-Za-z0-9_-]*$/;
const b64uExact = (n: number) => z.string().length(n).regex(B64U);
const b64uUpTo = (max: number) => z.string().min(1).max(max).regex(B64U);
const epochMs = z.number().int().min(0).max(8.64e15);

/**
 * Base64url ciphertext of one entry, at its worst: JSON.stringify writes a
 * control character or lone surrogate as `\uXXXX`, 6 bytes for each of
 * DIARY_TEXT_MAX code units, plus `at`, `via` (escaped the same way), the
 * references of DIARY_PHOTOS_PER_ENTRY photos, framing and the GCM tag.
 * The write side checks it too (lib/diary/store.ts addEntry), so a stored
 * entry can never fail the read schema on size. It stays put though audio
 * references came later: code that predates audio reads with this cap, so
 * raising it would break a rollback. Only an entry of escaped control
 * characters with photos and audio can exceed it, and addEntry refuses that
 * as too long.
 */
export const DIARY_ENTRY_CT_MAX = 161_000;
/** Bytes a diary request body may carry: a few wrapped keys and framing. */
export const DIARY_BODY_MAX = 8_000;
/** Bytes an agent request body may carry: one entry's text, JSON-escaped, and framing. */
export const DIARY_AGENT_BODY_MAX = 150_000;
/** Agent connections at once. */
export const DIARY_AGENTS_MAX = 10;
/**
 * Bytes an agent may upload as one photo (POST /api/diary/mcp/photos): under
 * the platform's 4.5 MB request body limit.
 */
export const DIARY_PHOTO_UPLOAD_MAX = 4 * 1024 * 1024;
/** Bytes the server downloads for one photo link. */
export const DIARY_PHOTO_URL_MAX = 25 * 1024 * 1024;
/** Bytes an agent may upload as one audio file: the photo cap, on purpose. */
export const DIARY_AUDIO_UPLOAD_MAX = DIARY_PHOTO_UPLOAD_MAX;
/** Bytes the server downloads for one audio link: the photo cap, on purpose. */
export const DIARY_AUDIO_URL_MAX = DIARY_PHOTO_URL_MAX;
/** Bytes the server downloads for one video link: the photo cap, on purpose. */
export const DIARY_VIDEO_URL_MAX = DIARY_PHOTO_URL_MAX;
/** Bytes an agent may upload as one piece of a video: the photo cap, on purpose. */
export const DIARY_VIDEO_PART_UPLOAD_MAX = DIARY_PHOTO_UPLOAD_MAX;
/** Bytes one uploaded video may hold, all its pieces together. */
export const DIARY_VIDEO_UPLOAD_MAX = 100 * 1024 * 1024;
/** Pieces one uploaded video may come in: 100 MiB in 4 000 000-byte pieces is 27. */
export const DIARY_VIDEO_UPLOAD_PARTS_MAX = 40;

export const diaryKeyWrapSchema = z.object({
  v: z.literal(1),
  iv: b64uExact(16),
  ct: b64uExact(64),
  at: epochMs,
});

export const diaryRecoverySchema = z.object({
  v: z.literal(1),
  kid: b64uExact(16),
  epk: b64uExact(87),
  iv: b64uExact(16),
  ct: b64uExact(64),
  at: epochMs,
});

/** The manage proof (lib/diary/crypto.mjs manageProof) or its SHA-256: 32 bytes. */
export const diaryProofSchema = b64uExact(43);

export const diaryInitBodySchema = z.object({
  wrap: diaryKeyWrapSchema,
  recovery: diaryRecoverySchema,
  manage: diaryProofSchema,
});

export const diaryKeyBodySchema = z.object({ wrap: diaryKeyWrapSchema });

export const diaryDaySchema = z.string().refine(isCalendarDay, 'not a calendar day');

export const diaryIdSchema = b64uExact(16);

/** One stored entry: sealed `{v,text,at,via}` and its instant (ms). */
export const diaryStoredEntrySchema = z.object({
  v: z.literal(1),
  iv: b64uExact(16),
  ct: b64uUpTo(DIARY_ENTRY_CT_MAX),
  a: epochMs,
});

const agentLabel = z.string().trim().min(1).max(40);
const timeZone = z.string().refine(isTimeZone, 'not a time zone');

/** One agent connection as stored. */
export const diaryAgentRecordSchema = z.object({
  v: z.literal(1),
  hash: b64uExact(43),
  wrap: diaryKeyWrapSchema,
  label: agentLabel,
  tz: timeZone,
  at: epochMs,
});

export const diaryAgentCreateBodySchema = z.object({
  id: diaryIdSchema,
  hash: b64uExact(43),
  wrap: diaryKeyWrapSchema,
  label: agentLabel,
  tz: timeZone,
});

/**
 * `PUT /api/diary/files/[id]?t=&w=&h=`: one file the open page sealed, a
 * video part or a video's first frame.
 */
export const diaryOwnerFileQuerySchema = z.object({
  t: z.enum([...DIARY_VIDEO_TYPES, 'image/jpeg']),
  w: z.coerce.number().int().min(0).max(100_000).default(0),
  h: z.coerce.number().int().min(0).max(100_000).default(0),
});

/**
 * `POST /api/diary/files/<id>`: a slot for one sealed file the page writes
 * straight to storage: its kind as on the upload's query, and `b`, its exact
 * sealed length, from the smallest sealed file (a 12-byte iv and a 16-byte
 * tag around one byte) to the upload cap.
 */
export const diaryOwnerFileSlotBodySchema = z.strictObject({
  t: z.enum([...DIARY_VIDEO_TYPES, 'image/jpeg']),
  w: z.number().int().min(0).max(100_000).default(0),
  h: z.number().int().min(0).max(100_000).default(0),
  b: z.number().int().min(29).max(DIARY_PHOTO_UPLOAD_MAX),
});

/**
 * `GET /api/diary/files?ids=<id>,<id>…`: the files the page wants read links
 * for, at most 100 a call (100 ids and their commas fit in 1 700 characters).
 */
export const diaryFileLinksQuerySchema = z.object({
  ids: z
    .string()
    .max(1700)
    .transform((s) => s.split(','))
    .pipe(z.array(diaryIdSchema).min(1).max(100)),
});

/**
 * `POST /api/diary/entries`: an entry the open page sealed, with the files it
 * claims (a video's parts and its first frame).
 */
export const diaryEntryCreateBodySchema = z
  .strictObject({
    id: diaryIdSchema,
    iv: b64uExact(16),
    ct: b64uUpTo(DIARY_ENTRY_CT_MAX),
    a: epochMs,
    files: z
      .array(diaryIdSchema)
      .min(1)
      .max(DIARY_VIDEO_PARTS_MAX + 1),
  })
  .refine((b) => new Set(b.files).size === b.files.length, {
    message: 'each file once',
    path: ['files'],
  });

/** `POST /api/diary/agents/[id]`: keep a connection, restarting its 90 idle days. */
export const diaryAgentActionBodySchema = z.strictObject({ action: z.literal('keep') });

/** `GET /api/diary/entries?before=<ms>&limit=<n>`: a page of the timeline. */
export const diaryTimelineQuerySchema = z.object({
  before: z.coerce.number().int().min(0).max(8.64e15).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

/** `<id>.<secret>` in the agent link's path. */
export const diaryAgentTokenSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{43}$/);

// MCP tool arguments (app/api/diary/mcp). Days and times are in the
// connection's zone; `at` may carry its own offset. Every field is range
// checked here, so Date.parse never rolls "February 30" into March.
const wallOrOffset = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/
  )
  .refine((s) => isCalendarDay(s.slice(0, 10)), 'not a calendar day');

/**
 * A photo or audio file for add_entry: a link the server downloads, or an id
 * the upload endpoint gave.
 */
const diaryPhotoArgSchema = z.union([
  z.strictObject({ url: z.string().min(1).max(2048) }),
  z.strictObject({ upload: diaryIdSchema }),
]);

/**
 * The video for add_entry: a link the server downloads, or the ids the upload
 * endpoint gave its pieces, in the order of the file.
 */
const diaryVideoArgSchema = z.union([
  z.strictObject({ url: z.string().min(1).max(2048) }),
  z.strictObject({
    upload: z.array(diaryIdSchema).min(1).max(DIARY_VIDEO_UPLOAD_PARTS_MAX),
  }),
]);

export const diaryAddEntryArgsSchema = z
  .object({
    text: z.string().trim().max(DIARY_TEXT_MAX).optional(),
    at: wallOrOffset.optional(),
    photos: z.array(diaryPhotoArgSchema).min(1).max(DIARY_PHOTOS_PER_ENTRY).optional(),
    audio: z.array(diaryPhotoArgSchema).min(1).max(DIARY_AUDIO_PER_ENTRY).optional(),
    video: z.array(diaryVideoArgSchema).min(1).max(DIARY_VIDEO_PER_ENTRY).optional(),
  })
  .refine(
    (a) =>
      (a.text ?? '').length > 0 ||
      a.photos !== undefined ||
      a.audio !== undefined ||
      a.video !== undefined,
    {
      message: 'text is required unless photos, audio or video are given',
      path: ['text'],
    }
  )
  .superRefine((a, ctx) => {
    // Named in the list it was repeated in; a repeat across lists is the
    // later list's.
    const seen = new Set<string>();
    const repeatedIn = new Set<'photos' | 'audio' | 'video'>();
    for (const list of ['photos', 'audio', 'video'] as const) {
      for (const file of a[list] ?? []) {
        if (!('upload' in file)) continue;
        for (const id of [file.upload].flat()) {
          if (seen.has(id)) repeatedIn.add(list);
          seen.add(id);
        }
      }
    }
    for (const list of repeatedIn) {
      ctx.addIssue({
        code: 'custom',
        message: 'each upload may be attached once',
        path: [list],
      });
    }
  });

/**
 * A stored photo, audio file or video part's record in `diary:photos`
 * (lib/diary/store.ts): the entry it belongs to (null while pending), its
 * stored (encrypted) size, type, pixel size (0 for audio and video parts),
 * upload time and, for a video part, `k: 'v'` (else the type tells photo
 * from audio). The bytes are in R2.
 */
export const diaryPhotoRecordSchema = z.object({
  v: z.literal(1),
  e: diaryIdSchema.nullable(),
  b: z
    .number()
    .int()
    .min(1)
    .max(64 * 1024 * 1024),
  t: z.enum([...DIARY_PHOTO_TYPES, ...DIARY_AUDIO_TYPES]),
  w: z.number().int().min(0).max(100_000),
  h: z.number().int().min(0).max(100_000),
  at: epochMs,
  k: z.literal('v').optional(),
});

export const diaryReadEntriesArgsSchema = z.object({
  from: diaryDaySchema.optional(),
  to: diaryDaySchema.optional(),
  limit: z.number().int().min(1).max(500).optional(),
});

export const diaryListDaysArgsSchema = z.object({
  from: diaryDaySchema.optional(),
  to: diaryDaySchema.optional(),
});

export const diarySearchArgsSchema = z.object({
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(100).optional(),
});

export const diaryDeleteEntryArgsSchema = z.object({ id: diaryIdSchema });

/** One JSON-RPC 2.0 message as MCP sends it; `params` is checked per method. */
export const jsonRpcMessageSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string().max(200), z.number().int()]).optional(),
  method: z.string().min(1).max(100),
  params: z.record(z.string(), z.unknown()).optional(),
});

/** The request `_meta` fields the agent link reads (MCP 2026-07-28). */
export const mcpRequestMetaSchema = z
  .object({
    'io.modelcontextprotocol/protocolVersion': z.string().max(40).optional(),
    'io.modelcontextprotocol/clientCapabilities': z
      .record(z.string(), z.unknown())
      .optional(),
  })
  .default({});

/** `tools/call` params; `arguments` is checked per tool. */
export const mcpToolCallParamsSchema = z.object({
  name: z.string().max(100),
  arguments: z.record(z.string(), z.unknown()).default({}),
});

// --- diary passkeys (lib/diary/credentials.ts, app/api/diary/{enroll,passkeys}) ---

/** Diary passkeys at once. */
export const DIARY_PASSKEYS_MAX = 10;

/** The one-time setup code: 32 random bytes. */
export const diarySetupCodeSchema = b64uExact(43);

/** A diary passkey as stored in `diary:creds`; counter and last use live beside it. */
export const diaryCredentialRecordSchema = z.object({
  id: credentialId,
  publicKey: b64uUpTo(4096),
  counter: z.number().int().min(0),
  transports: transports.optional(),
  deviceType: z.string().max(32),
  backedUp: z.boolean(),
  label: z.string().max(64),
  createdAt: epochMs,
  prf: z.boolean(),
});

/**
 * A setup code's record under `diary:setup:<hash>`: when it stops working,
 * and the CMS session epoch it was minted under (absent: 0).
 */
export const diarySetupRecordSchema = z.object({
  exp: epochMs,
  ep: z.number().int().min(0).default(0),
});

/** `credential`: the one passkey the browser may offer (linking a new one). */
export const diaryUnlockOptionsBodySchema = z.object({
  credential: credentialId.optional(),
});

/** `setup` for the first passkey; without it, the diary session authorises. */
export const diaryEnrollOptionsBodySchema = z.object({
  setup: diarySetupCodeSchema.optional(),
});

/**
 * A diary passkey's registration. Keeps the PRF extension's `enabled` flag,
 * which decides whether it is saved; any PRF result is stripped.
 */
const diaryRegistrationResponseSchema = registrationResponseSchema.extend({
  clientExtensionResults: z
    .object({
      credProps: z.object({ rk: z.boolean().optional() }).optional(),
      prf: z.object({ enabled: z.boolean().optional() }).optional(),
    })
    .default({}),
});

export const diaryEnrollVerifyBodySchema = z.object({
  setup: diarySetupCodeSchema.optional(),
  response: diaryRegistrationResponseSchema,
});
