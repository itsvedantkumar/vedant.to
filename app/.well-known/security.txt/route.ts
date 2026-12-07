import { SITE_URL, SECURITY_CONTACT_EMAIL } from '@/lib/constants';

// Static: GET runs once per build, so Expires is a year minus a day from the
// last deploy (RFC 9116 asks for less than a year) and never goes stale while
// the site keeps deploying.
export const dynamic = 'force-static';

export async function GET() {
  const expires = new Date(Date.now() + 364 * 86_400_000);
  expires.setUTCHours(0, 0, 0, 0);
  const securityTxt = `Contact: mailto:${SECURITY_CONTACT_EMAIL}
Expires: ${expires.toISOString()}
Preferred-Languages: en
Canonical: ${SITE_URL}/.well-known/security.txt
`;

  return new Response(securityTxt, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
    },
  });
}
