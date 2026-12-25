import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { appendAuditFile, listAudit, recordAudit } from '../../src/server/audit.js';
import { fixture, migrated } from '../helpers.js';

const NOW = new Date(2026, 11, 2, 12, 0, 0).getTime();

test('audit entries are appended and listed newest first', () => {
  const db = migrated();
  recordAudit(db, { at: NOW, actor: 'local', action: 'login.fail', ip: '127.0.0.1' });
  recordAudit(db, { at: NOW + 1, actor: 'local', action: 'login.ok', ip: '127.0.0.1' });
  assert.deepEqual(listAudit(db, { limit: 10 }).map((e) => e.action), ['login.ok', 'login.fail']);
});

test('each entry also lands in the monthly audit file', () => {
  const file = appendAuditFile(fixture('audit'), { at: NOW, actor: 'local', action: 'login.ok', target: '', ip: '127.0.0.1', detail: '' });
  assert.equal(path.basename(file), 'audit-2026-12.jsonl');
  const last = readFileSync(file, 'utf8').trim().split('\n').at(-1);
  assert.equal(JSON.parse(last).action, 'login.ok');
});
