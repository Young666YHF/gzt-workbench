// Short-lived tokens for one resource of one session: the pictures of a mail document, which is shown in a
// sandboxed frame and so carries no session of its own. A token is signed, not encrypted: whoever holds it can read
// what it names. Nothing in it is a credential on its own — the session is named by the hash of its token, which
// cannot be turned back into the token — and it is checked again, resource by resource, when it is used.
import { randomBytes } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';

/** How long a resource token is good for. */
export const RESOURCE_TOKEN_MS = 10 * 60 * 1000;
const AUDIENCE = 'gzt-mail-resource';
const ISSUER = 'gzt';
const KEY_SETTING = 'mail.resourceKey';
const ALGORITHMS = ['HS256'];

/**
 * The key resource tokens are signed with: made once, kept in the settings table, and of this database alone.
 * It is derived from nothing else that is kept there.
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {Uint8Array}
 */
export function resourceKey(db) {
  const kept = db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY_SETTING)?.value;
  if (typeof kept === 'string' && /^[0-9a-f]{64}$/.test(kept)) return Buffer.from(kept, 'hex');
  const made = randomBytes(32);
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(KEY_SETTING, Buffer.from(made).toString('hex'));
  return made;
}

/**
 * Signs one resource for one session.
 * @param {{ sessionHash: string, messageId: number, kind: string, attachmentId: number, url: string }} claims
 * @param {{ key: Uint8Array, now?: number, ttlMs?: number }} options
 * @returns {Promise<string>}
 */
export async function signResourceToken(claims, { key, now = Date.now(), ttlMs = RESOURCE_TOKEN_MS }) {
  return new SignJWT({ ...claims })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(Math.floor(now / 1000))
    .setExpirationTime(Math.floor((now + ttlMs) / 1000))
    .sign(key);
}

/**
 * What a token names, or null when it is not one of this workbench's, is no longer good, or was changed.
 * Nothing it says is trusted until its signature has been checked.
 * @param {unknown} token
 * @param {{ key: Uint8Array, now?: number }} options
 * @returns {Promise<{ sessionHash: string, messageId: number, kind: string, attachmentId: number, url: string } | null>}
 */
export async function verifyResourceToken(token, { key, now = Date.now() }) {
  if (typeof token !== 'string' || token === '') return null;
  try {
    const { payload } = await jwtVerify(token, key, { algorithms: ALGORITHMS, issuer: ISSUER, audience: AUDIENCE, currentDate: new Date(now) });
    return { sessionHash: payload.sessionHash, messageId: payload.messageId, kind: payload.kind, attachmentId: payload.attachmentId, url: payload.url };
  } catch {
    return null;
  }
}
