// Stands in for lib/dashboard/session.ts in the analytics page and live route
// tests: records each session check and refuses when a test sets
// `session.signedIn = false`, the way the real page check's redirect() throws
// and the real route check answers false.
export const session = { signedIn: true, checked: [] as string[] };

export async function requireDashboardSession(path: string): Promise<void> {
  session.checked.push(path);
  if (!session.signedIn) throw new Error(`redirect to sign-in from ${path}`);
}

export async function hasDashboardSession(): Promise<boolean> {
  session.checked.push('hasDashboardSession');
  return session.signedIn;
}
