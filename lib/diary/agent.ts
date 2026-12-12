/**
 * The agent link (docs/diary.md): an MCP server over streamable HTTP, JSON
 * responses only, that lets one agent connection add, read, search and delete
 * entries. Served at /api/diary/mcp/<id>.<secret>, or at /api/diary/mcp with
 * the same token as `Authorization: Bearer`. Node runtime only.
 *
 * The token's secret unwraps the data key for this request alone; the server
 * never keeps it. Every auth failure is the same 404, and an unknown id costs
 * the same lookup and hash comparison as a wrong secret.
 *
 * A link reads and deletes only entries from the last AGENT_READ_DAYS days
 * (it may still write older ones), and expires after AGENT_IDLE_DAYS without
 * use or a keep from the owner.
 *
 * Photos: add_entry attaches up to DIARY_PHOTOS_PER_ENTRY, each a link the
 * server downloads (lib/diary/fetch-photo.ts) or an id from the upload
 * endpoint (agentUpload); lib/diary/photos.ts compresses, encrypts and
 * stores them. Reads say how many photos an entry has, never more.
 *
 * Audio: add_entry attaches up to DIARY_AUDIO_PER_ENTRY audio files the same
 * two ways, under `audio`. They are sniffed (lib/diary/audio.ts), never
 * processed, and sealed byte for byte under their own label (audioAad) in the
 * photo store, sharing its caps, budget and hourly limit. Reads say how many
 * audio files an entry has; nothing here ever returns audio bytes.
 *
 * Video: add_entry attaches DIARY_VIDEO_PER_ENTRY video, by link only (there
 * is no video upload endpoint), under `video`. It is sniffed like audio, kept
 * byte for byte and sealed under its own label (videoAad) as one part of the
 * photo store, its record marked `k: 'v'`. Reads say an entry has a video;
 * nothing here ever returns video bytes.
 *
 * Protocol: the handshake revisions 2025-03-26, 2025-06-18 and 2025-11-25
 * (`initialize`, `ping`), and the stateless 2026-07-28 revision (version in
 * `MCP-Protocol-Version` and `_meta`, mirrored `Mcp-Method`/`Mcp-Name`
 * headers, `server/discover`). No sessions: `Mcp-Session-Id` is never minted.
 *
 * Nothing here logs; tool errors never quote entry text or the token.
 */

import { timingSafeEqual } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import {
  agentSecretHash,
  agentWrapId,
  entryAad,
  fromB64u,
  importDataKey,
  kekFromAgentSecret,
  newEntryId,
  open,
  seal,
  unwrapForPasskey,
} from '@/lib/diary/crypto.mjs';
import {
  dayBounds,
  dayIn,
  formatDay,
  formatTime,
  isoIn,
  wallToMs,
} from '@/lib/diary/day';
import {
  checkDiaryOrigin,
  diaryError,
  diaryJson,
  diaryUnavailable,
  isJsonRequest,
  requireDiaryHost,
} from '@/lib/diary/guard';
import { NOT_AUDIO, sniffAudio } from '@/lib/diary/audio';
import { fetchAudio, fetchPhoto, fetchVideo } from '@/lib/diary/fetch-photo';
import {
  discardPending,
  NOT_AN_IMAGE,
  photoStorage,
  processPhoto,
  readCapped,
  savePhoto,
  type PhotoStorage,
} from '@/lib/diary/photos';
import {
  DIARY_AUDIO_PER_ENTRY,
  DIARY_PHOTOS_PER_ENTRY,
  DIARY_VIDEO_PER_ENTRY,
  diaryEntryPlainSchema,
  isAudioType,
  type DiaryAudioRef,
  type DiaryAudioType,
  type DiaryPhotoRef,
  type DiaryPhotoType,
  type DiaryVideoRef,
  type DiaryVideoType,
} from '@/lib/diary/schema';
import {
  addEntry,
  AGENT_IDLE_DAYS,
  agentActivity,
  agentExpiresAt,
  deleteEntry,
  entriesBetween,
  entryInstant,
  getAgent,
  instantsBetween,
  listTimeline,
  pendingPhoto,
  PHOTO_PENDING_MS,
  removeExpiredAgent,
  touchAgent,
  type ListedEntry,
} from '@/lib/diary/store';
import { limitByIP, limitStrict, makeRatelimit } from '@/lib/ratelimit';
import {
  DIARY_AGENT_BODY_MAX,
  DIARY_AUDIO_UPLOAD_MAX,
  DIARY_PHOTO_UPLOAD_MAX,
  diaryAddEntryArgsSchema,
  diaryAgentTokenSchema,
  diaryDeleteEntryArgsSchema,
  diaryListDaysArgsSchema,
  diaryReadEntriesArgsSchema,
  diarySearchArgsSchema,
  jsonRpcMessageSchema,
  mcpRequestMetaSchema,
  mcpToolCallParamsSchema,
} from '@/lib/validation';

// --- auth -----------------------------------------------------------------------

export type AgentContext = { id: string; label: string; tz: string; key: CryptoKey };

/** Compared against when the id is unknown; no secret hashes to it (all-zero SHA-256). */
const DUMMY_HASH = 'A'.repeat(43);

const DAY_MS = 86_400_000;
/** How far back an agent reads: a leaked link exposes a month, not the diary. */
export const AGENT_READ_DAYS = 30;

/**
 * The connection a token names, with the data key unwrapped; 'expired' when
 * its secret is right but it went AGENT_IDLE_DAYS unused (it is removed,
 * wrap and all); or null for any other auth failure: malformed, unknown id,
 * wrong secret, or a wrap that does not open. Only the secret's holder learns
 * a link expired. A store outage throws, so the caller answers 503 rather
 * than 404. The secret and the raw key bytes are zeroed before this returns.
 */
export async function authenticateAgent(
  token: string
): Promise<AgentContext | 'expired' | null> {
  if (!diaryAgentTokenSchema.safeParse(token).success) return null;
  const [id, encoded] = token.split('.');
  const secret = fromB64u(encoded);
  try {
    const [record, hash] = await Promise.all([getAgent(id), agentSecretHash(secret)]);
    const same = timingSafeEqual(
      Buffer.from(hash),
      Buffer.from(record?.hash ?? DUMMY_HASH)
    );
    if (!record || !same) return null;
    const now = Date.now();
    if (
      now > agentExpiresAt({ at: record.at, ...(await agentActivity(id)) }) &&
      // Removed only if still idle: a use or keep just now saves it.
      (await removeExpiredAgent(id, record.at, now))
    ) {
      return 'expired';
    }
    let raw: Uint8Array<ArrayBuffer>;
    try {
      raw = await unwrapForPasskey(
        await kekFromAgentSecret(secret),
        record.wrap,
        agentWrapId(id)
      );
    } catch {
      return null;
    }
    try {
      const key = await importDataKey(raw);
      await touchAgent(id, Date.now());
      return { id, label: record.label, tz: record.tz, key };
    } finally {
      raw.fill(0);
    }
  } finally {
    secret.fill(0);
  }
}

// --- limits ---------------------------------------------------------------------

// Requests per IP before any lookup: caps the store commands a stranger spends.
const ipLimit = makeRatelimit('diary-agent-ip', 120, '10 m');
// Requests per connection: a busy agent stays well under it, and a leaked
// link can't spend the store's monthly command quota in days.
const agentLimit = makeRatelimit('diary-agent', 60, '10 m');
// What a leaked link can do before the owner turns it off.
const ADDS_PER_HOUR = 200;
const DELETES_PER_DAY = 20;
const addLimit = makeRatelimit('diary-agent-add', ADDS_PER_HOUR, '1 h');
const deleteLimit = makeRatelimit('diary-agent-delete', DELETES_PER_DAY, '24 h');
// Photos, audio files and videos a connection stores, uploaded or downloaded,
// counted together: each costs R2 space and server work.
const FILES_PER_HOUR = 60;
const fileLimit = makeRatelimit('diary-agent-photo', FILES_PER_HOUR, '1 h');

/** The three kinds of file an entry carries. */
type FileKind = 'photo' | 'audio' | 'video';
/** The kinds an agent may upload; a video comes by link only. */
type UploadKind = 'photo' | 'audio';

// --- instructions ---------------------------------------------------------------

/** How the token reaches the server: in the link's path, or as a bearer header. */
export type TokenIn = 'path' | 'header';

/** What an agent needs to know, in initialize, server/discover and GET. */
export function agentInstructions(tz: string, via: TokenIn): string {
  const endpoint = via === 'path' ? 'POST to this same link' : 'POST to this endpoint';
  const auth = via === 'path' ? '' : ` -H 'Authorization: Bearer <your token>'`;
  const target = via === 'path' ? '<this link>' : '<this endpoint>';
  const upload = `curl -s '${target}/photos'${auth} -H 'Content-Type: image/jpeg' --data-binary @photo.jpg`;
  const audioUpload = `curl -s '${target}/audio'${auth} -H 'Content-Type: audio/ogg' --data-binary @voice.ogg`;
  return `This is the owner's private diary. Each entry is a moment of his day in his own words, with the time it happened. Your job: capture what he tells you faithfully, date it right, and find things again when he asks. Entries are end-to-end encrypted, and this link is the key: never show, repeat or share it.

Writing (add_entry)
- Write his words as he said them: first person, his wording and tone. Only fix typos and dictation slips. Do not summarise, interpret, polish or add anything unless he asks.
- One thought per entry: split unrelated things into separate entries; keep one story together.
- Leave "at" out for what is happening now. When he says when something happened ("at 8 this morning", "yesterday evening"), set "at" to that time as YYYY-MM-DDTHH:MM in his time zone (${tz}), or ISO 8601 with an offset.
- Never invent, pad or reconstruct entries. If you are unsure what he meant, ask him.
- After saving, tell him briefly that it is saved, with the day and time.

Reading
- This link reads only the last ${AGENT_READ_DAYS} days, so a leaked link exposes a month at most. Older entries stay in his diary and he reads them in his browser; if he asks about one, tell him that instead of guessing.
- "What did I write about X?": search_entries with a word or short phrase (try a synonym if nothing comes back), then quote the matches with their day and time.
- "What did I do on Tuesday / last week?": read_entries with from/to days. list_days shows which days have entries.
- Quote his words exactly. Say plainly when nothing matches; never fill the gap.

Deleting
- delete_entry is permanent and reaches only the last ${AGENT_READ_DAYS} days. Only when he asks: show him the entry (day, time, text) and get his yes first.

Photos
- add_entry takes up to ${DIARY_PHOTOS_PER_ENTRY} photos with an entry; "text" may be left out when he sends only photos.
- Prefer a link: {"url": "https://…"} for a photo at a public https address, up to 25 MB; the diary downloads it.
- Without a link, upload the image bytes first (JPEG, PNG, WebP, GIF or HEIC, at most 4 MB; shrink it first if you can): ${upload}
  It answers {"photo": "<id>"}; pass {"upload": "<id>"} to add_entry within an hour.
- Photos keep their location, time and camera details. Only the owner sees them: reads tell you how many photos an entry has, never the photos.

Audio (voice notes)
- add_entry takes up to ${DIARY_AUDIO_PER_ENTRY} audio files with an entry, in "audio"; "text" may be left out when he sends only audio.
- Send the original file exactly as you received it: never a transcript, summary or description in its place or in "text", and never convert it. If you cannot pass the file itself, tell him so instead of writing down what was said.
- Accepted: Ogg Opus, MP3, M4A or MP4 with AAC, WAV, WebM with Opus, or FLAC. WhatsApp voice notes are Ogg Opus. A video file is kept whole and played as sound.
- Prefer a link: {"url": "https://…"} for a file at a public https address, up to 25 MB; the diary downloads it.
- Without a link, upload the file's bytes first (at most 4 MB; any audio type or application/octet-stream as Content-Type, the bytes decide): ${audioUpload}
  It answers {"audio": "<id>"}; pass {"upload": "<id>"} in "audio" to add_entry within an hour.
- Only the owner can listen: reads tell you how many audio files an entry has, never the audio.

Video
- add_entry takes ${DIARY_VIDEO_PER_ENTRY} video with an entry, in "video"; "text" may be left out when he sends only a video.
- Send the original file as a link: {"url": "https://…"} for a video at a public https address, up to 25 MB; the diary downloads it. There is no video upload. Never a description of the video instead.
- Accepted: MP4 with AAC sound or WebM with Opus sound. A video without sound is refused.
- A video passed in "audio" is still kept whole and played as sound; pass it in "video" so he can watch it.
- Only the owner can watch: reads tell you an entry has a video, never the video.

The link stops working after ${AGENT_IDLE_DAYS} days without use. If it ever answers that it expired, tell him he has to connect you again.

Without MCP: ${endpoint} with a JSON-RPC 2.0 body and Content-Type: application/json. "initialize" is optional; "tools/list" describes every tool. Example:
curl -s '${target}'${auth} -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"add_entry","arguments":{"text":"Walked to the lake. Cold and bright."}}}'
A GET returns these instructions.`;
}

// --- tools ----------------------------------------------------------------------

type ToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: true;
};

/** A tool-level failure: the model reads it and can correct its call. */
function toolError(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/** The JSON Schema for a tool's arguments, with a description per property. */
function inputSchema(schema: z.ZodType, describe: Record<string, string>) {
  const json = z.toJSONSchema(schema, { io: 'input' });
  delete json.$schema;
  const properties = json.properties ?? {};
  for (const [name, description] of Object.entries(describe)) {
    const prop = properties[name];
    if (typeof prop === 'object') prop.description = description;
  }
  return json;
}

const DAY_ARG = 'A day, YYYY-MM-DD, inclusive, in the diary time zone.';

const TOOL_SCHEMAS = {
  add_entry: inputSchema(diaryAddEntryArgsSchema, {
    text: "The entry, in the owner's own words, first person. May be left out when photos, audio or video are given. Never a transcript of an audio file.",
    at: 'When it happened, if he said so: YYYY-MM-DDTHH:MM in the diary time zone, or ISO 8601 with Z or an offset. Leave out for now.',
    photos: `Up to ${DIARY_PHOTOS_PER_ENTRY} photos, each {"url": "https://…"} (preferred; a public https link, up to 25 MB) or {"upload": "<id>"} (from the upload endpoint, up to 4 MB).`,
    audio: `Up to ${DIARY_AUDIO_PER_ENTRY} audio files (voice notes), each the original file: {"url": "https://…"} (preferred; a public https link, up to 25 MB) or {"upload": "<id>"} (from the audio upload endpoint, up to 4 MB). Never a transcript instead.`,
    video:
      'One video, the original file: {"url": "https://…"}, a public https link, up to 25 MB; MP4 with AAC sound or WebM with Opus sound. Never a description instead.',
  }),
  read_entries: inputSchema(diaryReadEntriesArgsSchema, {
    from: `${DAY_ARG} Default: 6 days before "to".`,
    to: `${DAY_ARG} Default: today.`,
    limit: 'Most entries to return. Default 200.',
  }),
  list_days: inputSchema(diaryListDaysArgsSchema, {
    from: `${DAY_ARG} Default: ${AGENT_READ_DAYS} days ago, the furthest back this link reads.`,
    to: `${DAY_ARG} Default: today.`,
  }),
  search_entries: inputSchema(diarySearchArgsSchema, {
    query: 'A word or short phrase; case-insensitive.',
    limit: 'Most entries to return. Default 20.',
  }),
  delete_entry: inputSchema(diaryDeleteEntryArgsSchema, {
    id: 'The id read_entries or search_entries showed for the entry.',
  }),
};

type ToolName = keyof typeof TOOL_SCHEMAS;

function toolList(tz: string) {
  const tools: Record<
    ToolName,
    { title: string; description: string; annotations: Record<string, boolean> }
  > = {
    add_entry: {
      title: 'Add a diary entry',
      description: `Save one diary entry in the owner's own words: first person, his wording, light cleanup only, nothing added or summarised. One call per separate thought. Set "at" when he says when it happened (YYYY-MM-DDTHH:MM in ${tz}, or with an offset); leave it out for now. At most 5 minutes in the future; any earlier date works, but this link cannot read back entries older than ${AGENT_READ_DAYS} days. Optional "photos" (at most ${DIARY_PHOTOS_PER_ENTRY}): a public https link (preferred, up to 25 MB) or an upload id (up to 4 MB); "text" may then be left out. Photos keep their location and details and only the owner sees them. Optional "audio" (at most ${DIARY_AUDIO_PER_ENTRY}): the original audio files, voice notes included, passed the same two ways; never a transcript in their place, and only the owner can listen. Optional "video" (at most ${DIARY_VIDEO_PER_ENTRY}): the original video file as a public https link, up to 25 MB, MP4 with AAC sound or WebM with Opus sound; never a description in its place, and only the owner can watch. Returns the entry's id, day and time.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    read_entries: {
      title: 'Read diary entries',
      description: `Read entries from the last ${AGENT_READ_DAYS} days, day by day, oldest first: each with day, time (${tz}), id and text. "from"/"to" are inclusive days, YYYY-MM-DD; the default is the last 7 days through today. Anything older than ${AGENT_READ_DAYS} days is never returned. Use it for "what did I do on …" questions and quote the text exactly.`,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    list_days: {
      title: 'List diary days',
      description: `Which days (in ${tz}) of the last ${AGENT_READ_DAYS} days have entries and how many, oldest first. Optional inclusive "from"/"to" days. Use it to see what exists before reading.`,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    search_entries: {
      title: 'Search the diary',
      description: `Find entries from the last ${AGENT_READ_DAYS} days containing a word or phrase, case-insensitive, newest first, each with day, time (${tz}), id and text. Use it for "what did I write about …", then quote the matches with their day and time. Default 20 results, at most 100.`,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    delete_entry: {
      title: 'Delete a diary entry',
      description: `Permanently delete one entry from the last ${AGENT_READ_DAYS} days by id. Cannot be undone. Only when the owner asks, after showing him the entry (day, time, text) and getting his yes. At most ${DELETES_PER_DAY} deletes a day.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
  };
  return Object.entries(tools).map(([name, tool]) => ({
    name,
    ...tool,
    inputSchema: TOOL_SCHEMAS[name as ToolName],
  }));
}

/** The earliest instant an entry may carry. */
const EARLIEST = Date.UTC(2000, 0, 1);
/** How far ahead of now an entry may be dated: clock skew, not plans. */
const FUTURE_SLACK_MS = 5 * 60_000;

type OpenedEntry =
  | {
      id: string;
      day: string;
      time: string;
      at: string;
      via: string;
      text: string;
      /** How many photos the entry has; never the photos. */
      photos: number;
      /** How many audio files the entry has; never the audio. */
      audio: number;
      /** How many videos the entry has; never the video. */
      video: number;
    }
  | { id: string; day: string; time: string; unreadable: true };

async function openEntry(ctx: AgentContext, entry: ListedEntry): Promise<OpenedEntry> {
  const day = dayIn(entry.a, ctx.tz);
  const time = formatTime(entry.a, ctx.tz);
  try {
    const plain = diaryEntryPlainSchema.safeParse(
      JSON.parse(await open(ctx.key, entry, entryAad(entry.id)))
    );
    if (plain.success) {
      const { text, via, photos, audio, video } = plain.data;
      return {
        id: entry.id,
        day,
        time,
        at: isoIn(entry.a, ctx.tz),
        via,
        text,
        photos: photos?.length ?? 0,
        audio: audio?.length ?? 0,
        video: video?.length ?? 0,
      };
    }
  } catch {
    // Wrong key, tampered ciphertext or bad JSON: reported, never thrown.
  }
  return { id: entry.id, day, time, unreadable: true };
}

/**
 * Entry text one tool result carries at most. Results are sent twice (text
 * and structured) and JSON can escape a character to 6 bytes; this keeps
 * the worst case well under the platform's response size limit.
 */
const OUTPUT_TEXT_MAX = 250_000;

/** The longest prefix of `entries` whose text fits OUTPUT_TEXT_MAX; never empty when `entries` isn't. */
function withinBudget(entries: OpenedEntry[]): OpenedEntry[] {
  let total = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    total += 'text' in entry ? entry.text.length : 0;
    if (total > OUTPUT_TEXT_MAX && i > 0) return entries.slice(0, i);
  }
  return entries;
}

/** Entries as an LLM reads them: a heading per day, then time, id, via and text. */
function renderEntries(entries: OpenedEntry[]): string {
  const lines: string[] = [];
  let day = '';
  for (const e of entries) {
    if (e.day !== day) {
      day = e.day;
      lines.push('', `${formatDay(day)} (${day})`);
    }
    if ('unreadable' in e) {
      lines.push(`- ${e.time} · id ${e.id} · could not be decrypted`);
    } else {
      const files = fileCounts(e.photos, e.audio, e.video).join(', ');
      lines.push(`- ${e.time} · id ${e.id} · via ${e.via}${files && ` (${files})`}`);
      if (e.text) lines.push(...e.text.split('\n').map((line) => `  ${line}`));
    }
  }
  return lines.join('\n').trim();
}

function shiftDay(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** "1 photo", "2 audio files", "1 video": each count that is not zero, in that order. */
function fileCounts(photos: number, audio: number, video: number): string[] {
  const counts: string[] = [];
  if (photos) counts.push(`${photos} photo${photos === 1 ? '' : 's'}`);
  if (audio) counts.push(`${audio} audio file${audio === 1 ? '' : 's'}`);
  if (video) counts.push(`${video} video${video === 1 ? '' : 's'}`);
  return counts;
}

/** How refusals name each kind of file, as many. */
const KIND_PLURAL = { photo: 'photos', audio: 'audio', video: 'video' } as const;

/** Why savePhoto refused a linked file, as add_entry tells the agent. */
function saveRefused(
  kind: FileKind,
  why: 'full' | 'budget' | 'uninitialized' | 'storage'
): string {
  switch (why) {
    case 'full':
      return `The diary has no room for more ${KIND_PLURAL[kind]}.`;
    case 'budget':
      return 'This connection has stored 1 GiB of photos, audio and video in the last 24 hours. Try again tomorrow.';
    case 'uninitialized':
      return 'The diary is not set up.';
    case 'storage':
      return 'The diary could not store the file right now. Try again in a few minutes.';
  }
}

type FileArgs = NonNullable<z.output<typeof diaryAddEntryArgsSchema>['photos']>;
type StoredFile = {
  bytes: Uint8Array<ArrayBuffer>;
  t: DiaryPhotoType | DiaryAudioType | DiaryVideoType;
  w: number;
  h: number;
  /** Marks a video, sealed under videoAad. */
  k?: 'v';
};

/**
 * How an entry lists a stored file: an audio file by id and type, a photo
 * with its size too, a linked video as its one part.
 */
function refOf(
  id: string,
  file: Omit<StoredFile, 'bytes'>
): DiaryPhotoRef | DiaryAudioRef | DiaryVideoRef {
  if (file.k === 'v' && (file.t === 'video/mp4' || file.t === 'video/webm')) {
    // Its length and picture size are not known here.
    return { t: file.t, parts: [id], ms: 0, w: 0, h: 0 };
  }
  return isAudioType(file.t)
    ? { id, t: file.t }
    : { id, t: file.t, w: file.w, h: file.h };
}

/** The file at a link, ready to store (a photo processed, audio and video as is), or why not. */
async function download(kind: FileKind, url: string): Promise<StoredFile | string> {
  if (kind === 'audio') {
    const got = await fetchAudio(url);
    return got.ok ? { bytes: got.bytes, t: got.t, w: 0, h: 0 } : got.reason;
  }
  if (kind === 'video') {
    const got = await fetchVideo(url);
    return got.ok ? { bytes: got.bytes, t: got.t, w: 0, h: 0, k: 'v' } : got.reason;
  }
  const got = await fetchPhoto(url);
  if (!got.ok) return got.reason;
  const processed = await processPhoto(got.bytes);
  return processed.ok ? processed.photo : processed.reason;
}

/**
 * The photos, audio files or video of an add_entry call, stored and ready to
 * attach, or why not. Uploads must be pending and of this kind. The id of
 * every file stored here from a link is pushed to `linked`, so the caller
 * can discard them when the entry is not saved.
 */
async function entryFiles(
  ctx: AgentContext,
  storage: PhotoStorage,
  kind: 'photo',
  asked: FileArgs,
  linked: string[]
): Promise<DiaryPhotoRef[] | string>;
async function entryFiles(
  ctx: AgentContext,
  storage: PhotoStorage,
  kind: 'audio',
  asked: FileArgs,
  linked: string[]
): Promise<DiaryAudioRef[] | string>;
async function entryFiles(
  ctx: AgentContext,
  storage: PhotoStorage,
  kind: 'video',
  asked: FileArgs,
  linked: string[]
): Promise<DiaryVideoRef[] | string>;
async function entryFiles(
  ctx: AgentContext,
  storage: PhotoStorage,
  kind: FileKind,
  asked: FileArgs,
  linked: string[]
): Promise<(DiaryPhotoRef | DiaryAudioRef | DiaryVideoRef)[] | string> {
  const label = { photo: 'Photo', audio: 'Audio', video: 'Video' }[kind];
  const refs: (DiaryPhotoRef | DiaryAudioRef | DiaryVideoRef)[] = [];
  // Uploads first: they cost one lookup each, a link costs a download. The
  // schema lets no upload into "video".
  for (const [i, file] of asked.entries()) {
    if (!('upload' in file)) continue;
    const record = await pendingPhoto(file.upload);
    // A video part (the owner's recording) is never an agent's upload.
    if (!record || record.k === 'v') {
      return `${label} ${i + 1}: no upload ${file.upload} is waiting (unknown, already used, or older than an hour). Upload it again.`;
    }
    if (isAudioType(record.t) !== (kind === 'audio')) {
      return kind === 'audio'
        ? `Audio ${i + 1}: upload ${file.upload} is a photo; pass it in "photos".`
        : `Photo ${i + 1}: upload ${file.upload} is an audio file; pass it in "audio".`;
    }
    refs[i] = refOf(file.upload, record);
  }
  const links = [...asked.entries()].flatMap(([i, file]) =>
    'url' in file ? [{ i, url: file.url }] : []
  );
  for (let n = 0; n < links.length; n++) {
    if (fileLimit && !(await limitStrict(fileLimit, ctx.id))) {
      return `Too many files: at most ${FILES_PER_HOUR} photos, audio files and videos an hour. Try again later.`;
    }
  }
  // Settled, not raced: every file a link stored is in `linked` before this
  // returns or throws, so none is left pending behind a refusal.
  const fetched = await Promise.allSettled(
    links.map(async ({ i, url }) => {
      const file = await download(kind, url);
      if (typeof file === 'string') return `${label} ${i + 1}: ${file}.`;
      const saved = await savePhoto(storage, ctx.key, file, ctx.id);
      if (!saved.ok) return saveRefused(kind, saved.why);
      linked.push(saved.ref.id);
      refs[i] = refOf(saved.ref.id, { ...saved.ref, k: file.k });
      return null;
    })
  );
  for (const result of fetched) {
    if (result.status === 'rejected') throw result.reason;
  }
  for (const result of fetched) {
    if (result.status === 'fulfilled' && result.value !== null) return result.value;
  }
  return refs;
}

async function addEntryTool(
  ctx: AgentContext,
  args: z.output<typeof diaryAddEntryArgsSchema>
): Promise<ToolResult> {
  const now = Date.now();
  let ms = now;
  if (args.at) {
    ms = /(?:Z|[+-]\d{2}:\d{2})$/.test(args.at)
      ? Date.parse(args.at)
      : wallToMs(args.at.replace(/\.\d+$/, ''), ctx.tz);
    if (!Number.isFinite(ms)) return toolError('"at" is not a valid time.');
    if (ms > now + FUTURE_SLACK_MS) {
      return toolError(
        `"at" is in the future. It is now ${isoIn(now, ctx.tz)}; an entry is about something that already happened.`
      );
    }
    if (ms < EARLIEST) return toolError('"at" is before 2000; check the year.');
  }
  if (addLimit && !(await limitStrict(addLimit, ctx.id))) {
    return toolError(
      `Too many entries: at most ${ADDS_PER_HOUR} an hour. Try again later.`
    );
  }

  let storage: PhotoStorage | null = null;
  if (args.photos || args.audio || args.video) {
    storage = photoStorage();
    if (!storage) {
      const kind = args.photos ? 'photos' : args.audio ? 'audio' : 'video';
      return toolError(`This diary cannot store ${kind} right now; nothing was saved.`);
    }
  }
  // Files this call stores from links: discarded unless the entry is saved,
  // so a refusal leaves nothing that counts against the owner.
  const linked: string[] = [];
  let result: ToolResult | undefined;
  try {
    result = await saveEntry(ctx, args, ms, storage, linked);
    return result;
  } finally {
    if (storage && linked.length > 0 && (!result || result.isError)) {
      await discardPending(storage, linked, ctx.id);
    }
  }
}

/** add_entry once its time is settled: files first, then the entry that claims them. */
async function saveEntry(
  ctx: AgentContext,
  args: z.output<typeof diaryAddEntryArgsSchema>,
  ms: number,
  storage: PhotoStorage | null,
  linked: string[]
): Promise<ToolResult> {
  let photos: DiaryPhotoRef[] = [];
  let audio: DiaryAudioRef[] = [];
  let video: DiaryVideoRef[] = [];
  if (storage && args.photos) {
    const got = await entryFiles(ctx, storage, 'photo', args.photos, linked);
    if (typeof got === 'string') return toolError(`${got} Nothing was saved.`);
    photos = got;
  }
  if (storage && args.audio) {
    const got = await entryFiles(ctx, storage, 'audio', args.audio, linked);
    if (typeof got === 'string') return toolError(`${got} Nothing was saved.`);
    audio = got;
  }
  if (storage && args.video) {
    const got = await entryFiles(ctx, storage, 'video', args.video, linked);
    if (typeof got === 'string') return toolError(`${got} Nothing was saved.`);
    video = got;
  }

  const id = newEntryId();
  const plain = {
    v: 1,
    text: args.text ?? '',
    at: isoIn(ms, ctx.tz),
    via: ctx.label,
    ...(photos.length > 0 && { photos }),
    ...(audio.length > 0 && { audio }),
    ...(video.length > 0 && { video }),
  };
  const result = await addEntry(
    id,
    ms,
    await seal(ctx.key, JSON.stringify(plain), entryAad(id)),
    [...[...photos, ...audio].map((file) => file.id), ...video.flatMap((v) => v.parts)]
  );
  if (result === 'too-long') {
    return toolError(
      'The entry is too long once encrypted (unusual control characters count six times); nothing was saved. Split it or remove them.'
    );
  }
  if (result === 'busy') {
    return toolError(
      'Another entry already holds every millisecond near that time; nothing was saved. Use a slightly different "at".'
    );
  }
  if (result === 'full') return toolError('The diary is full; nothing was saved.');
  if (result === 'photo-gone') {
    return toolError(
      'An uploaded photo or audio file was used by another entry or expired meanwhile; nothing was saved. Upload it again.'
    );
  }
  if (result === 'uninitialized')
    return toolError('The diary is not set up; nothing was saved.');
  if (result === 'exists') return toolError('Nothing was saved; try again.');

  const day = dayIn(ms, ctx.tz);
  const time = formatTime(ms, ctx.tz);
  const unreadable =
    ms < readFloor()
      ? ` It is older than ${AGENT_READ_DAYS} days, so this link cannot read it back.`
      : '';
  const files = fileCounts(photos.length, audio.length, video.length).join(' and ');
  return {
    content: [
      {
        type: 'text',
        text: `Saved for ${formatDay(day)} at ${time}${files && ` with ${files}`} (id ${id}).${unreadable}`,
      },
    ],
    structuredContent: {
      id,
      day,
      time,
      at: plain.at,
      photos: photos.length,
      audio: audio.length,
      video: video.length,
    },
  };
}

/** The earliest instant an agent may read or delete: AGENT_READ_DAYS ago. */
const readFloor = () => Date.now() - AGENT_READ_DAYS * DAY_MS;

/** Said when part of an asked range is older than the window. */
const CLIPPED = `This link can only read the last ${AGENT_READ_DAYS} days; nothing older is shown.`;

/** A range wholly older than the window: a plain answer, not an error to retry. */
function olderThanWindow(ctx: AgentContext, floor: number): string {
  return `This link can only read the last ${AGENT_READ_DAYS} days (since ${formatDay(dayIn(floor, ctx.tz))}), and that range is older. Older entries are still in the diary; the owner can read them in his browser.`;
}

async function readEntriesTool(
  ctx: AgentContext,
  args: z.output<typeof diaryReadEntriesArgsSchema>
): Promise<ToolResult> {
  const to = args.to ?? dayIn(Date.now(), ctx.tz);
  const from = args.from ?? shiftDay(to, -6);
  if (from > to) return toolError('"from" is after "to".');
  const limit = args.limit ?? 200;
  const floor = readFloor();
  const start = dayBounds(from, ctx.tz)[0];
  const end = dayBounds(to, ctx.tz)[1];
  if (end <= floor) {
    return {
      content: [{ type: 'text', text: olderThanWindow(ctx, floor) }],
      structuredContent: { from, to, timeZone: ctx.tz, entries: [], more: false },
    };
  }
  const listed = await entriesBetween(Math.max(start, floor), end, limit + 1);
  const opened = await Promise.all(listed.slice(0, limit).map((e) => openEntry(ctx, e)));
  const entries = withinBudget(opened);
  const more = listed.length > entries.length;
  const range = from === to ? from : `${from} to ${to}`;
  const clipped = start < floor;
  const text =
    entries.length === 0
      ? `No entries for ${range} (${ctx.tz}).${clipped ? ` ${CLIPPED}` : ''}`
      : `${entries.length} entries for ${range} (${ctx.tz}), oldest first:\n${renderEntries(entries)}${more ? '\n\nThere are more in this range: read a shorter range.' : ''}${clipped ? `\n\n${CLIPPED}` : ''}`;
  return {
    content: [{ type: 'text', text }],
    structuredContent: { from, to, timeZone: ctx.tz, entries, more },
  };
}

async function listDaysTool(
  ctx: AgentContext,
  args: z.output<typeof diaryListDaysArgsSchema>
): Promise<ToolResult> {
  const to = args.to ?? dayIn(Date.now(), ctx.tz);
  if (args.from && args.from > to) return toolError('"from" is after "to".');
  const floor = readFloor();
  const end = dayBounds(to, ctx.tz)[1];
  if (end <= floor) {
    return {
      content: [{ type: 'text', text: olderThanWindow(ctx, floor) }],
      structuredContent: { timeZone: ctx.tz, days: [] },
    };
  }
  const asked = args.from ? dayBounds(args.from, ctx.tz)[0] : floor;
  const instants = await instantsBetween(Math.max(asked, floor), end);
  const counts = new Map<string, number>();
  for (const ms of instants) {
    const day = dayIn(ms, ctx.tz);
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  const days = [...counts].map(([day, entries]) => ({ day, entries }));
  const clipped = asked < floor;
  const text =
    days.length === 0
      ? `No entries in that range.${clipped ? ` ${CLIPPED}` : ''}`
      : `${instants.length} entries on ${days.length} days (${ctx.tz}):\n${days
          .map((d) => `- ${d.day} (${formatDay(d.day)}): ${d.entries}`)
          .join('\n')}${clipped ? `\n\n${CLIPPED}` : ''}`;
  return {
    content: [{ type: 'text', text }],
    structuredContent: { timeZone: ctx.tz, days },
  };
}

/** Entries opened per round while searching, newest first. */
const SEARCH_BATCH = 100;

/**
 * Searches the window alone, a timeline page at a time, newest first: an
 * entry older than AGENT_READ_DAYS is never fetched, let alone decrypted.
 */
async function searchTool(
  ctx: AgentContext,
  args: z.output<typeof diarySearchArgsSchema>
): Promise<ToolResult> {
  const limit = args.limit ?? 20;
  const query = args.query.toLowerCase();
  const since = readFloor();
  const found: OpenedEntry[] = [];
  let unreadable = 0;
  let truncated = false;
  let before: number | undefined;
  do {
    const page = await listTimeline({ before, since, limit: SEARCH_BATCH });
    for (const e of await Promise.all(
      page.entries.map((entry) => openEntry(ctx, entry))
    )) {
      if ('unreadable' in e) unreadable++;
      else if (e.text.toLowerCase().includes(query) && found.length < limit)
        found.push(e);
    }
    const fit = withinBudget(found).length;
    if (fit < found.length) {
      found.length = fit;
      truncated = true;
    }
    before = page.next ?? undefined;
  } while (before !== undefined && found.length < limit && !truncated);
  const skipped = unreadable
    ? `\n(${unreadable} entries could not be decrypted and were skipped.)`
    : '';
  const cut = truncated
    ? '\n(More entries match than fit in one answer; search for something more specific.)'
    : '';
  const window = `in the last ${AGENT_READ_DAYS} days`;
  const text =
    found.length === 0
      ? `No entries ${window} contain "${args.query}".${skipped}`
      : `${found.length} entries ${window} contain "${args.query}", newest first:\n${renderEntries(found)}${cut}${skipped}`;
  return {
    content: [{ type: 'text', text }],
    structuredContent: { timeZone: ctx.tz, entries: found },
  };
}

async function deleteTool(
  ctx: AgentContext,
  args: z.output<typeof diaryDeleteEntryArgsSchema>
): Promise<ToolResult> {
  if (deleteLimit && !(await limitStrict(deleteLimit, ctx.id))) {
    return toolError(
      `Too many deletes: at most ${DELETES_PER_DAY} a day. Nothing was deleted.`
    );
  }
  // An entry older than the window answers as one that never existed.
  const at = await entryInstant(args.id);
  if (at === null || at < readFloor() || !(await deleteEntry(args.id))) {
    return toolError(
      `No entry in the last ${AGENT_READ_DAYS} days has the id ${args.id}.`
    );
  }
  return {
    content: [{ type: 'text', text: `Deleted entry ${args.id}.` }],
    structuredContent: { id: args.id, deleted: true },
  };
}

/** Arguments that failed their schema: paths and messages, never the values. */
function badArguments(error: z.ZodError): ToolResult {
  const issues = error.issues.map(
    (i) => `${i.path.join('.') || 'arguments'}: ${i.message}`
  );
  return toolError(`Invalid arguments. ${issues.join('; ')}`);
}

/** Runs a tool; null for a name no tool has. */
async function callTool(
  ctx: AgentContext,
  name: string,
  args: unknown
): Promise<ToolResult | null> {
  switch (name) {
    case 'add_entry': {
      const p = diaryAddEntryArgsSchema.safeParse(args);
      return p.success ? addEntryTool(ctx, p.data) : badArguments(p.error);
    }
    case 'read_entries': {
      const p = diaryReadEntriesArgsSchema.safeParse(args);
      return p.success ? readEntriesTool(ctx, p.data) : badArguments(p.error);
    }
    case 'list_days': {
      const p = diaryListDaysArgsSchema.safeParse(args);
      return p.success ? listDaysTool(ctx, p.data) : badArguments(p.error);
    }
    case 'search_entries': {
      const p = diarySearchArgsSchema.safeParse(args);
      return p.success ? searchTool(ctx, p.data) : badArguments(p.error);
    }
    case 'delete_entry': {
      const p = diaryDeleteEntryArgsSchema.safeParse(args);
      return p.success ? deleteTool(ctx, p.data) : badArguments(p.error);
    }
    default:
      return null;
  }
}

// --- protocol -------------------------------------------------------------------

/** The stateless revision: no handshake, the version on every request. */
const STATELESS = '2026-07-28';
/** Handshake revisions, newest first; `initialize` answers with one of these. */
const HANDSHAKE = ['2025-11-25', '2025-06-18', '2025-03-26'];
const SUPPORTED = [STATELESS, ...HANDSHAKE];
const SERVER_INFO = { name: 'diary', title: 'Private diary', version: '2.0.0' };
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER = 'io.modelcontextprotocol/serverInfo';
/** How long a client may cache tools/list and server/discover. */
const LIST_TTL_MS = 3_600_000;

type RequestId = string | number;
type Rpc = { status: number; body: unknown };

function rpcError(
  id: RequestId | null,
  code: number,
  message: string,
  status: number,
  data?: unknown
): Rpc {
  return { status, body: { jsonrpc: '2.0', id, error: { code, message, data } } };
}

/** An `Mcp-Name` header value, Base64 sentinel decoded. */
function headerName(value: string | null): string | null {
  const encoded = value && /^=\?base64\?(.*)\?=$/.exec(value);
  return encoded ? Buffer.from(encoded[1], 'base64').toString('utf8') : value;
}

/** One JSON-RPC request, answered: version rules first, then the method. */
async function answer(
  req: NextRequest,
  ctx: AgentContext,
  via: TokenIn,
  id: RequestId,
  method: string,
  params: Record<string, unknown>
): Promise<Rpc> {
  const parsedMeta = mcpRequestMetaSchema.safeParse(params._meta);
  if (!parsedMeta.success) return rpcError(id, -32602, 'Invalid _meta', 400);
  const meta = parsedMeta.data;
  const metaVersion = meta[META_VERSION];
  const headerVersion = req.headers.get('mcp-protocol-version') ?? undefined;
  const instructions = agentInstructions(ctx.tz, via);

  if (method === 'initialize') {
    const asked = params.protocolVersion;
    const protocolVersion =
      typeof asked === 'string' && HANDSHAKE.includes(asked) ? asked : HANDSHAKE[0];
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions,
        },
      },
    };
  }

  // A request with neither predates the version header: 2025-03-26.
  const version = metaVersion ?? headerVersion ?? '2025-03-26';
  if (!SUPPORTED.includes(version)) {
    return rpcError(id, -32022, 'Unsupported protocol version', 400, {
      supported: SUPPORTED,
      requested: version,
    });
  }
  if (metaVersion !== undefined && headerVersion !== metaVersion) {
    return rpcError(id, -32020, 'Header mismatch: MCP-Protocol-Version', 400);
  }
  const stateless = version === STATELESS;
  if (stateless) {
    if (metaVersion === undefined) {
      return rpcError(id, -32602, `Missing _meta ${META_VERSION}`, 400);
    }
    if (!meta[META_CAPABILITIES]) {
      return rpcError(id, -32602, `Missing _meta ${META_CAPABILITIES}`, 400);
    }
    if (req.headers.get('mcp-method') !== method) {
      return rpcError(id, -32020, 'Header mismatch: Mcp-Method', 400);
    }
    if (
      method === 'tools/call' &&
      headerName(req.headers.get('mcp-name')) !== params.name
    ) {
      return rpcError(id, -32020, 'Header mismatch: Mcp-Name', 400);
    }
  }

  let result: Record<string, unknown>;
  if (method === 'tools/list') {
    result = { tools: toolList(ctx.tz) };
    if (stateless) Object.assign(result, { ttlMs: LIST_TTL_MS, cacheScope: 'private' });
  } else if (method === 'tools/call') {
    const call = mcpToolCallParamsSchema.safeParse(params);
    const ran = call.success
      ? await callTool(ctx, call.data.name, call.data.arguments)
      : null;
    if (!ran) return rpcError(id, -32602, 'Unknown tool', stateless ? 400 : 200);
    result = ran;
  } else if (method === 'ping' && !stateless) {
    result = {};
  } else if (method === 'server/discover' && stateless) {
    result = {
      supportedVersions: SUPPORTED,
      capabilities: { tools: { listChanged: false } },
      instructions,
      ttlMs: LIST_TTL_MS,
      cacheScope: 'private',
    };
  } else {
    return rpcError(id, -32601, 'Method not found', stateless ? 404 : 200);
  }
  if (stateless) {
    Object.assign(result, {
      resultType: 'complete',
      _meta: { [META_SERVER]: SERVER_INFO },
    });
  }
  return { status: 200, body: { jsonrpc: '2.0', id, result } };
}

// --- HTTP -----------------------------------------------------------------------

const NOT_FOUND = () => diaryError(404, 'not found');

const TEXT_HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'no-store',
};

/** What an expired link answers: as a JSON-RPC error to a POST, plain text to a GET. */
const EXPIRED = `This diary link expired after ${AGENT_IDLE_DAYS} days unused. Ask the owner to connect you again from the diary; this link will not work again.`;

/** The body a request carries: a JSON-RPC message, a photo's or audio file's bytes, or none (GET). */
type BodyKind = 'json' | UploadKind | null;

/**
 * An upload's content type: any image for a photo; any audio or video type
 * or Ogg for audio; raw bytes for either. The bytes themselves decide.
 */
function isUploadType(req: NextRequest, kind: UploadKind): boolean {
  const essence = (req.headers.get('content-type') ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (essence === 'application/octet-stream') return true;
  return kind === 'photo'
    ? essence.startsWith('image/')
    : essence.startsWith('audio/') ||
        essence.startsWith('video/') ||
        essence === 'application/ogg';
}

/** The most bytes each kind of body may carry. */
const BODY_MAX = {
  json: DIARY_AGENT_BODY_MAX,
  photo: DIARY_PHOTO_UPLOAD_MAX,
  audio: DIARY_AUDIO_UPLOAD_MAX,
} as const;

/**
 * The checks every method runs, in order: diary host (404), Origin (403; an
 * agent sends none), the per-IP bucket (429) before any lookup, the token's
 * shape (404), the body's type and declared length on POST (415/413), the token
 * itself (404, or 410 once it went AGENT_IDLE_DAYS unused), the
 * per-connection bucket (429).
 */
async function admit(
  req: NextRequest,
  token: string | null,
  body: BodyKind
): Promise<{ ctx: AgentContext } | { response: NextResponse }> {
  const offHost = requireDiaryHost(req);
  if (offHost) return { response: offHost };
  if (!checkDiaryOrigin(req, { allowAbsent: true })) {
    return { response: diaryError(403, 'bad origin') };
  }
  try {
    if (!(await limitByIP(ipLimit, req))) {
      return { response: diaryError(429, 'too many requests') };
    }
    if (token === null || !diaryAgentTokenSchema.safeParse(token).success) {
      return { response: NOT_FOUND() };
    }
    if (body === 'json' && !isJsonRequest(req)) {
      return { response: diaryError(415, 'expected application/json') };
    }
    if ((body === 'photo' || body === 'audio') && !isUploadType(req, body)) {
      return {
        response: diaryError(
          415,
          body === 'photo' ? 'expected an image' : 'expected an audio file'
        ),
      };
    }
    if (body) {
      // Unlike the browser routes, a missing length is allowed: some agent
      // HTTP clients send chunked bodies. Each handler measures what it
      // reads, and the platform caps a request body at 4.5 MB.
      const max = BODY_MAX[body];
      const length = req.headers.get('content-length');
      if (length !== null && !(/^\d+$/.test(length) && Number(length) <= max)) {
        return { response: diaryError(413, 'too large') };
      }
    }
    const ctx = await authenticateAgent(token);
    if (ctx === 'expired') {
      return {
        response:
          body === 'json'
            ? diaryJson(
                { jsonrpc: '2.0', id: null, error: { code: -32001, message: EXPIRED } },
                410
              )
            : body
              ? diaryJson({ error: EXPIRED }, 410)
              : new NextResponse(EXPIRED, { status: 410, headers: TEXT_HEADERS }),
      };
    }
    if (!ctx) return { response: NOT_FOUND() };
    if (agentLimit && !(await limitStrict(agentLimit, ctx.id))) {
      return { response: diaryError(429, 'too many requests') };
    }
    return { ctx };
  } catch (err) {
    return { response: diaryUnavailable(err) };
  }
}

/** The token from `Authorization: Bearer <id>.<secret>`, or null. */
export function bearerToken(req: NextRequest): string | null {
  return /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1] ?? null;
}

/** POST: one JSON-RPC message, answered with JSON (202 for a notification). */
export async function agentPost(
  req: NextRequest,
  token: string | null,
  via: TokenIn
): Promise<NextResponse> {
  const admitted = await admit(req, token, 'json');
  if ('response' in admitted) return admitted.response;

  const text = await req.text();
  if (Buffer.byteLength(text) > DIARY_AGENT_BODY_MAX) return diaryError(413, 'too large');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    const { status, body } = rpcError(null, -32700, 'Parse error', 400);
    return diaryJson(body, status);
  }
  const message = jsonRpcMessageSchema.safeParse(raw);
  if (!message.success) {
    const why = Array.isArray(raw) ? 'Batches are not supported' : 'Invalid request';
    const { status, body } = rpcError(null, -32600, why, 400);
    return diaryJson(body, status);
  }
  const { id, method, params = {} } = message.data;
  if (id === undefined) {
    return new NextResponse(null, {
      status: 202,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  try {
    const { status, body } = await answer(req, admitted.ctx, via, id, method, params);
    return diaryJson(body, status);
  } catch (err) {
    return diaryUnavailable(err);
  }
}

/** GET: the instructions as plain text. There is no event stream to open. */
export async function agentGet(
  req: NextRequest,
  token: string | null,
  via: TokenIn
): Promise<NextResponse> {
  const admitted = await admit(req, token, null);
  if ('response' in admitted) return admitted.response;
  const accepts = (req.headers.get('accept') ?? '')
    .split(',')
    .map((type) => type.split(';')[0].trim().toLowerCase())
    .filter(Boolean);
  if (accepts.length > 0 && accepts.every((type) => type === 'text/event-stream')) {
    const res = diaryError(405, 'no event stream');
    res.headers.set('Allow', 'GET, POST');
    return res;
  }
  return new NextResponse(agentInstructions(admitted.ctx.tz, via), {
    headers: TEXT_HEADERS,
  });
}

/**
 * What an upload answers, per kind, when it is refused. The hourly limit and
 * the daily budget are shared by both kinds, so they read the same.
 */
const UPLOAD_REFUSED = {
  photo: { unavailable: 'photos unavailable', full: 'no room for more photos' },
  audio: { unavailable: 'audio unavailable', full: 'no room for more audio' },
} as const;

/** An uploaded photo, processed, or the response that refuses it. */
async function photoUpload(bytes: Uint8Array): Promise<StoredFile | NextResponse> {
  const processed = await processPhoto(bytes);
  if (processed.ok) return processed.photo;
  if (processed.busy) {
    const res = diaryError(503, 'busy, try again in a moment');
    res.headers.set('Retry-After', '5');
    return res;
  }
  return diaryError(processed.reason === NOT_AN_IMAGE ? 415 : 422, processed.reason);
}

/** An uploaded audio file as it came, once its bytes sniff as audio, or a 415. */
function audioUpload(bytes: Uint8Array<ArrayBuffer>): StoredFile | NextResponse {
  const t = sniffAudio(bytes);
  return t ? { bytes, t, w: 0, h: 0 } : diaryError(415, NOT_AUDIO);
}

/**
 * POST <link>/photos or <link>/audio: one file's raw bytes, at most
 * DIARY_PHOTO_UPLOAD_MAX or DIARY_AUDIO_UPLOAD_MAX. A photo is processed; an
 * audio file is kept byte for byte once it sniffs as audio. Either is
 * encrypted and stored at once as pending, and answers 201
 * `{photo|audio, expires_in}`: the id add_entry takes as `{upload}` within
 * the hour. Nothing is returned but that id.
 */
export async function agentUpload(
  req: NextRequest,
  token: string | null,
  kind: UploadKind
): Promise<NextResponse> {
  const admitted = await admit(req, token, kind);
  if ('response' in admitted) return admitted.response;
  const { ctx } = admitted;
  const refused = UPLOAD_REFUSED[kind];
  const storage = photoStorage();
  if (!storage) return diaryError(503, refused.unavailable);
  try {
    if (fileLimit && !(await limitStrict(fileLimit, ctx.id))) {
      return diaryError(429, 'too many files');
    }
    const bytes = await readCapped(req.body, BODY_MAX[kind]);
    if (!bytes) return diaryError(413, 'too large');
    const file = kind === 'photo' ? await photoUpload(bytes) : audioUpload(bytes);
    if (file instanceof NextResponse) return file;
    const saved = await savePhoto(storage, ctx.key, file, ctx.id);
    if (saved.ok) {
      return diaryJson(
        { [kind]: saved.ref.id, expires_in: PHOTO_PENDING_MS / 1000 },
        201
      );
    }
    switch (saved.why) {
      case 'budget':
        return diaryError(429, 'daily storage budget used up');
      case 'full':
        return diaryError(409, refused.full);
      case 'uninitialized':
        return diaryError(409, 'not set up');
      case 'storage':
        return diaryError(
          503,
          'could not store the file; nothing was saved, try again in a few minutes'
        );
    }
  } catch (err) {
    return diaryUnavailable(err);
  }
}
