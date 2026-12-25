import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { createLogger, sanitizeError } from '../../src/logging/log.js';
import { fixture } from '../helpers.js';

test('sanitizeError removes quoted content and keeps at most 200 characters', () => {
  const out = sanitizeError(new Error('connect failed for "someone@example.com" with "secret123"'));
  assert.ok(out.includes('connect failed'));
  assert.ok(!out.includes('someone'));
  assert.ok(!out.includes('secret123'));
  assert.equal(sanitizeError(new Error('x'.repeat(5000))).length, 200);
});

test('every log line is JSON with time, level and msg', () => {
  const dir = fixture('logs');
  const log = createLogger({ dir, maxBytes: 1024 * 1024, slots: 5 });
  log.info('started', { port: 17800 });
  log.close();
  const line = JSON.parse(readFileSync(path.join(dir, 'app.log'), 'utf8').trim().split('\n').at(-1));
  assert.equal(line.level, 'info');
  assert.equal(line.msg, 'started');
  assert.equal(line.port, 17800);
  assert.equal(typeof line.time, 'string');
});

test('the logger rotates by renaming into a fixed number of slots and never deletes', () => {
  const dir = fixture('logs-small');
  const log = createLogger({ dir, maxBytes: 2048, slots: 3 });
  for (let i = 0; i < 120; i += 1) log.info('line ' + i + ' ' + 'p'.repeat(60));
  log.close();
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('app.log')).sort(), ['app.log', 'app.log.1', 'app.log.2']);
  assert.ok(existsSync(path.join(dir, 'app.log.2')));
});
