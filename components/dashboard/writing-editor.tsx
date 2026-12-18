'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { BOX_BUTTON, DANGER_ACTION } from '@/components/dashboard/styles';
import { WRITING_BODY_MAX, WRITING_TITLE_MAX } from '@/lib/writings/limits';

type Status =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error'; message: string };

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** One sentence per failure the owner can act on; never the server's words. */
function failure(status: number): string {
  if (status === 503) return "writings isn't set up yet.";
  if (status === 401) return 'signed out. sign in again in another tab, then save.';
  if (status === 409) return 'writings is full (1000 notes). delete some first.';
  if (status === 413 || status === 400) return 'too long, or empty. nothing was saved.';
  if (status === 404) return 'this note is gone.';
  return "didn't save, try again in a minute.";
}

const INPUT =
  'w-full bg-transparent border-0 border-b border-gray-200 dark:border-zinc-800 focus:border-gray-400 dark:focus:border-zinc-600 placeholder:text-gray-500 dark:placeholder:text-zinc-400 outline-hidden transition-colors';

/**
 * A note's title and body. `id` absent: a new note, created on first save,
 * after which the URL becomes the note's own.
 */
export function WritingEditor({
  id: initialId,
  title: initialTitle = '',
  body: initialBody = '',
}: {
  id?: string;
  title?: string;
  body?: string;
}) {
  const router = useRouter();
  const [id, setId] = useState(initialId);
  const [title, setTitle] = useState(initialTitle);
  const [body, setBody] = useState(initialBody);
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  // Grows the body to fit its text, so the page scrolls rather than the box.
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [body]);

  const empty = title.trim() === '' && body.trim() === '';

  const save = useCallback(async () => {
    if (empty || status.kind === 'saving') return;
    setStatus({ kind: 'saving' });
    try {
      const res = await fetch(
        id ? `/api/dashboard/writings/${id}` : '/api/dashboard/writings',
        {
          method: id ? 'PUT' : 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ title, body }),
        }
      );
      if (!res.ok) {
        setStatus({ kind: 'error', message: failure(res.status) });
        return;
      }
      setStatus({ kind: 'saved' });
      if (!id) {
        const { id: newId } = (await res.json()) as { id: string };
        setId(newId);
        // Native history, not router.replace: a route change would remount the
        // editor from the server copy and drop anything typed meanwhile.
        window.history.replaceState(null, '', `/dashboard/writings/${newId}`);
      }
    } catch {
      setStatus({ kind: 'error', message: "didn't save, check the connection." });
    }
  }, [body, empty, id, status.kind, title]);

  // Ctrl/Cmd+S saves instead of downloading the page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [save]);

  async function remove() {
    if (!id || !window.confirm('delete this note? it cannot be brought back.')) return;
    try {
      const res = await fetch(`/api/dashboard/writings/${id}`, { method: 'DELETE' });
      if (!res.ok && res.status !== 404) {
        setStatus({ kind: 'error', message: failure(res.status) });
        return;
      }
      router.push('/dashboard/writings');
      router.refresh();
    } catch {
      setStatus({ kind: 'error', message: "didn't delete, check the connection." });
    }
  }

  // An edit after a save clears "saved": the page no longer matches the store.
  function touched() {
    if (status.kind === 'saved') setStatus({ kind: 'idle' });
  }

  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <input
        aria-label="title"
        placeholder="title"
        maxLength={WRITING_TITLE_MAX}
        value={title}
        onChange={(e) => {
          setTitle(e.target.value);
          touched();
        }}
        className={`${INPUT} py-2 text-2xl font-medium tracking-tight text-gray-900 dark:text-zinc-100`}
      />
      <textarea
        ref={bodyRef}
        aria-label="body"
        placeholder="write"
        rows={12}
        maxLength={WRITING_BODY_MAX}
        value={body}
        onChange={(e) => {
          setBody(e.target.value);
          touched();
        }}
        className={`${INPUT} resize-none overflow-hidden py-2 leading-relaxed text-gray-800 dark:text-zinc-300`}
      />
      <div className="flex items-center gap-4">
        <button
          type="submit"
          className={BOX_BUTTON}
          disabled={empty || status.kind === 'saving'}
        >
          {status.kind === 'saving' ? 'saving…' : 'save'}
        </button>
        {id && (
          <button type="button" className={DANGER_ACTION} onClick={remove}>
            delete
          </button>
        )}
        {status.kind === 'saved' && (
          <p role="status" className="text-sm text-gray-500 dark:text-zinc-400">
            saved
          </p>
        )}
      </div>
      {status.kind === 'error' && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {status.message}
        </p>
      )}
    </form>
  );
}
