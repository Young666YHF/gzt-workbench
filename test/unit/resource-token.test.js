import test from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT } from 'jose';
import { RESOURCE_TOKEN_MS, resourceKey, signResourceToken, verifyResourceToken } from '../../src/server/auth/resource-token.js';
import { migrated } from '../helpers.js';

const NOW = new Date(2026, 11, 9, 10).getTime();
const claims = { sessionHash: 'a'.repeat(64), messageId: 7, kind: 'cid', attachmentId: 12, url: 'https://images.example/pixel.png' };

test('a resource token names one resource of one session, and is good for ten minutes by the clock it is read against', async () => {
  const key = resourceKey(migrated());
  const token = await signResourceToken(claims, { key, now: NOW });
  assert.equal(typeof token, 'string');
  assert.equal(token.split('.').length, 3, 'a compact signed token');
  // What it holds can be read by anyone who holds it: it is signed, not encrypted. Nothing in it is a credential on
  // its own — the session is named by the hash of its token, which cannot be turned back into the token.
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  assert.deepEqual([payload.sessionHash, payload.messageId, payload.kind, payload.attachmentId, payload.url], ['a'.repeat(64), 7, 'cid', 12, 'https://images.example/pixel.png']);
  assert.deepEqual([payload.exp - payload.iat, RESOURCE_TOKEN_MS], [600, 600000]);
  assert.deepEqual(await verifyResourceToken(token, { key, now: NOW }), claims);
  assert.deepEqual(await verifyResourceToken(token, { key, now: NOW + RESOURCE_TOKEN_MS - 1 }), claims, 'still good a moment before the ten minutes are over');
});

test('a token is refused once it is expired, signed by another key, changed, of another audience, or not a token at all', async () => {
  const key = resourceKey(migrated());
  const token = await signResourceToken(claims, { key, now: NOW });
  const refused = async (what, withKey = key, at = NOW) => assert.equal(await verifyResourceToken(what, { key: withKey, now: at }), null);
  await refused(token, key, NOW + RESOURCE_TOKEN_MS);
  await refused(token, resourceKey(migrated()));
  const [head, body, tail] = token.split('.');
  const changed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  changed.messageId = 8;
  // The same signature over other claims: what was signed is what counts, not what the text says.
  await refused([head, Buffer.from(JSON.stringify(changed)).toString('base64url'), tail].join('.'));
  await refused(`${head}.${body}.${tail.slice(0, -2)}xx`);
  await refused('not a token');
  await refused('');
  await refused(null);
  await refused(undefined);
  const otherAudience = await new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setIssuer('gzt').setAudience('something else').setIssuedAt(Math.floor(NOW / 1000)).setExpirationTime(Math.floor(NOW / 1000) + 600).sign(key);
  await refused(otherAudience);
  // With the right key and the right audience, but made by someone else.
  const otherIssuer = await new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setIssuer('someone else').setAudience('gzt-mail-resource').setIssuedAt(Math.floor(NOW / 1000)).setExpirationTime(Math.floor(NOW / 1000) + 600).sign(key);
  await refused(otherIssuer);
});

test('the key is made once and kept in the settings table, and a fresh database gets a key of its own', () => {
  const db = migrated();
  const first = resourceKey(db);
  assert.equal(first.length, 32);
  assert.deepEqual(resourceKey(db), first);
  const stored = db.prepare("SELECT value FROM settings WHERE key = 'mail.resourceKey'").get().value;
  assert.equal(stored, Buffer.from(first).toString('hex'));
  assert.equal(stored.length, 64);
  assert.notDeepEqual(resourceKey(migrated()), first);
});
