// Stands in for @/lib/webauthn/store: removeCredential records its arguments
// and answers `store.removeResult`.
export const store: {
  removeResult: 'removed' | 'last' | 'missing';
  removeCalls: [string, boolean][];
} = { removeResult: 'removed', removeCalls: [] };

export async function removeCredential(
  id: string,
  allowLast: boolean
): Promise<'removed' | 'last' | 'missing'> {
  store.removeCalls.push([id, allowLast]);
  return store.removeResult;
}

export function isRedisUnavailable(): boolean {
  return false;
}

export async function listCredentials(): Promise<never[]> {
  return [];
}
