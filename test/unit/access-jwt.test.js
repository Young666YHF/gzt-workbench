import test from 'node:test';
import assert from 'node:assert/strict';
import * as jose from 'jose';
import { createAccessVerifier } from '../../src/server/auth/access-jwt.js';

const TEAM = 'https://team.example.com';
const AUD = 'gzt';
const EMAIL = 'me@example.com';

async function fixtureVerifier() {
  const { privateKey, publicKey } = await jose.generateKeyPair('RS256', { extractable: true });
  const jwks = jose.createLocalJWKSet({ keys: [await jose.exportJWK(publicKey)] });
  const sign = (claims, { aud = AUD, iss = TEAM, exp = '5m' } = {}) => new jose.SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256' }).setIssuer(iss).setAudience(aud).setExpirationTime(exp).sign(privateKey);
  return { verifier: createAccessVerifier({ enabled: true, teamDomain: TEAM, aud: AUD, email: EMAIL, jwks }), sign };
}

test('a token for this app and this email is accepted', async () => {
  const { verifier, sign } = await fixtureVerifier();
  assert.deepEqual(await verifier.verify(await sign({ email: EMAIL })), { email: EMAIL });
});

test('wrong audience, wrong email, wrong issuer and expired tokens are rejected', async () => {
  const { verifier, sign } = await fixtureVerifier();
  assert.equal(await verifier.verify(await sign({ email: EMAIL }, { aud: 'other-app' })), null);
  assert.equal(await verifier.verify(await sign({ email: 'someone-else@example.com' })), null);
  assert.equal(await verifier.verify(await sign({ email: EMAIL }, { iss: 'https://evil.example.com' })), null);
  assert.equal(await verifier.verify(await sign({ email: EMAIL }, { exp: Math.floor(Date.now() / 1000) - 60 })), null);
});

test('a verifier that is switched off rejects everything without consulting the key set', async () => {
  let asked = false;
  const verifier = createAccessVerifier({ enabled: false, teamDomain: TEAM, aud: AUD, email: EMAIL,
    jwks: { keys: [], getKey() { asked = true; throw new Error('must not be called'); } } });
  assert.equal(await verifier.verify('a.b.c'), null);
  assert.equal(asked, false);
});
