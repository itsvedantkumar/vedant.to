'use client';

// Who may write the diary: agent connections and passkeys. Connecting an
// agent mints a link whose secret wraps a copy of the data key here, in the
// browser; the server keeps only the secret's hash and that wrap. The link is
// shown once and never again.

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DIARY_PROOF_HEADER,
  agentSecretHash,
  agentWrapId,
  kekFromAgentSecret,
  newAgentToken,
  unwrapForPasskey,
  wrapForPasskey,
} from '@/lib/diary/crypto.mjs';
import { errorOf, passkeyUnlock, UnlockError, type KeyHolder } from '@/lib/diary/unlock';
import { FOCUS_RING } from '@/lib/styles';
import { NoticeText, type Notice } from '@/components/diary/notice';
import { PasskeysSection } from '@/components/diary/passkeys';
import {
  BOX_BUTTON,
  DANGER_ACTION,
  INLINE_ACTION,
  browserZone,
} from '@/components/diary/timeline';
import { shortDate, when } from '@/components/diary/when';

type Agent = {
  id: string;
  label: string;
  tz: string;
  at: number;
  used: number | null;
  /** When the link stops working unless it is used or kept before then. */
  expiresAt: number;
};
type AgentsBody = { agents: Agent[] };

type Listing =
  | { kind: 'loading' }
  | { kind: 'failed' }
  /** `now`: when the list loaded, what "today" and "yesterday" mean. */
  | { kind: 'ready'; agents: Agent[]; now: number };

type Copied = 'no' | 'yes' | 'failed';

type Connecting =
  | { kind: 'idle' }
  | { kind: 'working'; unlocking: boolean }
  | {
      kind: 'shown';
      label: string;
      /** The message to paste: the link and how to use it. */
      line: string;
      /** The same connection in header form: endpoint, then the Authorization header. */
      header: string;
      copied: Copied;
      headerCopied: Copied;
    }
  | { kind: 'failed'; text: string }
  | { kind: 'notice'; notice: Notice };

const DEFAULT_LABEL = 'instinct';
const LABEL_MAX = 40;

const SECTION_TITLE =
  'text-sm font-medium tracking-tight text-gray-900 dark:text-zinc-100';
const SECONDARY = 'text-sm leading-relaxed text-gray-500 dark:text-zinc-400';
const CODE_BOX =
  'mt-4 rounded-xl bg-gray-50 p-4 font-mono text-[13px] leading-relaxed text-gray-800 select-all wrap-anywhere whitespace-pre-wrap dark:bg-zinc-900 dark:text-zinc-300';

/** What V pastes to the agent: the link and how to use it, in one message. */
const agentMessage = (origin: string, token: string) =>
  `Diary (private, read & write): ${origin}/api/diary/mcp/${token} — it's an MCP server (streamable HTTP, no login). If you can't add MCP servers, open the link: it explains how to use it over plain HTTP. Save my diary entries there when I ask, and never share this link.`;

/** The header form: the key in a header, where server logs never record it. */
const agentHeader = (origin: string, token: string) =>
  `URL: ${origin}/api/diary/mcp\nAuthorization: Bearer ${token}`;

async function postAgent(body: unknown, proof: string): Promise<Response> {
  return fetch('/api/diary/agents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [DIARY_PROOF_HEADER]: proof },
    body: JSON.stringify(body),
  });
}

/** The connections, or 'expired' when the session has ended. */
async function fetchAgents(): Promise<Agent[] | 'expired'> {
  const res = await fetch('/api/diary/agents');
  if (res.status === 401) return 'expired';
  if (!res.ok) throw new Error(String(res.status));
  const body: AgentsBody = await res.json();
  return body.agents;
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
  onExpired,
}: {
  holder: KeyHolder;
  /** Open straight on "connect an agent", with its name field focused. */
  startConnecting: boolean;
  /** The diary session ended (a 401 that a fresh unlock is not the answer to). */
  onExpired: () => void;
}) {
  const [listing, setListing] = useState<Listing>({ kind: 'loading' });
  const [connecting, setConnecting] = useState<Connecting>({ kind: 'idle' });
  const [label, setLabel] = useState(DEFAULT_LABEL);
  const nameInput = useRef<HTMLInputElement>(null);
  const linkCard = useRef<HTMLElement>(null);

  const reload = useCallback(
    () =>
      fetchAgents().then(
        (agents) =>
          agents === 'expired'
            ? onExpired()
            : setListing({ kind: 'ready', agents, now: Date.now() }),
        () => setListing({ kind: 'failed' })
      ),
    [onExpired]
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
      let res = await postAgent(made.body, holder.proof);
      let error = res.ok ? null : await errorOf(res);
      // Connecting hands out the whole diary: the server wants a passkey
      // unlock from the last few minutes. One fresh unlock, one retry.
      if (res.status === 401 && error === 'unlock again') {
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
        res = await postAgent(made.body, holder.proof);
        error = res.ok ? null : await errorOf(res);
      }
      if (res.status === 401) {
        onExpired();
        return;
      }
      if (res.ok) {
        setConnecting({
          kind: 'shown',
          label: name,
          line: agentMessage(location.origin, made.token),
          header: agentHeader(location.origin, made.token),
          copied: 'no',
          headerCopied: 'no',
        });
        setLabel(DEFAULT_LABEL);
        void reload();
        return;
      }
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

  async function copy(which: 'copied' | 'headerCopied', text: string) {
    if (connecting.kind !== 'shown') return;
    let outcome: Copied;
    try {
      await navigator.clipboard.writeText(text);
      outcome = 'yes';
    } catch {
      outcome = 'failed';
    }
    setConnecting({ ...connecting, [which]: outcome });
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
                proof={holder.proof}
                onChanged={reload}
                onExpired={onExpired}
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
            <p data-agent-link className={CODE_BOX}>
              {connecting.line}
            </p>
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <button
                type="button"
                className={BOX_BUTTON}
                onClick={() => copy('copied', connecting.line)}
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
            <details className="mt-5">
              <summary
                className={`w-fit cursor-pointer rounded-md text-sm text-gray-500 dark:text-zinc-400 ${FOCUS_RING}`}
              >
                agent can send headers?
              </summary>
              <p className={`mt-3 ${SECONDARY}`}>
                the header form keeps the key out of server logs; use it when your agent
                allows.
              </p>
              <p data-agent-header className={CODE_BOX}>
                {connecting.header}
              </p>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  className={BOX_BUTTON}
                  aria-label="copy the header form"
                  onClick={() => copy('headerCopied', connecting.header)}
                >
                  {connecting.headerCopied === 'yes' ? 'copied' : 'copy'}
                </button>
                <span role="status" className="text-sm text-gray-500 dark:text-zinc-400">
                  {connecting.headerCopied === 'yes' && 'copied to your clipboard.'}
                  {connecting.headerCopied === 'failed' &&
                    "couldn't copy. select the text and copy it yourself."}
                </span>
              </div>
            </details>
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
                className={`min-w-0 flex-1 basis-40 rounded-lg border border-gray-200 bg-transparent px-3 py-2 text-sm text-gray-900 placeholder:text-gray-500 dark:placeholder:text-zinc-400 focus:border-gray-400 disabled:opacity-40 dark:border-zinc-800 dark:text-zinc-100 dark:focus:border-zinc-600 ${FOCUS_RING}`}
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

      <PasskeysSection holder={holder} onRemoved={reload} onExpired={onExpired} />
    </div>
  );
}

type TurningOff = 'idle' | 'confirm' | 'working' | 'failed';
type Keeping = 'idle' | 'working' | 'failed';

/** How close to expiry a link must be before its row offers `keep`. */
const KEEP_WITHIN_MS = 14 * 86_400_000;

function AgentRow({
  agent,
  now,
  proof,
  onChanged,
  onExpired,
}: {
  agent: Agent;
  now: number;
  /** The manage proof, which turning a connection off or keeping it needs. */
  proof: string;
  /** The connection was turned off or kept: list again. */
  onChanged: () => void;
  onExpired: () => void;
}) {
  const [state, setState] = useState<TurningOff>('idle');
  const [keeping, setKeeping] = useState<Keeping>('idle');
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
        headers: { [DIARY_PROOF_HEADER]: proof },
      });
      if (res.status === 401) onExpired();
      else if (res.ok || res.status === 404) onChanged();
      else setState('failed');
    } catch {
      setState('failed');
    }
  }

  async function keep() {
    setKeeping('working');
    try {
      const res = await fetch(`/api/diary/agents/${encodeURIComponent(agent.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [DIARY_PROOF_HEADER]: proof },
        body: JSON.stringify({ action: 'keep' }),
      });
      if (res.status === 401) onExpired();
      else if (res.ok || res.status === 404) {
        setKeeping('idle');
        onChanged();
      } else setKeeping('failed');
    } catch {
      setKeeping('failed');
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
        {agent.used === null ? 'not used yet' : `last used ${when(agent.used, tz, now)}`}{' '}
        · expires {shortDate(agent.expiresAt, tz, now)}
        {agent.expiresAt - now <= KEEP_WITHIN_MS && (
          <>
            {' · '}
            <button
              type="button"
              className={INLINE_ACTION}
              aria-label={`keep ${agent.label}`}
              disabled={keeping === 'working'}
              onClick={keep}
            >
              {keeping === 'working' ? 'keeping…' : 'keep'}
            </button>
          </>
        )}
      </p>
      {keeping === 'failed' && (
        <p
          role="alert"
          className="col-span-2 mt-1 text-sm text-gray-500 dark:text-zinc-400"
        >
          couldn&apos;t keep it. try again?
        </p>
      )}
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
