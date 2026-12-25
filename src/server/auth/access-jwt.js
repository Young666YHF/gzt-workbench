import { jwtVerify } from 'jose';

/**
 * Verifies the access token Cloudflare Access attaches to remote requests.
 * With `enabled` false nothing is verified and nothing is asked of `jwks`:
 * the public entrance is closed, so remote requests are refused before this
 * is consulted.
 *
 * @param {{ enabled: boolean, teamDomain: string, aud: string, email: string, jwks: object }} options
 * @returns {{ verify(token: string): Promise<{ email: string } | null> }}
 */
export function createAccessVerifier({ enabled, teamDomain, aud, email, jwks }) {
  return {
    async verify(token) {
      if (!enabled || typeof token !== 'string' || token.length === 0) return null;
      try {
        const { payload } = await jwtVerify(token, jwks, { issuer: teamDomain, audience: aud });
        return payload.email === email ? { email } : null;
      } catch {
        return null;
      }
    },
  };
}
