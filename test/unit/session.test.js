import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSession,
  getSession,
  hashToken,
  pruneExpiredSessions,
  revokeAllSessions,
  revokeSession,
} from '../../src/server/auth/session.js';
import { migrated } from '../helpers.js';

const TTL = 30 * 86400_000;
const NOW = Date.UTC(2026, 11, 2, 4);

test('pruneExpiredSessions removes the sessions that are over, by the same rule that refuses them', () => {
  const db = migrated();
  const over = createSession(db, { ttlMs: TTL, via: 'local', now: NOW });
  // One that expires exactly at the moment of pruning is refused by getSession, so it goes too.
  const justOver = createSession(db, { ttlMs: TTL, via: 'access', now: NOW + 1000 });
  const current = createSession(db, { ttlMs: TTL, via: 'local', now: NOW });
  const at = NOW + TTL + 1000;
  // Still in use a minute before the others run out, so its expiry has moved past the moment of pruning.
  getSession(db, current.token, { ttlMs: TTL, now: NOW + 61000 });
  assert.equal(getSession(db, justOver.token, { ttlMs: TTL, now: at }), null);
  assert.equal(pruneExpiredSessions(db, at), 2);
  assert.deepEqual(db.prepare('select token_hash from sessions').all().map((row) => row.token_hash), [hashToken(current.token)]);
  assert.equal(getSession(db, over.token, { ttlMs: TTL, now: at }), null);
  // Nothing is left to remove, and a moment before any of them is over removes nothing.
  assert.equal(pruneExpiredSessions(db, at), 0);
});

test('only the token hash is stored, and the raw token is accepted', () => {
  const db = migrated();
  const s = createSession(db, { ttlMs: TTL, via: 'local', device: 'edge', now: NOW });
  const row = db.prepare('select token_hash from sessions').get();
  assert.equal(row.token_hash, hashToken(s.token));
  assert.notEqual(row.token_hash, s.token);
  assert.equal(getSession(db, s.token, { ttlMs: TTL, now: NOW + 1000 }).tokenHash, row.token_hash);
});

test('access slides the expiry forward; an expired or unknown token is rejected', () => {
  const db = migrated();
  const s = createSession(db, { ttlMs: TTL, via: 'local', now: NOW });
  const later = NOW + 20 * 86400_000;
  assert.equal(getSession(db, s.token, { ttlMs: TTL, now: later }).expiresAt, later + TTL);
  assert.equal(getSession(db, s.token, { ttlMs: TTL, now: later + TTL + 1 }), null);
  assert.equal(getSession(db, 'not-a-token', { ttlMs: TTL, now: NOW }), null);
});

test('revokeSession removes one and revokeAllSessions removes the rest', () => {
  const db = migrated();
  const a = createSession(db, { ttlMs: TTL, via: 'local', now: NOW });
  createSession(db, { ttlMs: TTL, via: 'local', now: NOW });
  createSession(db, { ttlMs: TTL, via: 'access', now: NOW });
  assert.equal(revokeSession(db, a.token), true);
  assert.equal(getSession(db, a.token, { ttlMs: TTL, now: NOW }), null);
  assert.equal(revokeAllSessions(db), 2);
  assert.equal(db.prepare('select count(*) as n from sessions').get().n, 0);
});

test('the expiry slides forward at most once a minute: a page that asks for many things at once is not a write for each of them', () => {
  const db = migrated();
  const s = createSession(db, { ttlMs: TTL, via: 'local', now: NOW });
  const stored = () => db.prepare('select expires_at from sessions').get().expires_at;
  for (const later of [1000, 30000, 59999]) {
    assert.equal(getSession(db, s.token, { ttlMs: TTL, now: NOW + later }).expiresAt, NOW + later + TTL, 'the caller is told where the session now ends');
    assert.equal(stored(), NOW + TTL, `nothing is written ${later} milliseconds after it was made`);
  }
  getSession(db, s.token, { ttlMs: TTL, now: NOW + 60000 });
  assert.equal(stored(), NOW + 60000 + TTL, 'a minute on, the expiry is written again');
  getSession(db, s.token, { ttlMs: TTL, now: NOW + 119000 });
  assert.equal(stored(), NOW + 60000 + TTL);
  getSession(db, s.token, { ttlMs: TTL, now: NOW + 120000 });
  assert.equal(stored(), NOW + 120000 + TTL);
});
