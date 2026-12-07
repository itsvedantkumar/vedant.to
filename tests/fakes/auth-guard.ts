// Stands in for @/lib/auth/guard: requireAdmin answers `guard.auth`, and the
// request checks always pass (tests/guard.test.ts covers the real ones).
import type { AdminGranted } from '@/lib/auth/guard';

export const guard: { auth: AdminGranted | null } = { auth: null };

export function checkOrigin(): boolean {
  return true;
}

export function checkOriginOrAbsent(): boolean {
  return true;
}

export function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export async function requireAdmin(): Promise<AdminGranted | null> {
  return guard.auth;
}
