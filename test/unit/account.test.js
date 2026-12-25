import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { listAudit } from '../../src/server/audit.js';
import { createSession, getSession } from '../../src/server/auth/session.js';
import { verifyPassword } from '../../src/server/auth/password.js';
import { hasPassword, MIN_PASSPHRASE_LENGTH, setPassword } from '../../src/server/auth/account.js';
import { fixture, migrated } from '../helpers.js';

const NOW = 1_700_000_000_000;

test('setPassword refuses a passphrase one below the minimum, takes one exactly at it, and revokes every existing session', () => {
  const db = migrated();
  assert.equal(hasPassword(db), false);
  const shortest = 'x'.repeat(MIN_PASSPHRASE_LENGTH);
  assert.throws(() => setPassword(db, { passphrase: shortest.slice(1), now: NOW }), new RegExp(String(MIN_PASSPHRASE_LENGTH)));
  assert.equal(hasPassword(db), false);
  setPassword(db, { passphrase: shortest, now: NOW });
  assert.equal(hasPassword(db), true);
  const s = createSession(db, { ttlMs: 60_000, via: 'local', now: NOW });
  assert.deepEqual(setPassword(db, { passphrase: 'another long passphrase x', now: NOW + 1 }), { updatedAt: NOW + 1 });
  assert.equal(getSession(db, s.token, { ttlMs: 60_000, now: NOW + 2 }), null);
  const { salt, hash, scrypt_n: n } = db.prepare('select salt, hash, scrypt_n from account where id = 1').get();
  assert.equal(verifyPassword('another long passphrase x', { salt, hash, n }), true);
});

test('a passphrase is kept without the whitespace at either end', () => {
  const db = migrated();
  setPassword(db, { passphrase: `  ${'correct horse battery staple'}\n`, now: NOW });
  const { salt, hash, scrypt_n: n } = db.prepare('select salt, hash, scrypt_n from account where id = 1').get();
  assert.equal(verifyPassword('correct horse battery staple', { salt, hash, n }), true);
  // What was typed around it is not part of the passphrase.
  assert.equal(verifyPassword(' correct horse battery staple ', { salt, hash, n }), false);
});

test('the minimum length counts what is left of the passphrase after its ends are trimmed', () => {
  const db = migrated();
  assert.throws(() => setPassword(db, { passphrase: ` ${'x'.repeat(MIN_PASSPHRASE_LENGTH - 1)} `, now: NOW }), new RegExp(String(MIN_PASSPHRASE_LENGTH)));
  // A caller may ask for more than the workbench asks by default, never less than it could ask.
  assert.throws(() => setPassword(db, { passphrase: 'x'.repeat(MIN_PASSPHRASE_LENGTH), now: NOW, minLength: MIN_PASSPHRASE_LENGTH + 5 }), new RegExp(String(MIN_PASSPHRASE_LENGTH + 5)));
  assert.equal(hasPassword(db), false);
  setPassword(db, { passphrase: 'x'.repeat(MIN_PASSPHRASE_LENGTH + 5), now: NOW, minLength: MIN_PASSPHRASE_LENGTH + 5 });
  assert.equal(hasPassword(db), true);
});

test('a character is counted once, however many code units it takes', () => {
  const db = migrated();
  // A key emoji takes two UTF-16 code units; it is still one character.
  const key = '🔑';
  assert.equal(key.length, 2);
  assert.throws(() => setPassword(db, { passphrase: key.repeat(MIN_PASSPHRASE_LENGTH - 1), now: NOW }), new RegExp(String(MIN_PASSPHRASE_LENGTH)));
  assert.equal(hasPassword(db), false);
  setPassword(db, { passphrase: key.repeat(MIN_PASSPHRASE_LENGTH), now: NOW });
  assert.equal(hasPassword(db), true);
  // A passphrase of nothing but whitespace is no passphrase.
  assert.throws(() => setPassword(db, { passphrase: ' \t\n'.repeat(MIN_PASSPHRASE_LENGTH), now: NOW }), new RegExp(String(MIN_PASSPHRASE_LENGTH)));
});

test('the shortest length setPassword takes is never below the floor, whatever a caller names', () => {
  const db = migrated();
  for (const minLength of [5, 0, -1, 12.5, Number.NaN]) {
    assert.throws(() => setPassword(db, { passphrase: 'x'.repeat(8), now: NOW, minLength }), new RegExp(String(MIN_PASSPHRASE_LENGTH)), String(minLength));
  }
  assert.equal(hasPassword(db), false);
});

test('characters that cannot be seen are not part of a passphrase either', () => {
  const db = migrated();
  // A zero-width space is not whitespace to trim(), and it is nothing to type or to see.
  const zeroWidth = '​';
  assert.equal(zeroWidth.trim(), zeroWidth);
  assert.throws(() => setPassword(db, { passphrase: zeroWidth.repeat(MIN_PASSPHRASE_LENGTH), now: NOW }), new RegExp(String(MIN_PASSPHRASE_LENGTH)));
  setPassword(db, { passphrase: `${zeroWidth}‎${'x'.repeat(MIN_PASSPHRASE_LENGTH)} ‍`, now: NOW });
  const { salt, hash, scrypt_n: n } = db.prepare('select salt, hash, scrypt_n from account where id = 1').get();
  assert.equal(verifyPassword('x'.repeat(MIN_PASSPHRASE_LENGTH), { salt, hash, n }), true);
});

test('setting a passphrase is recorded in the audit trail, in the table and in the monthly file', () => {
  const db = migrated();
  const auditDir = fixture('audit-account');
  setPassword(db, { passphrase: 'correct horse battery staple', now: NOW, auditDir });
  setPassword(db, { passphrase: 'another long passphrase x', now: NOW + 10, auditDir });
  assert.deepEqual(listAudit(db, { limit: 10 }).map((e) => ({ action: e.action, at: e.at, actor: e.actor })), [
    { action: 'password.set', at: NOW + 10, actor: 'user' },
    { action: 'password.set', at: NOW, actor: 'user' },
  ]);
  // The record says that the passphrase was set, never what it is.
  const month = new Date(NOW);
  const file = path.join(auditDir, `audit-${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, '0')}.jsonl`);
  const written = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).at(-1);
  assert.equal(written.action, 'password.set');
  assert.ok(!JSON.stringify(written).includes('another long passphrase x'));
});
