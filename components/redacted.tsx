'use client';

import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import {
  getKnown,
  getSealed,
  getShown,
  learn,
  linesOnPage,
  register,
  show,
  subscribe,
} from '@/lib/redacted-store';

type Phase = 'sealed' | 'asking' | 'checking';
type Miss = 'wrong' | 'slow' | 'down';

/** What one round trip to /api/redact came back with. */
type Attempt =
  { kind: 'opened'; texts: Record<string, string> } | { kind: 'missed'; miss: Miss };

const MISS_TEXT: Record<Miss, string> = {
  wrong: 'nope.',
  slow: 'too many tries. come back in an hour.',
  down: 'unavailable right now.',
};

/** `{ texts: { [sealed line]: words } }`: every line the password opened. */
function parseTexts(body: unknown): Record<string, string> | null {
  if (typeof body !== 'object' || body === null || !('texts' in body)) return null;
  const { texts } = body;
  if (typeof texts !== 'object' || texts === null) return null;
  const entries = Object.entries(texts).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string'
  );
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

/**
 * The opened line. `ph-no-capture` is PostHog's replay blockClass and
 * autocapture opt-out: the plaintext must never reach a recording. A line can
 * hold several paragraphs, so its line breaks show.
 */
export function Reveal({ text }: { text: string }) {
  const paragraphs = text.split(/\n{2,}/);
  return (
    <span className="redacted-reveal ph-no-capture whitespace-pre-line">
      {paragraphs.length === 1
        ? text
        : paragraphs.map((paragraph, i) => (
            <span key={i} className="block mb-3 last:mb-0">
              {paragraph}
            </span>
          ))}
    </span>
  );
}

/**
 * A line that only the server can reveal. `line` is the words sealed to the
 * site's public key (lib/redact-line.mjs; make one with scripts/redact.mjs or
 * the CMS). It goes to /api/redact with the password, along with every other
 * strip on the page, and the route answers with the words, or a 401.
 *
 * One password opens every line, so one unlock pays for all of them. The
 * others keep their strip, because opening the page in one flash would spoil
 * it, but they stop asking for the password: a click is enough.
 */
export function Redacted({ line }: { line: string }) {
  const [phase, setPhase] = useState<Phase>('sealed');
  const [password, setPassword] = useState('');
  const [miss, setMiss] = useState<Miss | null>(null);
  const text = useSyncExternalStore(subscribe, () => getShown(line), getSealed);
  // Already paid for by unlocking a sibling: this strip opens on a click.
  const paid = useSyncExternalStore(subscribe, () => getKnown(line), getSealed);
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => register(line), [line]);

  // Focus on open and again after a miss: the input is read-only (not
  // disabled) while checking so it never drops focus mid-flow.
  useEffect(() => {
    if (phase === 'asking') inputRef.current?.focus();
  }, [phase]);

  async function attempt(): Promise<Attempt> {
    try {
      const res = await fetch('/api/redact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lines: linesOnPage(line),
          password,
          page: window.location.pathname,
        }),
      });
      if (res.status === 401) return { kind: 'missed', miss: 'wrong' };
      if (res.status === 429) return { kind: 'missed', miss: 'slow' };
      if (!res.ok) return { kind: 'missed', miss: 'down' };
      const texts = parseTexts(await res.json());
      // A 200 the client cannot read is as good as no answer.
      return texts ? { kind: 'opened', texts } : { kind: 'missed', miss: 'down' };
    } catch {
      return { kind: 'missed', miss: 'down' };
    }
  }

  async function unlock(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPhase('checking');
    const outcome = await attempt();
    if (outcome.kind === 'opened') {
      // Banks every line the password opened, shows only this one.
      learn(outcome.texts, line);
      return;
    }
    setMiss(outcome.miss);
    setPassword('');
    setPhase('asking');
  }

  if (text !== null) return <Reveal text={text} />;

  // A sibling's unlock pays for this line mid-typing, so this comes before the
  // phase checks: the form collapses back to a strip and the password the
  // reader was halfway through is no longer needed.
  if (paid !== null) {
    return (
      <button
        type="button"
        onClick={() => show(line)}
        className="redacted-strip"
        aria-label="Redacted. Unlocked already. Click to read."
      >
        <span className="redacted-strip-label">redacted · click to read</span>
      </button>
    );
  }

  if (phase === 'sealed') {
    return (
      <button
        type="button"
        onClick={() => setPhase('asking')}
        className="redacted-strip"
        aria-label="Redacted. Click to enter the password."
      >
        <span className="redacted-strip-label">redacted · click to unlock</span>
      </button>
    );
  }

  return (
    <form
      onSubmit={unlock}
      className="inline-flex flex-wrap items-center gap-2 align-middle"
    >
      <label htmlFor={inputId} className="sr-only">
        Password
      </label>
      <input
        id={inputId}
        type="password"
        autoComplete="off"
        ref={inputRef}
        value={password}
        onChange={(e) => {
          setPassword(e.target.value);
          setMiss(null);
        }}
        placeholder="password"
        readOnly={phase === 'checking'}
        className={`redacted-input ${miss === 'wrong' ? 'redacted-input-wrong' : ''}`}
        aria-invalid={miss === 'wrong'}
        aria-describedby={miss ? `${inputId}-hint` : undefined}
      />
      <button
        type="submit"
        disabled={phase === 'checking' || password.length === 0}
        className="redacted-strip redacted-strip-sm"
      >
        <span className="redacted-strip-label">
          {phase === 'checking' ? 'checking…' : 'unlock'}
        </span>
      </button>
      {miss && (
        <span id={`${inputId}-hint`} className="text-sm text-red-600 dark:text-red-400">
          {MISS_TEXT[miss]}
        </span>
      )}
    </form>
  );
}
