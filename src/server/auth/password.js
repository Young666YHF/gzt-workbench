import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/** scrypt parameters fixed by the spec. maxmem is raised because N=32768 with r=8 needs 32 MiB. */
export const SCRYPT = Object.freeze({
  N: 32768,
  r: 8,
  p: 1,
  keylen: 64,
  saltBytes: 16,
  maxmem: 64 * 1024 * 1024,
});

/** Whitespace at either end, and the characters that join or direct text without being seen: nothing to type, nothing to see. */
const NOTHING_AT_EITHER_END = /^[\s\p{Cf}]+|[\s\p{Cf}]+$/gu;

/**
 * A passphrase as the workbench keeps and compares it: the text without the
 * whitespace at either end, and without the invisible characters that can
 * ride along with a copy from elsewhere. It is applied the same way when a
 * passphrase is set and when one is given, so that what the hidden prompt
 * keeps is exactly what the sign-in page takes, whichever way a paste or a
 * keyboard padded it. Anything that is not a string reads as the empty
 * passphrase.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizePassphrase(value) {
  return typeof value === 'string' ? value.replace(NOTHING_AT_EITHER_END, '') : '';
}

/**
 * A passphrase in characters. A character outside the basic plane (an emoji,
 * a rare ideograph) takes two UTF-16 code units; `length` would count it
 * twice and let half as many of them past a minimum.
 * @param {string} passphrase
 * @returns {number}
 */
export function passphraseLength(passphrase) {
  return Array.from(passphrase).length;
}

/**
 * Hashes a passphrase with a fresh random salt.
 * @param {string} passphrase
 * @returns {{ salt: Uint8Array, hash: Uint8Array, n: number }}
 */
export function hashPassword(passphrase) {
  const salt = randomBytes(SCRYPT.saltBytes);
  const hash = scryptSync(passphrase, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem,
  });
  return { salt, hash, n: SCRYPT.N };
}

/**
 * Checks a passphrase against a stored hash in constant time.
 * @param {string} passphrase
 * @param {{ salt: Uint8Array, hash: Uint8Array, n: number }} stored
 * @returns {boolean}
 */
export function verifyPassword(passphrase, stored) {
  const { salt, hash, n } = stored;
  const candidate = scryptSync(passphrase, salt, hash.length, {
    N: n,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem,
  });
  return hash.length === candidate.length && timingSafeEqual(hash, candidate);
}
