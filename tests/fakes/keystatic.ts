// Stands in for both @keystatic/next/route-handler and keystatic.config.ts:
// the inner Keystatic handler records that it was reached, and the config is
// an empty object it never reads.
export const innerCalls: string[] = [];

export function makeRouteHandler() {
  const handle = (method: string) => async () => {
    innerCalls.push(method);
    return Response.json({ inner: true });
  };
  return { GET: handle('GET'), POST: handle('POST') };
}

const config = {};
export default config;
