import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Appends one entry to the audit table. The table is append-only.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ at: number, actor: string, action: string, target?: string, ip?: string, detail?: string }} entry
 */
export function recordAudit(db, { at, actor, action, target = '', ip = '', detail = '' }) {
  db.prepare('INSERT INTO audit_log (at, actor, action, target, ip, detail) VALUES (?, ?, ?, ?, ?, ?)').run(
    at,
    actor,
    action,
    target,
    ip,
    detail,
  );
}

/** Newest first. @param {import('node:sqlite').DatabaseSync} db @param {{ limit: number }} options */
export function listAudit(db, { limit }) {
  return db.prepare('SELECT id, at, actor, action, target, ip, detail FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
}

/**
 * Appends one entry to the audit file of its month, `audit-<year>-<month>.jsonl`
 * (local time). The file is never rotated or deleted.
 * @param {string} dir
 * @returns {string} the file written to
 */
export function appendAuditFile(dir, entry) {
  mkdirSync(dir, { recursive: true });
  const at = new Date(entry.at);
  const month = String(at.getMonth() + 1).padStart(2, '0');
  const file = path.join(dir, `audit-${at.getFullYear()}-${month}.jsonl`);
  appendFileSync(file, JSON.stringify(entry) + '\n');
  return file;
}
