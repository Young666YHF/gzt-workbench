import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { mailPath, writeRawAtomically } from '../../src/sync/mail/files.js';
import { fixture } from '../helpers.js';

const root = () => fixture('mail-raw');

test('a raw message path is made of a folder hash and server numbers, never its folder name or a subject', async () => {
  const target = mailPath(root(), '../Private Folder', '7', 42);
  assert.equal(target.endsWith('7-42.eml'), true);
  assert.equal(target.includes('Private'), false);
  assert.equal(target.includes('..'), false);
  assert.throws(() => mailPath(root(), 'INBOX', '../7', 42), /uidvalidity/);
  assert.throws(() => mailPath(root(), 'INBOX', '7', 0), /uid/);
  const source = Readable.from([Buffer.from('first '), Buffer.from('second')]);
  await writeRawAtomically(fixture('mail-raw-tmp'), target, source);
  assert.deepEqual(readFileSync(target), Buffer.from('first second'));
});

test('a failed or oversized stream leaves the old target intact and keeps its partial slot, never deleting it', async () => {
  const target = mailPath(root(), 'INBOX', '7', 43);
  await writeRawAtomically(fixture('mail-raw-tmp'), target, Readable.from([Buffer.from('old')]));
  const broken = new Readable({ read() { this.push(Buffer.from('new')); this.destroy(new Error('made-up stream failure')); } });
  await assert.rejects(writeRawAtomically(fixture('mail-raw-tmp'), target, broken), /made-up stream failure/);
  assert.deepEqual(readFileSync(target), Buffer.from('old'));
  await assert.rejects(writeRawAtomically(fixture('mail-raw-tmp'), target, Readable.from([Buffer.alloc(20)]), { maxBytes: 10 }), /too large/);
  assert.deepEqual(readFileSync(target), Buffer.from('old'));
});
