// Stands in for lib/dashboard/session.ts in the analytics page test: records
// each session check and refuses when a test sets `session.signedIn = false`,
// the way the real check's redirect() throws.
export const session = { signedIn: true, checked: [] as string[] };

export async function requireDashboardSession(path: string): Promise<void> {
  session.checked.push(path);
  if (!session.signedIn) throw new Error(`redirect to sign-in from ${path}`);
}
