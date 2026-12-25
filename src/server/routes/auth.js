import { LoginDelayedError } from '../auth/login.js';
import { normalizePassphrase, verifyPassword } from '../auth/password.js';
import { createSession, getSession, pruneExpiredSessions, revokeAllSessions, revokeSession } from '../auth/session.js';

export const SESSION_COOKIE = '__Host-gzt';

const MAX_DEVICE_LABEL = 80;

/** Session, login, logout and revoke-all. */
export function authRoutes(app, ctx) {
  const { db, loginGate, now, ttlMs, audit, sessionCookieOptions, noAccountHash, clearSessionCookie } = ctx;

  app.get('/api/auth/session', async (req, reply) => {
    const session = getSession(db, req.cookies[SESSION_COOKIE], { ttlMs: ttlMs(), now: now() });
    // The first request a page makes is this one: a cookie left over from a
    // session that ended is taken away here, where it is first seen.
    if (!session) clearSessionCookie(req, reply);
    const csrfToken = await reply.generateCsrf();
    return { authenticated: Boolean(session), csrfToken };
  });

  app.post('/api/auth/login', async (req, reply) => {
    try {
      loginGate.assertAllowed();
    } catch (err) {
      if (err instanceof LoginDelayedError) {
        return reply.code(429).send({ error: 'delayed', retryAfterSec: Math.ceil(err.retryAfterMs / 1000) });
      }
      throw err;
    }

    const { passphrase, device = '' } = req.body ?? {};
    const row = db.prepare('SELECT salt, hash, scrypt_n FROM account WHERE id = 1').get();
    // With no passphrase configured the check still runs, against a dummy
    // hash, so that "nothing is set up yet" cannot be told from "wrong phrase".
    const stored = row ? { salt: row.salt, hash: row.hash, n: row.scrypt_n } : noAccountHash;
    // Read the way the hidden prompt keeps it: without the whitespace at either end.
    const matches = verifyPassword(normalizePassphrase(passphrase), stored);
    if (!row || !matches) {
      loginGate.registerFailure();
      audit(req, 'login.fail');
      return reply.code(401).send({ error: 'bad passphrase' });
    }

    loginGate.registerSuccess();
    pruneExpiredSessions(db, now());
    const session = createSession(db, {
      ttlMs: ttlMs(),
      via: req.gztKind === 'remote' ? 'access' : 'local',
      device: String(device).slice(0, MAX_DEVICE_LABEL),
      now: now(),
    });
    reply.setCookie(SESSION_COOKIE, session.token, sessionCookieOptions);
    audit(req, 'login.ok');
    const csrfToken = await reply.generateCsrf();
    return { authenticated: true, csrfToken, expiresAt: session.expiresAt };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    revokeSession(db, req.cookies[SESSION_COOKIE]);
    reply.clearCookie(SESSION_COOKIE, sessionCookieOptions);
    return { authenticated: false };
  });

  app.post('/api/auth/revoke-all', async (req, reply) => {
    const revoked = revokeAllSessions(db);
    reply.clearCookie(SESSION_COOKIE, sessionCookieOptions);
    audit(req, 'session.revoke-all', String(revoked));
    return { revoked };
  });
}
