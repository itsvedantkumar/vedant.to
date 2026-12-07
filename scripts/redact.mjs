// Encrypts one line for the REDACTED_LINES env var (read by /api/redact).
// Prints the full JSON map to set; merges into an existing map when
// REDACTED_LINES is also passed, and refuses a malformed one rather than drop
// its lines. The password never touches the repo.
//
//   REDACT_PASSWORD='…' [REDACTED_LINES='{…}'] node scripts/redact.mjs <id> "<text>"
//   printf '%s' "$(…)" | npx vercel env add REDACTED_LINES production --sensitive
import { encryptLine, redactedLinesSchema } from '../lib/redact.ts';

const [id, ...rest] = process.argv.slice(2);
const text = rest.join(' ').trim();
const password = process.env.REDACT_PASSWORD;
if (!id || !/^[a-z0-9-]{1,64}$/.test(id) || !text || !password) {
  console.error(
    'usage: REDACT_PASSWORD=<password> node scripts/redact.mjs <id> "<text>"'
  );
  process.exit(1);
}
const lines = existingLines(process.env.REDACTED_LINES);
lines[id] = await encryptLine(text, password);
console.log(JSON.stringify(lines));

// The printed map replaces the Vercel value, which is sensitive and cannot be
// read back, so a map that fails to parse must stop the run. The errors name
// the problem and the offending keys, never the value.
function existingLines(raw) {
  if (!raw) return {};
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error('REDACTED_LINES is not valid JSON');
  }
  const result = redactedLinesSchema.safeParse(json);
  if (!result.success) {
    const keys = result.error.issues.map((issue) => issue.path.join('.') || '(root)');
    throw new Error(
      `REDACTED_LINES does not match { id: payload } at: ${keys.join(', ')}`
    );
  }
  return result.data;
}
