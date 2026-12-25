import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, SCRYPT } from '../../src/server/auth/password.js';

test('hashPassword uses scrypt with N=32768 and a 16 byte salt, and verify round-trips', () => {
  const stored = hashPassword('correct horse battery staple');
  assert.equal(SCRYPT.N, 32768);
  assert.equal(stored.n, 32768);
  assert.equal(stored.salt.length, 16);
  assert.equal(stored.hash.length, 64);
  assert.equal(verifyPassword('correct horse battery staple', stored), true);
  assert.equal(verifyPassword('correct horse battery stapls', stored), false);
});

test('the salt is random, so two hashes of one passphrase differ', () => {
  assert.notDeepEqual(hashPassword('same passphrase xx').hash, hashPassword('same passphrase xx').hash);
});
