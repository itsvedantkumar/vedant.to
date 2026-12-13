'use client';

// The record screen (/record on the diary host, docs/diary.md): a large
// picture of the camera and one control row under it. Opened, it asks for
// the camera, counts down 3, 2, 1 and records; stop saves at once, sealed
// here with the data key (lib/diary/video.ts), and the diary opens with the
// new video at the top. A take that could not be saved stays in memory
// (held by DiaryApp, so a lock keeps it) until it is saved, copied or
// discarded. Leaving the screen stops every camera track.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { clock } from '@/components/diary/clock';
import {
  BOX_BUTTON,
  DANGER_ACTION,
  INLINE_ACTION,
  QUIET_BUTTON,
  browserZone,
} from '@/components/diary/timeline';
import { dayIn } from '@/lib/diary/day';
import { DIARY_VIDEO_EXT, DIARY_VIDEO_MS_MAX } from '@/lib/diary/schema';
import {
  AUDIO_BITS,
  recorderTypes,
  saveTake,
  startRecorder,
  unsent,
  videoBits,
  type RecorderType,
  type SaveFailure,
  type Take,
} from '@/lib/diary/video';
import { FOCUS_RING } from '@/lib/styles';

type Blocked = 'denied' | 'none' | 'busy' | 'unsupported';

type Phase =
  | { kind: 'asking' }
  | { kind: 'blocked'; why: Blocked }
  | { kind: 'countdown'; n: number }
  /** The camera is live, nothing is recording: after a cancel or a camera switch. */
  | { kind: 'ready' }
  /** `t0`: when the recorder in use started (performance.now()). */
  | { kind: 'recording'; t0: number }
  | { kind: 'saving'; done: number; total: number }
  | { kind: 'failed'; why: Exclude<SaveFailure, 'ended'> };

const BLOCKED_TEXT: Record<Blocked, string> = {
  denied:
    "the camera or microphone is blocked for this site. allow both in the browser's site settings, then try again.",
  none: 'no camera found.',
  busy: 'the camera is in use by another app. close it, then try again.',
  unsupported: "this browser can't record video.",
};

const FAILED_TEXT: Record<Exclude<SaveFailure, 'ended'>, string> = {
  failed: "couldn't save the video. it's still here.",
  full: "the diary's storage is full, so the video wasn't saved. it's still here.",
  budget: "you've saved 1 GB today, the most in one day. the video is still here.",
  'too-big': 'this recording is too large to save here. save a copy instead.',
};

/** The camera last chosen on this device. */
const CAMERA_KEY = 'diary:camera';

type Choice = { deviceId: string } | { facingMode: 'user' | 'environment' };

function savedChoice(): Choice {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(CAMERA_KEY) ?? 'null');
    if (saved && typeof saved === 'object') {
      if ('deviceId' in saved && typeof saved.deviceId === 'string' && saved.deviceId)
        return { deviceId: saved.deviceId };
      if (
        'facingMode' in saved &&
        (saved.facingMode === 'user' || saved.facingMode === 'environment')
      )
        return { facingMode: saved.facingMode };
    }
  } catch {
    // Storage turned off or a value this page did not write: the front camera.
  }
  return { facingMode: 'user' };
}

/** Why getUserMedia refused, in the screen's terms. */
function blockedWhy(err: unknown): Blocked {
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'none';
  if (name === 'NotReadableError' || name === 'AbortError') return 'busy';
  return 'unsupported';
}

/** The types this browser records and plays back for a frame of `pixels`, best first. */
const usableTypes = (pixels: number) =>
  typeof MediaRecorder === 'undefined'
    ? []
    : recorderTypes(
        (mime) => MediaRecorder.isTypeSupported(mime),
        (type) => document.createElement('video').canPlayType(type) !== '',
        pixels
      );

/** Whether this browser can open a camera and record a type the diary keeps. */
const canRecord = () =>
  typeof navigator.mediaDevices?.getUserMedia === 'function' && usableTypes(0).length > 0;

const noSubscription = () => () => {};

/**
 * The preview's current frame as a JPEG whose long side is at most 640 px,
 * handed to `done` (never, when the frame cannot be drawn). Drawn from the
 * stream, so it is not mirrored: it is the picture the file holds.
 */
function capturePoster(
  el: HTMLVideoElement | null,
  done: (poster: Take['poster']) => void
) {
  if (!el || el.videoWidth === 0 || el.videoHeight === 0) return;
  const scale = Math.min(1, 640 / Math.max(el.videoWidth, el.videoHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(el.videoWidth * scale);
  canvas.height = Math.round(el.videoHeight * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
  canvas.toBlob(
    (blob) => {
      if (blob) done({ blob, w: canvas.width, h: canvas.height });
    },
    'image/jpeg',
    0.8
  );
}

const SIDE =
  'text-[13px] leading-5 tabular-nums tracking-tight text-gray-500 dark:text-zinc-400';

/** The 64 px start and stop buttons. FOCUS_RING carries rounded-xs, which would square the ring off. */
const ROUND = `inline-flex size-16 items-center justify-center rounded-full border border-gray-300 dark:border-zinc-700 ${FOCUS_RING} rounded-full!`;

const MAX_CLOCK = clock(DIARY_VIDEO_MS_MAX / 1000);

/**
 * Stop is ignored this long after recording starts: start and stop share a
 * spot, so a double-click must not end a take before it holds a byte.
 */
const STOP_GRACE_MS = 500;

export function Recorder({
  dataKey,
  proof,
  take,
  onTake,
  onDrop,
  onSaved,
  onLeave,
  onLock,
  onExpired,
  onBusy,
}: {
  dataKey: CryptoKey;
  /** The manage proof (lib/diary/unlock.ts KeyHolder), which every write needs. */
  proof: string;
  /** The recording not yet saved, held by DiaryApp so a lock keeps it. */
  take: Take | null;
  /** Hold this finished recording until it is saved or discarded. */
  onTake: (take: Take) => void;
  /** This recording was saved or discarded: forget it, unless a newer one is held. */
  onDrop: (take: Take) => void;
  onSaved: () => void;
  onLeave: () => void;
  onLock: () => void;
  onExpired: () => void;
  /** True from the countdown until the take is saved or failed: the idle lock waits. */
  onBusy: (busy: boolean) => void;
}) {
  const [current, setPhase] = useState<Phase>(() =>
    take ? { kind: 'failed', why: 'failed' } : { kind: 'asking' }
  );
  // Known in the browser only; the server's markup asks for the camera.
  const supported = useSyncExternalStore(noSubscription, canRecord, () => true);
  const phase: Phase =
    !supported && current.kind === 'asking'
      ? { kind: 'blocked', why: 'unsupported' }
      : current;
  const [startsLive] = useState(take === null);
  const [tz] = useState(browserZone);
  /** The preview's pixel size, once the camera says. */
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [mirror, setMirror] = useState(true);
  /** The side a camera switch offers on a phone; null where there is none. */
  const [flip, setFlip] = useState<'user' | 'environment' | null>(null);
  /** The cameras a computer can switch between (two or more), and the one in use. */
  const [cameras, setCameras] = useState<{ id: string; label: string }[]>([]);
  const [cameraId, setCameraId] = useState('');
  /** How full the diary's storage is, in percent, once 80 or more. */
  const [fullness, setFullness] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [confirming, setConfirming] = useState(false);

  const preview = useRef<HTMLVideoElement>(null);
  const still = useRef<HTMLImageElement>(null);
  const copyLink = useRef<HTMLAnchorElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const startButton = useRef<HTMLButtonElement>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const poster = useRef<Take['poster']>(null);
  const started = useRef({ at: 0, t0: 0, w: 0, h: 0, run: 0 });
  const mounted = useRef(false);
  /** Bumped by every camera opening and by unmounting; a stale opening lets its stream go. */
  const opening = useRef({ n: 0 });
  /** Bumped by a cancel, so a countdown tick already due cannot start recording. */
  const countdowns = useRef(0);
  /** Stops the save in progress when the screen goes (lock, leave, session ended). */
  const saving = useRef<AbortController | null>(null);
  /** The latest callbacks, for work that finishes after a render (or after unmounting). */
  const latest = useRef({ onTake, onDrop, onSaved, onExpired, onBusy });
  useEffect(() => {
    latest.current = { onTake, onDrop, onSaved, onExpired, onBusy };
  });

  const stopTracks = useCallback(() => {
    for (const track of stream.current?.getTracks() ?? []) track.stop();
    stream.current = null;
    if (preview.current) preview.current.srcObject = null;
  }, []);

  /** Opens the saved camera (stopping the one open), then counts down or waits. */
  const openCamera = useCallback(
    (next: 'countdown' | 'ready') => {
      const run = ++opening.current.n;
      stopTracks();
      // Shown as unsupported by the render (`supported`).
      if (!canRecord()) return;
      const choice = savedChoice();
      navigator.mediaDevices
        .getUserMedia({
          video: {
            width: { ideal: 1920, max: 1920 },
            height: { ideal: 1080, max: 1920 },
            frameRate: { ideal: 30 },
            ...('deviceId' in choice
              ? { deviceId: { ideal: choice.deviceId } }
              : { facingMode: { ideal: choice.facingMode } }),
          },
          audio: true,
        })
        .then(
          async (opened) => {
            if (run !== opening.current.n) {
              for (const track of opened.getTracks()) track.stop();
              return;
            }
            stream.current = opened;
            if (preview.current) preview.current.srcObject = opened;
            const track = opened.getVideoTracks()[0];
            const settings = track?.getSettings() ?? {};
            setMirror(settings.facingMode !== 'environment');
            // Front and back on a phone or tablet only: a computer's camera
            // may say which way it faces, and its cameras go in a list.
            const touch = window.matchMedia?.('(pointer: coarse)').matches ?? false;
            const sides = track?.getCapabilities?.().facingMode ?? [];
            if (touch && sides.length > 0) {
              setFlip(settings.facingMode === 'environment' ? 'user' : 'environment');
              setCameras([]);
            } else {
              setFlip(null);
              // Labels are only known once the camera is allowed, which it now is.
              // No list (a refusal) leaves the one camera in use, with no switch.
              const devices = await navigator.mediaDevices
                .enumerateDevices()
                .catch(() => []);
              if (run !== opening.current.n) return;
              const inputs = devices.filter((d) => d.kind === 'videoinput');
              setCameras(
                inputs.length >= 2
                  ? inputs.map((d, i) => ({
                      id: d.deviceId,
                      label: d.label || `camera ${i + 1}`,
                    }))
                  : []
              );
              setCameraId(settings.deviceId ?? '');
            }
            setPhase(
              next === 'countdown' ? { kind: 'countdown', n: 3 } : { kind: 'ready' }
            );
          },
          (err: unknown) => {
            if (run === opening.current.n)
              setPhase({ kind: 'blocked', why: blockedWhy(err) });
          }
        );
    },
    [stopTracks]
  );

  const save = useCallback(
    async (made: Take) => {
      setConfirming(false);
      setPhase({ kind: 'saving', done: 0, total: 1 });
      saving.current?.abort();
      const stop = new AbortController();
      saving.current = stop;
      // A file this browser could not read or seal is a failed save like any
      // other. saveTake runs one save of a take at a time, so a save still
      // settling from before a lock is waited for, never doubled.
      const result = await saveTake(
        dataKey,
        proof,
        made,
        tz,
        (done, total) => {
          if (!stop.signal.aborted) setPhase({ kind: 'saving', done, total });
        },
        { signal: stop.signal }
      ).catch(() => ({ ok: false, why: 'failed' }) as const);
      if (saving.current === stop) saving.current = null;
      if (result.ok) {
        latest.current.onDrop(made);
        if (!stop.signal.aborted) latest.current.onSaved();
        return;
      }
      // Aborted: the screen is gone and the take stays held, to resume later.
      if (stop.signal.aborted) return;
      if (result.why === 'ended') return latest.current.onExpired();
      setPhase({ kind: 'failed', why: result.why });
    },
    [dataKey, proof, tz]
  );

  /** The recorder stopped: the take is handed up, and saved unless the screen is gone. */
  const finish = useCallback(
    (type: RecorderType) => {
      recorder.current = null;
      const { at, t0, w, h } = started.current;
      const blob = new Blob(chunks.current, { type: type.t });
      chunks.current = [];
      if (blob.size === 0) {
        // Nothing was recorded (the camera gave no data): no take, the camera stays.
        if (!mounted.current) return;
        if (stream.current?.getVideoTracks()[0]?.readyState === 'live')
          setPhase({ kind: 'ready' });
        else {
          setPhase({ kind: 'asking' });
          openCamera('ready');
        }
        return;
      }
      const made: Take = {
        blob,
        t: type.t,
        startedAt: at,
        ms: Math.min(performance.now() - t0, DIARY_VIDEO_MS_MAX),
        w,
        h,
        poster: poster.current,
        sent: unsent(),
      };
      stopTracks();
      latest.current.onTake(made);
      // Unmounted while recording (the session ended elsewhere): it is saved after the next unlock.
      if (mounted.current) void save(made);
    },
    [save, stopTracks, openCamera]
  );

  const stopRecording = useCallback(() => {
    const rec = recorder.current;
    if (!rec || rec.state === 'inactive') return;
    // 'stop' follows the last 'dataavailable'; finish() runs then.
    rec.stop();
    setPhase({ kind: 'saving', done: 0, total: 1 });
  }, []);

  /** The stop button: ignored just after the start, so a double-click keeps recording. */
  const pressStop = useCallback(() => {
    if (performance.now() - started.current.t0 < STOP_GRACE_MS) return;
    stopRecording();
  }, [stopRecording]);

  /**
   * Records with the best type that holds the open camera's frame. A type
   * that writes nothing in its first 3 s is dropped for the next (see
   * startRecorder); the take then starts at the restart.
   */
  const startRecording = useCallback(() => {
    const live = stream.current;
    if (!live) return setPhase({ kind: 'blocked', why: 'unsupported' });
    const el = preview.current;
    const settings = live.getVideoTracks()[0]?.getSettings() ?? {};
    const w = el?.videoWidth || settings.width || 0;
    const h = el?.videoHeight || settings.height || 0;
    const run = started.current.run + 1;
    started.current = { at: 0, t0: 0, w, h, run };
    chunks.current = [];
    poster.current = null;
    let first = true;
    startRecorder(
      usableTypes(w * h),
      (type) => {
        const options: MediaRecorderOptions & { videoKeyFrameIntervalDuration: number } =
          {
            mimeType: type.mime,
            videoBitsPerSecond: videoBits(type, w, h),
            audioBitsPerSecond: AUDIO_BITS,
            // Chrome cuts a keyframe (and a fragment) every 2 s; WebKit ignores it.
            videoKeyFrameIntervalDuration: 2000,
          };
        return new MediaRecorder(live, options);
      },
      {
        started: (rec) => {
          recorder.current = rec;
          rec.addEventListener('error', () => {
            if (recorder.current === rec) stopRecording();
          });
          const t0 = performance.now();
          started.current = { ...started.current, at: Date.now(), t0 };
          if (first) {
            first = false;
            capturePoster(el, (shot) => {
              if (started.current.run === run) poster.current = shot;
            });
          }
          setElapsed(0);
          setPhase({ kind: 'recording', t0 });
        },
        data: (chunk) => chunks.current.push(chunk),
        stopped: finish,
        none: () => {
          recorder.current = null;
          stopTracks();
          setPhase({ kind: 'blocked', why: 'unsupported' });
        },
      }
    );
  }, [finish, stopRecording, stopTracks]);

  // Mounted: the camera opens and the countdown runs, unless a take is
  // waiting to be saved. Unmounted (lock, leave, session ended): the camera
  // stops; a recording in progress ends and its take goes to DiaryApp; a
  // save in progress stops after its request in flight, the take still held.
  useEffect(() => {
    mounted.current = true;
    const openings = opening.current;
    if (startsLive) openCamera('countdown');
    return () => {
      mounted.current = false;
      openings.n++;
      saving.current?.abort();
      const rec = recorder.current;
      if (rec && rec.state !== 'inactive') rec.stop();
      stopTracks();
    };
  }, [startsLive, openCamera, stopTracks]);

  // How full storage is, said from 80%. Advisory only: saving checks again.
  useEffect(() => {
    let live = true;
    fetch('/api/diary/room')
      .then((res) => (res.ok ? res.json() : null))
      .then((room: unknown) => {
        if (
          live &&
          room &&
          typeof room === 'object' &&
          'used' in room &&
          'max' in room &&
          typeof room.used === 'number' &&
          typeof room.max === 'number' &&
          room.max > 0 &&
          room.used / room.max >= 0.8
        )
          setFullness(Math.min(100, Math.floor((room.used / room.max) * 100)));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  const count = phase.kind === 'countdown' ? phase.n : 0;
  useEffect(() => {
    if (count === 0) return;
    const run = countdowns.current;
    const timer = setTimeout(() => {
      if (run !== countdowns.current) return;
      if (count > 1) setPhase({ kind: 'countdown', n: count - 1 });
      else startRecording();
    }, 1000);
    return () => clearTimeout(timer);
  }, [count, startRecording]);

  /**
   * Esc, the cancel button or a tap on the picture: back to ready, only while
   * counting down. Once recording has started, stop and save is the way out.
   */
  const cancel = useCallback(() => {
    if (recorder.current) return;
    countdowns.current++;
    setPhase((p) => (p.kind === 'countdown' ? { kind: 'ready' } : p));
  }, []);

  const counting = phase.kind === 'countdown';
  useEffect(() => {
    if (!counting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [counting, cancel]);

  // While recording: the clock, the 5-minute stop, and a stop that saves when
  // the camera goes away (unplugged, another app, an iPhone sent to the
  // background mutes it).
  const recordingFrom = phase.kind === 'recording' ? phase.t0 : null;
  const recording = recordingFrom !== null;
  useEffect(() => {
    if (recordingFrom === null) return;
    const since = () => performance.now() - recordingFrom;
    const tick = setInterval(() => setElapsed(since() / 1000), 250);
    const limit = setTimeout(stopRecording, DIARY_VIDEO_MS_MAX - since());
    const track = stream.current?.getVideoTracks()[0];
    let muted: ReturnType<typeof setTimeout> | undefined;
    const onMute = () => {
      clearTimeout(muted);
      muted = setTimeout(stopRecording, 2000);
    };
    const onUnmute = () => clearTimeout(muted);
    track?.addEventListener('ended', stopRecording);
    track?.addEventListener('mute', onMute);
    track?.addEventListener('unmute', onUnmute);
    return () => {
      clearInterval(tick);
      clearTimeout(limit);
      clearTimeout(muted);
      track?.removeEventListener('ended', stopRecording);
      track?.removeEventListener('mute', onMute);
      track?.removeEventListener('unmute', onUnmute);
    };
  }, [recordingFrom, stopRecording]);

  // The screen stays on from the start of recording until it is saved or fails.
  const awake = recording || phase.kind === 'saving';
  useEffect(() => {
    if (!awake || !navigator.wakeLock) return;
    let live = true;
    let sentinel: WakeLockSentinel | null = null;
    navigator.wakeLock.request('screen').then(
      (s) => {
        if (live) sentinel = s;
        else void s.release().catch(() => {});
      },
      // Refused (low battery, a hidden tab): the screen may sleep; recording goes on.
      () => {}
    );
    return () => {
      live = false;
      void sentinel?.release().catch(() => {});
    };
  }, [awake]);

  // Counting down, recording and saving hold the idle lock off, even when the
  // page comes back from the background after its 15 minutes.
  const busy = counting || awake;
  useEffect(() => {
    if (!busy) return;
    const mark = latest.current.onBusy;
    mark(true);
    return () => mark(false);
  }, [busy]);

  // Leaving the page while recording or saving asks first. A take held
  // after that is DiaryApp's to guard, locked or not.
  useEffect(() => {
    if (!awake) return;
    const ask = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [awake]);

  // Focus follows the one control each step leads with.
  useEffect(() => {
    if (phase.kind === 'countdown') cancelButton.current?.focus();
    else if (phase.kind === 'recording') stopButton.current?.focus();
    else if (
      phase.kind === 'ready' &&
      (document.activeElement === null || document.activeElement === document.body)
    )
      startButton.current?.focus();
  }, [phase.kind]);

  // The take's first frame on the stage while saving or failed, and its file
  // behind "save a copy": blob: URLs, revoked as soon as they are not shown.
  const showsTake = phase.kind === 'saving' || phase.kind === 'failed';
  useEffect(() => {
    const img = still.current;
    if (!showsTake || !take?.poster || !img) return;
    const url = URL.createObjectURL(take.poster.blob);
    img.src = url;
    return () => {
      img.removeAttribute('src');
      URL.revokeObjectURL(url);
    };
  }, [showsTake, take]);

  const offersCopy = phase.kind === 'failed' && !confirming;
  useEffect(() => {
    const link = copyLink.current;
    if (!offersCopy || !take || !link) return;
    const url = URL.createObjectURL(take.blob);
    link.href = url;
    return () => {
      link.removeAttribute('href');
      URL.revokeObjectURL(url);
    };
  }, [offersCopy, take]);

  /** Opens the camera again from a button: asking at once, then `next`. */
  function reopen(next: 'countdown' | 'ready') {
    countdowns.current++;
    setPhase({ kind: 'asking' });
    openCamera(next);
  }

  function chooseCamera(choice: Choice) {
    try {
      localStorage.setItem(CAMERA_KEY, JSON.stringify(choice));
    } catch {
      // Storage turned off: the choice holds until the page closes.
    }
    reopen('ready');
  }

  function discard() {
    setConfirming(false);
    if (take) onDrop(take);
    reopen('ready');
  }

  const stage = showsTake && take ? { w: take.w, h: take.h } : size;
  const w = stage && stage.w > 0 && stage.h > 0 ? stage.w : 16;
  const h = stage && stage.w > 0 && stage.h > 0 ? stage.h : 9;
  const percent =
    phase.kind === 'saving' && phase.total > 0
      ? Math.round((phase.done / phase.total) * 100)
      : 0;
  const away = recording || showsTake;

  const cameraControl = flip ? (
    <button
      type="button"
      className={`${QUIET_BUTTON} min-h-11`}
      onClick={() => chooseCamera({ facingMode: flip })}
    >
      {flip === 'environment' ? 'back camera' : 'front camera'}
    </button>
  ) : cameras.length >= 2 ? (
    <select
      aria-label="camera"
      value={cameraId}
      onChange={(e) => chooseCamera({ deviceId: e.currentTarget.value })}
      className={`min-h-11 max-w-48 truncate rounded-md border border-gray-200 bg-transparent px-2 text-sm text-gray-600 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-300 ${FOCUS_RING}`}
    >
      {cameras.map((c) => (
        <option key={c.id} value={c.id}>
          {c.label}
        </option>
      ))}
    </select>
  ) : null;

  return (
    <main className="mx-auto max-w-[1100px] px-4 pt-3 pb-8 sm:px-6 sm:pt-4">
      <h1 className="sr-only">record</h1>
      <header className="mb-3 flex items-baseline justify-between">
        <button
          type="button"
          className={`${QUIET_BUTTON} -ml-2 ${away ? 'invisible' : ''}`}
          onClick={onLeave}
        >
          diary
        </button>
        <button
          type="button"
          className={`${QUIET_BUTTON} -mr-2 ${away ? 'invisible' : ''}`}
          onClick={onLock}
        >
          lock
        </button>
      </header>

      <div
        className="mx-auto"
        style={{ maxWidth: `calc(min(100dvh - 190px, 620px) * ${w / h})` }}
      >
        <div
          className="relative w-full overflow-hidden rounded-2xl bg-zinc-900"
          style={{ aspectRatio: `${w} / ${h}` }}
          // A tap on the picture cancels the countdown too.
          onClick={counting ? cancel : undefined}
        >
          <video
            ref={preview}
            autoPlay
            muted
            playsInline
            aria-hidden="true"
            className={`absolute inset-0 h-full w-full object-cover ${mirror ? '-scale-x-100' : ''}`}
            onLoadedMetadata={(e) => {
              const el = e.currentTarget;
              if (el.videoWidth > 0) setSize({ w: el.videoWidth, h: el.videoHeight });
            }}
            onResize={(e) => {
              const el = e.currentTarget;
              if (el.videoWidth > 0) setSize({ w: el.videoWidth, h: el.videoHeight });
            }}
          />
          {showsTake && (
            <>
              {take?.poster && (
                <img
                  ref={still}
                  alt=""
                  className="absolute inset-0 h-full w-full object-cover"
                />
              )}
              <div aria-hidden="true" className="absolute inset-0 bg-zinc-950/55" />
            </>
          )}
          <div
            aria-live="assertive"
            className="pointer-events-none absolute inset-0 flex items-center justify-center font-medium text-white tabular-nums"
            style={{ fontSize: 'clamp(96px, 22vw, 180px)' }}
          >
            {phase.kind === 'countdown' ? phase.n : ''}
          </div>
        </div>
      </div>

      {(phase.kind === 'countdown' || phase.kind === 'ready' || recording) && (
        <>
          <div className="mt-4 grid min-h-16 grid-cols-[1fr_auto_1fr] items-center gap-4">
            <span className={SIDE}>
              {phase.kind === 'countdown'
                ? `starts in ${phase.n}`
                : `${clock(recording ? elapsed : 0)} / ${MAX_CLOCK}`}
            </span>
            {phase.kind === 'countdown' ? (
              <button
                ref={cancelButton}
                type="button"
                className={BOX_BUTTON}
                onClick={cancel}
              >
                cancel
              </button>
            ) : recording ? (
              <button
                ref={stopButton}
                type="button"
                aria-label="stop and save"
                className={ROUND}
                onClick={pressStop}
              >
                <span
                  aria-hidden="true"
                  className="size-[22px] rounded-[5px] bg-red-600"
                />
              </button>
            ) : (
              <button
                ref={startButton}
                type="button"
                aria-label="start recording"
                className={ROUND}
                onClick={startRecording}
              >
                <span aria-hidden="true" className="size-6 rounded-full bg-red-600" />
              </button>
            )}
            <div className="flex justify-end">
              {recording ? (
                <span className={`${SIDE} inline-flex items-center gap-2`}>
                  <span aria-hidden="true" className="size-2 rounded-full bg-red-600" />
                  recording
                </span>
              ) : (
                cameraControl
              )}
            </div>
          </div>
          {!recording && fullness !== null && (
            <p className={`${SIDE} mt-1 text-center`}>storage is {fullness}% full.</p>
          )}
        </>
      )}

      {phase.kind === 'saving' && (
        <div className="mt-4 min-h-16 pt-3">
          <div
            role="progressbar"
            aria-label="saving the video"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            className="h-0.5 bg-gray-200 dark:bg-zinc-800"
          >
            <div
              className="h-full bg-gray-800 dark:bg-zinc-200 transition-[width]"
              style={{ width: `${percent}%` }}
            />
          </div>
          <div className={`${SIDE} mt-2 flex justify-between gap-4`}>
            <span>saving… {percent}%</span>
            <span>keep this tab open</span>
          </div>
        </div>
      )}

      {phase.kind === 'failed' && (
        <div className="mt-4 flex min-h-16 flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <p
            role="alert"
            className="text-sm leading-relaxed text-gray-500 dark:text-zinc-400"
          >
            {FAILED_TEXT[phase.why]}
          </p>
          {confirming ? (
            <div
              role="group"
              aria-label="discard the recording"
              className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm text-gray-500 dark:text-zinc-400"
            >
              <span>discard this recording for good?</span>
              <span className="flex items-baseline gap-x-4">
                <button type="button" className={DANGER_ACTION} onClick={discard}>
                  yes, discard
                </button>
                <button
                  type="button"
                  className={INLINE_ACTION}
                  onClick={() => setConfirming(false)}
                >
                  keep
                </button>
              </span>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              {phase.why !== 'too-big' && take && (
                <button type="button" className={BOX_BUTTON} onClick={() => save(take)}>
                  try again
                </button>
              )}
              {take && (
                <a
                  ref={copyLink}
                  download={`video-${dayIn(take.startedAt, tz)}.${DIARY_VIDEO_EXT[take.t]}`}
                  className={`${INLINE_ACTION} underline`}
                >
                  save a copy
                </a>
              )}
              <button
                type="button"
                className={`${INLINE_ACTION} underline`}
                onClick={() => setConfirming(true)}
              >
                discard
              </button>
            </div>
          )}
        </div>
      )}

      {(phase.kind === 'asking' || phase.kind === 'blocked') && (
        <div className="mt-4 flex min-h-16 flex-col items-center justify-center gap-3 text-center">
          <p
            role={phase.kind === 'blocked' ? 'alert' : 'status'}
            className="max-w-[52ch] text-sm leading-relaxed text-gray-500 dark:text-zinc-400"
          >
            {phase.kind === 'blocked'
              ? BLOCKED_TEXT[phase.why]
              : 'allow the camera and microphone to record.'}
          </p>
          {phase.kind === 'blocked' && (
            <button
              type="button"
              className={BOX_BUTTON}
              onClick={() => reopen('countdown')}
            >
              try again
            </button>
          )}
        </div>
      )}
    </main>
  );
}
