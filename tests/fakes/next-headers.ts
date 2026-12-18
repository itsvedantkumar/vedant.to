// Stands in for next/headers in page tests: headers() answers the request
// headers a test sets in `request.headers`. The real one throws outside a Next
// request scope.
export const request = { headers: new Headers() };

export async function headers(): Promise<Headers> {
  return request.headers;
}
