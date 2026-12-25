import { createHash, randomBytes } from 'node:crypto';

/** Sessions are stored by the sha256 of their token, never by the token itself. */
export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ ttlMs: number, via: string, device?: string, now: number }} options
 * @returns {{ token: string, expiresAt: number }}
 */
export function createSession(db, { ttlMs, via, device = '', now }) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = now + ttlMs;
  db.prepare('INSERT INTO sessions (token_hash, created_at, expires_at, via, device) VALUES (?, ?, ?, ?, ?)').run(
    hashToken(token),
    now,
    expiresAt,
    via,
    device,
  );
  return { token, expiresAt };
}

/**
 * How long a session's expiry is left as it is between two slides. A page
 * asks for many things at once and each asking carries the session; a write
 * for each would wait, with the whole main thread, whenever the importing
 * thread holds the database for a batch (measured: up to four seconds during
 * the first import).
 */
const SLIDE_MS = 60_000;

/**
 * Looks a session up and slides its expiry to `now + ttlMs`, written down
 * at most once a minute: the rest of the time it is less than a minute behind.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} token
 * @param {{ ttlMs: number, now: number }} options
 * @returns {{ tokenHash: string, expiresAt: number, via: string, device: string } | null}
 */
export function getSession(db, token, { ttlMs, now }) {
  if (typeof token !== 'string' || token.length < 20) return null;
  const tokenHash = hashToken(token);
  const row = db.prepare('SELECT expires_at, via, device FROM sessions WHERE token_hash = ?').get(tokenHash);
  if (!row || row.expires_at <= now) return null;
  const expiresAt = now + ttlMs;
  if (expiresAt - row.expires_at >= SLIDE_MS) db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(expiresAt, tokenHash);
  return { tokenHash, expiresAt, via: row.via, device: row.device };
}

/**
 * Removes the sessions that are over, by the rule that refuses them. Called
 * when the workbench starts and after each sign-in, so that a row never
 * outlives its session for long. It is never called for a request that
 * carries no session: anyone could then make the workbench write.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} now
 * @returns {number} how many sessions were removed
 */
export function pruneExpiredSessions(db, now) {
  return Number(db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now).changes);
}

/** @param {import('node:sqlite').DatabaseSync} db @param {string} token @returns {boolean} */
export function revokeSession(db, token) {
  if (typeof token !== 'string') return false;
  return Number(db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token)).changes) > 0;
}

/** @param {import('node:sqlite').DatabaseSync} db @returns {number} */
export function revokeAllSessions(db) {
  return Number(db.prepare('DELETE FROM sessions').run().changes);
}
