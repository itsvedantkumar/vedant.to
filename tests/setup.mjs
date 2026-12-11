// Test preload, loaded via `--import` before the test files run.
// Registers the "@/*" alias, next/* and .tsx hooks, and stub().
import './alias-hook.mjs';

// Tests never reach live services, whatever the shell or the Vercel build
// exports. A test that needs one of these sets it itself.
const LIVE =
  /^(UPSTASH_|RESEND_|R2_|KEYSTATIC_|WHISPER_|PROXYCHECK_|VERCEL_|POSTHOG_|DIARY_)|^(UPLOAD_SECRET|REDACTED_LINES)$/;
for (const key of Object.keys(process.env)) if (LIVE.test(key)) delete process.env[key];
process.env.NODE_ENV = 'test';
