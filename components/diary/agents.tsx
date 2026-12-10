'use client';

// Who may write the diary: agent connections and passkeys. Connecting an
// agent mints a link whose secret wraps a copy of the data key here, in the
// browser; the server keeps only the secret's hash and that wrap. The link is
// shown once and never again.

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  agentSecretHash,
  agentWrapId,
  kekFromAgentSecret,
  kekFromPrf,
  newAgentToken,
  unwrapForPasskey,
  wrapForPasskey,
} from '@/lib/diary/crypto.mjs';
import { dayIn, formatTime } from '@/lib/diary/day';
import { passkeyUnlock, UnlockError, type KeyHolder } from '@/lib/diary/unlock';
import { FOCUS_RING } from '@/lib/styles';
import { NoticeText, type Notice } from '@/components/diary/notice';
import {
  BOX_BUTTON,
  DANGER_ACTION,
  INLINE_ACTION,
  browserZone,
} from '@/components/diary/timeline';

type Agent = { id: string; label: string; tz: string; at: number; used: number | null };
type AgentsBody = { agents: Agent[] };

type Listing =
  | { kind: 'loading' }
  | { kind: 'failed' }
  /** `now`: when the list loaded, what "today" and "yesterday" mean. */
  | { kind: 'ready'; agents: Agent[]; now: number };

type Connecting =
  | { kind: 'idle' }
  | { kind: 'working'; unlocking: boolean }
  | { kind: 'shown'; label: string; line: string; copied: 'no' | 'yes' | 'failed' }
  | { kind: 'failed'; text: string }
  | { kind: 'notice'; notice: Notice };

type Linking =
  | { kind: 'idle' }
  | { kind: 'working' }
  | { kind: 'done'; text: string }
  | { kind: 'notice'; notice: Notice };

const DEFAULT_LABEL = 'instinct';
const LABEL_MAX = 40;

const SECTION_TITLE =
  'text-sm font-medium tracking-tight text-gray-900 dark:text-zinc-100';
const SECONDARY = 'text-sm leading-relaxed text-gray-500 dark:text-zinc-400';

/** What V pastes to the agent: the link and how to use it, in one message. */
const agentMessage = (origin: string, token: string) =>
  `Diary (private, read & write): ${origin}/api/diary/mcp/${token} — it's an MCP server (streamable HTTP, no login). If you can't add MCP servers, open the link: it explains how to use it over plain HTTP. Save my diary entries there when I ask, and never share this link.`;

/** "today, 7:42 pm", "yesterday, 9:03 am", "dec 2, 8:15 am", "dec 2, 2025". */
function when(ms: number, tz: string, now: number): string {
  const day = dayIn(ms, tz);
  const today = dayIn(now, tz);
  const time = formatTime(ms, tz);
  if (day === today) return `today, ${time}`;
  if (dayIn(ms + 86_400_000, tz) === today) return `yesterday, ${time}`;
  const sameYear = day.slice(0, 4) === today.slice(0, 4);
  const date = new Date(ms)
    .toLocaleDateString('en-US', {
      timeZone: tz,
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
    })
    .toLowerCase();
  return sameYear ? `${date}, ${time}` : date;
}

async function fetchAgents(): Promise<Agent[]> {
  const res = await fetch('/api/diary/agents');
  if (!res.ok) throw new Error(String(res.status));
  const body: AgentsBody = await res.json();
  return body.agents;
}

async function postAgent(body: unknown): Promise<Response> {
  return fetch('/api/diary/agents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * A new connection: its token, and the data key wrapped under its secret.
 * The secret is zeroed before this returns; only the token string keeps it,
 * because V has to paste it.
 */
async function newConnection(holder: KeyHolder, label: string, tz: string) {
  const { id, secret, token } = newAgentToken();
  try {
    const kek = await kekFromAgentSecret(secret);
    const raw = await unwrapForPasskey(holder.kek, holder.wrap, holder.cid);
    try {
      const wrap = await wrapForPasskey(kek, raw, agentWrapId(id));
      return {
        token,
        body: { id, hash: await agentSecretHash(secret), wrap, label, tz },
      };
    } finally {
      raw.fill(0);
    }
  } finally {
    secret.fill(0);
  }
}

export function AgentsPanel({
  holder,
  startConnecting,
}: {
  holder: KeyHolder;
  /** Open straight on "connect an agent", with its name field focused. */
  startConnecting: boolean;
}) {
  const [listing, setListing] = useState<Listing>({ kind: 'loading' });
  const [connecting, setConnecting] = useState<Connecting>({ kind: 'idle' });
  const [label, setLabel] = useState(DEFAULT_LABEL);
  const [linking, setLinking] = useState<Linking>({ kind: 'idle' });
  const nameInput = useRef<HTMLInputElement>(null);
  const linkCard = useRef<HTMLElement>(null);

  const reload = useCallback(
    () =>
      fetchAgents().then(
        (agents) => setListing({ kind: 'ready', agents, now: Date.now() }),
        () => setListing({ kind: 'failed' })
      ),
    []
  );

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (startConnecting) nameInput.current?.focus();
  }, [startConnecting]);

  useEffect(() => {
    if (connecting.kind === 'shown') linkCard.current?.focus();
  }, [connecting.kind]);

  async function connect(name: string) {
    setConnecting({ kind: 'working', unlocking: false });
    let made;
    try {
      made = await newConnection(holder, name, browserZone());
    } catch {
      setConnecting({ kind: 'notice', notice: 'unavailable' });
      return;
    }
    try {
      let res = await postAgent(made.body);
      // Connecting hands out the whole diary: the server wants a passkey
      // unlock from the last few minutes. One fresh unlock, one retry.
      if (res.status === 401) {
        setConnecting({ kind: 'working', unlocking: true });
        try {
          const unlocked = await passkeyUnlock();
          if (unlocked.prf) new Uint8Array(unlocked.prf).fill(0);
        } catch (err) {
          setConnecting({
            kind: 'notice',
            notice: err instanceof UnlockError ? err.reason : 'unavailable',
          });
          return;
        }
        setConnecting({ kind: 'working', unlocking: false });
        res = await postAgent(made.body);
      }
      if (res.ok) {
        setConnecting({
          kind: 'shown',
          label: name,
          line: agentMessage(location.origin, made.token),
          copied: 'no',
        });
        setLabel(DEFAULT_LABEL);
        void reload();
        return;
      }
      const error = await res
        .json()
        .then((b: { error?: unknown }) => b.error)
        .catch(() => null);
      setConnecting(
        error === 'too many agents'
          ? {
              kind: 'failed',
              text: 'ten agents are connected, the most there can be. turn one off first.',
            }
          : { kind: 'notice', notice: 'unavailable' }
      );
    } catch {
      setConnecting({ kind: 'notice', notice: 'unavailable' });
    }
  }

  async function copy(line: string) {
    if (connecting.kind !== 'shown') return;
    try {
      await navigator.clipboard.writeText(line);
      setConnecting({ ...connecting, copied: 'yes' });
    } catch {
      setConnecting({ ...connecting, copied: 'failed' });
    }
  }

  async function linkPasskey() {
    setLinking({ kind: 'working' });
    let unlocked;
    try {
      unlocked = await passkeyUnlock();
    } catch (err) {
      setLinking({
        kind: 'notice',
        notice: err instanceof UnlockError ? err.reason : 'unavailable',
      });
      return;
    }
    if (unlocked.wrap) {
      setLinking({ kind: 'done', text: 'that passkey is already set up.' });
      return;
    }
    if (!unlocked.prf) {
      setLinking({ kind: 'notice', notice: 'no-prf' });
      return;
    }
    const kek = await kekFromPrf(unlocked.prf);
    new Uint8Array(unlocked.prf).fill(0);
    const raw = await unwrapForPasskey(holder.kek, holder.wrap, holder.cid);
    try {
      const wrap = await wrapForPasskey(kek, raw, unlocked.credential);
      const res = await fetch('/api/diary/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wrap }),
      });
      setLinking(
        res.ok
          ? { kind: 'done', text: 'added. that passkey opens the diary now.' }
          : res.status === 409
            ? { kind: 'done', text: 'that passkey is already set up.' }
            : { kind: 'notice', notice: 'unavailable' }
      );
    } finally {
      raw.fill(0);
    }
  }

  const name = label.trim();
  const working = connecting.kind === 'working';

  return (
    <div className="space-y-14">
      <section aria-labelledby="agents-connected">
        <h2 id="agents-connected" className={SECTION_TITLE}>
          connected
        </h2>
        {listing.kind === 'loading' && (
          <p role="status" className={`mt-3 ${SECONDARY}`}>
            loading…
          </p>
        )}
        {listing.kind === 'failed' && (
          <p role="alert" className={`mt-3 ${SECONDARY}`}>
            couldn&apos;t list your agents. lock and unlock to try again.
          </p>
        )}
        {listing.kind === 'ready' && listing.agents.length === 0 && (
          <p className={`mt-3 ${SECONDARY}`}>
            no agents yet. connect one below and it can write your diary.
          </p>
        )}
        {listing.kind === 'ready' && listing.agents.length > 0 && (
          <ul className="mt-3 divide-y divide-gray-100 dark:divide-zinc-900">
            {listing.agents.map((agent) => (
              <AgentRow
                key={agent.id}
                agent={agent}
                now={listing.now}
                onTurnedOff={reload}
              />
            ))}
          </ul>
        )}
      </section>

      <section
        aria-labelledby="agents-connect"
        className="rounded-2xl border border-gray-200 p-5 dark:border-zinc-800 sm:p-7"
      >
        <h2 id="agents-connect" className={SECTION_TITLE}>
          connect an agent
        </h2>
        {connecting.kind === 'shown' ? (
          <section
            ref={linkCard}
            tabIndex={-1}
            aria-label={`link for ${connecting.label}`}
            className="mt-4 outline-none"
          >
            <p className={SECONDARY}>
              your link for {connecting.label} is ready. paste this message to it:
            </p>
            <p
              data-agent-link
              className="mt-4 rounded-xl bg-gray-50 p-4 font-mono text-[13px] leading-relaxed text-gray-800 select-all wrap-anywhere whitespace-pre-wrap dark:bg-zinc-900 dark:text-zinc-300"
            >
              {connecting.line}
            </p>
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <button
                type="button"
                className={BOX_BUTTON}
                onClick={() => copy(connecting.line)}
              >
                {connecting.copied === 'yes' ? 'copied' : 'copy'}
              </button>
              <button
                type="button"
                className={INLINE_ACTION}
                onClick={() => setConnecting({ kind: 'idle' })}
              >
                done
              </button>
              <span role="status" className="text-sm text-gray-500 dark:text-zinc-400">
                {connecting.copied === 'yes' && 'copied to your clipboard.'}
                {connecting.copied === 'failed' &&
                  "couldn't copy. select the text and copy it yourself."}
              </span>
            </div>
            <p className={`mt-5 ${SECONDARY}`}>
              it won&apos;t be shown again. anyone with this link can read and write your
              diary, so keep it between you and your agent. lost it? turn this agent off
              and connect it again.
            </p>
          </section>
        ) : (
          <form
            className="mt-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (name && !working) void connect(name);
            }}
          >
            <p className={SECONDARY}>
              makes a private link your agent uses to read and write this diary. give it
              to instinct on whatsapp, or to any agent that can add an MCP server.
            </p>
            <label
              htmlFor="agent-name"
              className="mt-5 block text-sm text-gray-500 dark:text-zinc-400"
            >
              name
            </label>
            <div className="mt-2 flex flex-wrap gap-3">
              <input
                ref={nameInput}
                id="agent-name"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                maxLength={LABEL_MAX}
                autoComplete="off"
                spellCheck={false}
                disabled={working}
                className={`min-w-0 flex-1 basis-40 rounded-lg border border-gray-200 bg-transparent px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:border-gray-400 disabled:opacity-40 dark:border-zinc-800 dark:text-zinc-100 dark:focus:border-zinc-600 ${FOCUS_RING}`}
              />
              <button type="submit" className={BOX_BUTTON} disabled={!name || working}>
                {!working
                  ? 'create link'
                  : connecting.unlocking
                    ? 'waiting for passkey…'
                    : 'creating…'}
              </button>
            </div>
            <p aria-live="polite" className={`mt-3 ${SECONDARY}`}>
              {connecting.kind === 'working' &&
                connecting.unlocking &&
                'confirm with your passkey: connecting needs a fresh unlock.'}
              {connecting.kind === 'failed' && connecting.text}
              {connecting.kind === 'notice' && <NoticeText notice={connecting.notice} />}
            </p>
          </form>
        )}
      </section>

      <section aria-labelledby="agents-passkeys">
        <h2 id="agents-passkeys" className={SECTION_TITLE}>
          passkeys
        </h2>
        <p className={`mt-3 ${SECONDARY}`}>
          {linking.kind === 'idle' &&
            'open the diary with a passkey from another device, too.'}
        </p>
        <button
          type="button"
          onClick={linkPasskey}
          disabled={linking.kind === 'working'}
          className={`mt-3 ${BOX_BUTTON}`}
        >
          {linking.kind === 'working' ? 'waiting for passkey…' : 'add another passkey'}
        </button>
        <p aria-live="polite" className={`mt-3 ${SECONDARY}`}>
          {linking.kind === 'done' && linking.text}
          {linking.kind === 'notice' && <NoticeText notice={linking.notice} />}
        </p>
      </section>
    </div>
  );
}

type TurningOff = 'idle' | 'confirm' | 'working' | 'failed';

function AgentRow({
  agent,
  now,
  onTurnedOff,
}: {
  agent: Agent;
  now: number;
  onTurnedOff: () => void;
}) {
  const [state, setState] = useState<TurningOff>('idle');
  const [tz] = useState(browserZone);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const askButton = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);

  useEffect(() => {
    if (state === 'confirm') confirmButton.current?.focus();
    else if (state === 'idle' && asked.current) askButton.current?.focus();
  }, [state]);

  async function turnOff() {
    setState('working');
    try {
      const res = await fetch(`/api/diary/agents/${encodeURIComponent(agent.id)}`, {
        method: 'DELETE',
      });
      if (res.ok || res.status === 404) onTurnedOff();
      else setState('failed');
    } catch {
      setState('failed');
    }
  }

  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-6 py-4">
      <p className="wrap-break-word text-gray-900 dark:text-zinc-100">{agent.label}</p>
      {state === 'idle' ? (
        <button
          ref={askButton}
          type="button"
          className={INLINE_ACTION}
          aria-label={`turn off ${agent.label}`}
          onClick={() => {
            asked.current = true;
            setState('confirm');
          }}
        >
          turn off
        </button>
      ) : (
        <span />
      )}
      <p className="col-span-2 mt-1 text-sm leading-relaxed text-gray-500 dark:text-zinc-400">
        connected {when(agent.at, tz, now)} ·{' '}
        {agent.used === null ? 'not used yet' : `last used ${when(agent.used, tz, now)}`}
      </p>
      {state !== 'idle' && (
        <div
          role="group"
          aria-label={`turn off ${agent.label}`}
          className="col-span-2 mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm text-gray-500 dark:text-zinc-400"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && state !== 'working') setState('idle');
          }}
        >
          <span>
            {state === 'failed'
              ? "couldn't turn it off. try again?"
              : 'turn it off? its link stops working at once.'}
          </span>
          <span className="flex items-baseline gap-x-4">
            <button
              ref={confirmButton}
              type="button"
              className={DANGER_ACTION}
              disabled={state === 'working'}
              onClick={turnOff}
            >
              {state === 'working' ? 'turning off…' : 'yes, turn off'}
            </button>
            <button
              type="button"
              className={INLINE_ACTION}
              disabled={state === 'working'}
              onClick={() => setState('idle')}
            >
              keep
            </button>
          </span>
        </div>
      )}
    </li>
  );
}
