// The four groups the screens show (loyalty, reads, depth, source), saved to
// PostHog one way so its own cohorts can use them. Nothing here is read back
// to decide anything: the read works the groups out again on every load, and
// what a visitor is (`visitor_kind`) and their network are the visit's alone.
import { setPersonProperties, type PersonUpdate } from '@/lib/posthog/capture';
import type { Visitor, Visitors } from '@/lib/visitors/read';

const SAVE_MAX = 500;
const SENT_MAX = 2000;

const GROUPS = [
  ['visitor_loyalty', 'loyalty'],
  ['visitor_reads', 'reads'],
  ['visitor_depth', 'depth'],
  ['visitor_source', 'source'],
] as const satisfies readonly (readonly [string, keyof Visitor['groups']])[];

/**
 * Per id, the change set last sent, as JSON, oldest first: a reload before
 * PostHog has taken the last one in (it can lag minutes) sends nothing again.
 * Memory only, at most `SENT_MAX` ids.
 */
const sent = new Map<string, string>();

/**
 * Sends each visitor's groups that differ from what PostHog holds, newest
 * visitors first, at most 500 a load (the rest follow on later loads), as one
 * batch. True when nothing needed saving or PostHog took it; a failure is
 * logged by `setPersonProperties` and answered false. Never throws.
 */
export async function saveGroups(read: Visitors): Promise<boolean> {
  const updates: (PersonUpdate & { memo: string })[] = [];
  for (const v of read.visitors) {
    if (updates.length === SAVE_MAX) break;
    const set: Record<string, string> = {};
    let changed = false;
    for (const [key, group] of GROUPS) {
      if (v.groups[group] === v[group]) continue;
      set[key] = v[group];
      changed = true;
    }
    if (!changed) continue;
    const memo = JSON.stringify(set);
    if (sent.get(v.id) !== memo) updates.push({ id: v.id, set, memo });
  }
  if (updates.length === 0) return true;

  const saved = await setPersonProperties(updates.map(({ id, set }) => ({ id, set })));
  if (saved) {
    for (const { id, memo } of updates) {
      sent.delete(id);
      sent.set(id, memo);
    }
    for (const id of sent.keys()) {
      if (sent.size <= SENT_MAX) break;
      sent.delete(id);
    }
  }
  return saved;
}
