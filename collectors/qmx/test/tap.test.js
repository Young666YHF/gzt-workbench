import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers.js';
import * as tap from '../collector/tap.js';

function make(options = {}) {
  const tapDir = options.tapDir || tmpDir('tap');
  const instance = tap.createArchiveTap({ tapDir, noProcessHooks: true, ...options });
  return { instance, tapDir, file: (name) => path.join(tapDir, name) };
}

async function waitFor(predicate, ms = 4000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(predicate(), 'condition was not reached in time');
}

const daily = (dir) => fs.readdirSync(dir).filter((name) => /^tap-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('a message is appended to the daily file with a sequence number, and the sequence is saved', async () => {
  const { instance, tapDir, file } = make();
  assert.equal(instance.onMessage({ targetId: 'c1', messageUId: 'M1', senderUserId: 'u2', text: 'fixture text', objectName: 'LZ:TextMsg', isText: true, sentTime: 1760000000000 },
    { myUserId: 'u1' }), true);
  await waitFor(() => instance.getStatus().written === 1);
  assert.equal(daily(tapDir).length, 1);
  const lines = fs.readFileSync(file(daily(tapDir)[0]), 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.v, 1);
  assert.equal(entry.seq, 1);
  assert.equal(entry.channel, 'engine');
  assert.equal(entry.myUserId, 'u1');
  assert.equal(entry.messageUId, 'M1');
  assert.equal(entry.targetId, 'c1');
  assert.equal(entry.text, 'fixture text');
  assert.equal(entry.isSelf, false);
  assert.equal(entry.sentTime, 1760000000000);
  assert.match(entry.capturedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(readJson(file('seq.json')).seq, 1);
  assert.equal(fs.readdirSync(tapDir).some((name) => name.endsWith('.tmp')), false, 'a temporary file was left behind');
});

test('the sequence carries on across restarts of the collector', async () => {
  const { instance, tapDir } = make();
  instance.onMessage({ targetId: 'c1', messageUId: 'M1' }, {});
  instance.onMessage({ targetId: 'c1', messageUId: 'M2' }, {});
  await waitFor(() => instance.getStatus().written === 2);
  const again = tap.createArchiveTap({ tapDir, noProcessHooks: true });
  again.onMessage({ targetId: 'c1', messageUId: 'M3' }, {});
  await waitFor(() => again.getStatus().written === 1);
  assert.equal(again.getStatus().seq, 3);
});

test('what the user sends from this computer, and what the app layer reports, are marked', () => {
  const { instance } = make();
  const n = instance.normalizeForTap;
  const own = n({ targetId: 'c1', messageUId: 'own_7', senderUserId: 'me', senderName: 'me', text: 'mine', own: true }, {});
  assert.equal(own.channel, 'own');
  assert.equal(own.isSelf, true);
  assert.equal(own.senderUserId, 'me');
  assert.equal(own.senderName, '');
  const app = n({ targetId: 'c1', messageUId: 'M9', senderUserId: 'u2', text: 'plain', appLevel: true, atMe: true }, { myUserId: 'u1' });
  assert.equal(app.channel, 'app');
  assert.equal(app.isSelf, false);
  assert.equal(app.atMe, false, 'mentions are trusted from the engine layer only');
  const echoed = n({ targetId: 'c1', messageUId: 'M8', senderUserId: 'u1', text: 'from another device', atAll: true }, { myUserId: 'u1' });
  assert.equal(echoed.isSelf, true);
  assert.equal(echoed.atAll, true);
  const doc = n({ targetId: 'c1', messageUId: 'M7', isDoc: true, docId: 'D1', docName: 'sheet.xlsx', fileName: 'f.pdf', isOffLine: true }, {});
  assert.deepEqual(doc.extra, { fileName: 'f.pdf', docName: 'sheet.xlsx', docId: 'D1', isOffLine: true });
  assert.equal(doc.isDoc, true);
});

test('records without a conversation or without a message id are not written, and are counted', async () => {
  const { instance, tapDir } = make();
  assert.equal(instance.onMessage({ messageUId: 'M1', text: 'no conversation' }, {}), false);
  assert.equal(instance.onMessage({ targetId: 'c1', text: 'no message id' }, {}), false);
  assert.equal(instance.onMessage(null, {}), false);
  assert.equal(instance.onMessage('text', {}), false);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(instance.getStatus().rejected, 4);
  assert.equal(instance.getStatus().written, 0);
  assert.deepEqual(fs.readdirSync(tapDir), []);
});

test('the queue is bounded: what does not fit is counted as dropped', async () => {
  const { instance } = make({ maxQueue: 100 });
  for (let i = 0; i < 150; i++) instance.onMessage({ targetId: 'c1', messageUId: 'M' + i }, {});
  await waitFor(() => instance.getStatus().written + instance.getStatus().dropped === 150);
  const status = instance.getStatus();
  assert.equal(status.dropped, 50);
  assert.equal(status.queued, 0);
  assert.ok(status.written <= 100);
});

test('a write that fails is counted and never throws; the queue stays bounded', async () => {
  const base = tmpDir('tap-blocked');
  const blocker = path.join(base, 'file-not-a-folder');
  fs.writeFileSync(blocker, 'x', 'utf8');
  const { instance } = make({ tapDir: path.join(blocker, 'tap') });
  for (let i = 0; i < 5; i++) instance.onMessage({ targetId: 'c1', messageUId: 'M' + i }, {});
  instance.onHello({ myUserId: 'u1', versions: { app: '1.0' } });
  instance.writeHeartbeat();
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(instance.getStatus().errors >= 1);
  assert.ok(instance.getStatus().queued <= 100);
  assert.equal(instance.getStatus().written, 0);
  assert.doesNotThrow(() => instance.flushSync());
  assert.doesNotThrow(() => instance.stop());
});

test('the heartbeat carries what the archive script reads, and nothing else', async () => {
  const statusProvider = () => ({ connected: true, myUserId: 'u1', handshake: { status: 'connected' } });
  const { instance, file } = make({ heartbeatSec: 10, statusProvider });
  instance.start();
  const health = readJson(file('health.json'));
  assert.equal(health.connected, true);
  assert.equal(health.myUserId, 'u1');
  assert.equal(health.enabled, true);
  assert.equal(health.pid, process.pid);
  assert.equal(typeof health.ts, 'number');
  assert.match(health.iso, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(health.handshake.status, 'connected');
  for (const key of ['seq', 'written', 'queued', 'dropped', 'errors', 'rejected']) assert.equal(typeof health[key], 'number', key);
  assert.equal(Object.prototype.hasOwnProperty.call(health, 'grace'), false);
  assert.equal(instance.getStatus().lastHeartbeatAt, health.iso);

  instance.onHello({ myUserId: 'u1', versions: { app: '3.17.2', electron: '31.7.6' } });
  assert.deepEqual(readJson(file('me.json')).versions, { app: '3.17.2', electron: '31.7.6' });
  assert.equal(readJson(file('me.json')).userId, 'u1');
  instance.stop();
  assert.equal(fs.readdirSync(file('')).some((name) => name.endsWith('.tmp')), false);
});

test('by default the tap flushes what is queued when the process exits', () => {
  const before = process.listenerCount('exit');
  const instance = tap.createArchiveTap({ tapDir: tmpDir('tap') });
  assert.equal(process.listenerCount('exit'), before + 1);
  instance.stop();
});

test('the status exposed to the local service names the folder and the counters', () => {
  const { instance, tapDir } = make();
  const status = instance.getStatus();
  assert.equal(status.tapDir, tapDir);
  assert.equal(status.enabled, true);
  for (const key of ['seq', 'written', 'queued', 'dropped', 'errors', 'rejected']) assert.equal(status[key], 0, key);
});

test('a tap without a folder is refused', () => {
  assert.throws(() => tap.createArchiveTap({}), /tapDir/);
  assert.throws(() => tap.createArchiveTap({ tapDir: '' }), /tapDir/);
});
