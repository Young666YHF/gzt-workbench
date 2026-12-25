import { appendAuditFile, recordAudit } from '../audit.js';
import { hashPassword, normalizePassphrase, passphraseLength } from './password.js';
import { revokeAllSessions } from './session.js';

/**
 * Shortest passphrase the workbench takes. Ten characters: the owner chose
 * that on 2026-12-03, over the sixteen the spec first named. app.json may ask
 * for more, never for less.
 */
export const MIN_PASSPHRASE_LENGTH = 10;

/** @param {import('node:sqlite').DatabaseSync} db @returns {boolean} */
export function hasPassword(db) {
  return Boolean(db.prepare('SELECT 1 AS present FROM account WHERE id = 1').get());
}

/**
 * Stores a new passphrase, ends every existing session and records the
 * change, so that a passphrase set or reset on this machine always starts
 * from a clean slate and always leaves a trace. The three are one transaction:
 * they stand or fall together.
 *
 * The passphrase is kept without the whitespace at either end, and its length
 * is counted there, in characters.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ passphrase: string, now: number, auditDir?: string, minLength?: number }} options
 *   `auditDir`, when given, also receives the record in its monthly file;
 *   `minLength`, when given, is the shortest length taken in place of the
 *   default. It can only raise it: however this is called, the floor holds.
 * @returns {{ updatedAt: number }}
 * @throws {Error} naming the minimum length when the passphrase is shorter
 */
export function setPassword(db, { passphrase, now, auditDir, minLength }) {
  const shortest = MIN_PASSPHRASE_LENGTH;
  const least = Number.isSafeInteger(minLength) && minLength > shortest ? minLength : shortest;
  const normalized = normalizePassphrase(passphrase);
  if (passphraseLength(normalized) < least) {
    throw new Error(`the passphrase must be at least ${least} characters long`);
  }
  const { salt, hash, n } = hashPassword(normalized);
  // The record says that the passphrase was set, and when; never what it is.
  const entry = { at: now, actor: 'user', action: 'password.set', target: '', ip: '', detail: '' };
  db.exec('BEGIN');
  try {
    db.prepare(
      `INSERT INTO account (id, salt, hash, scrypt_n, updated_at) VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        salt = excluded.salt, hash = excluded.hash, scrypt_n = excluded.scrypt_n, updated_at = excluded.updated_at`,
    ).run(salt, hash, n, now);
    revokeAllSessions(db);
    recordAudit(db, entry);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  if (auditDir !== undefined) appendAuditFile(auditDir, entry);
  return { updatedAt: now };
}
