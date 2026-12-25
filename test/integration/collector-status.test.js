import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PASSPHRASE, boot, client, setTestPassphrase } from '../helpers/app.js';
import { STATUS_FILE } from '../../src/server/read/collectorStatus.js';

// A quarter past three in the afternoon on the third of December, local time.
const NOW = new Date(2026, 11, 3, 15, 17, 1).getTime();
const wecom = (patch) => ({ channel: 'wecom', status: 'ok', lastRunAt: NOW - 60000, lastOkAt: NOW, lastError: '', progress: 1, detail: {}, ...patch });

/** Where the note of the WeCom collector would be read from in this test's root; the directory is made anew on every run. */
function notesOf(config, name, content) {
  const dir = path.join(config.rootDir, 'data', 'tmp', 'test', `collector-note-${name}`);
  mkdirSync(dir, { recursive: true });
  if (content !== undefined) writeFileSync(path.join(dir, STATUS_FILE), content);
  // Read at the moment of each request, as the configuration is held: the channel is pointed at this folder.
  config.wecom.archivePath = path.join(dir, 'wxwork_chat_archive.db');
}

test('the status says what the collector of a channel last wrote, and nothing when it wrote nothing or all is well', async (t) => {
  const { app, db, config } = await boot(t, { now: () => NOW, channels: () => [wecom({})] });
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  const channel = async () => (await c.get('/api/system/status')).json().channels[0];
  const note = (state, reason) => JSON.stringify({ schema: 1, channel: 'wecom', state, reason, clientVersion: '5.0.16.6016', at: new Date(NOW - 60000).toISOString() });

  notesOf(config, 'none');
  assert.equal(Object.hasOwn(await channel(), 'collector'), false, 'no collector, nothing said');
  notesOf(config, 'ok', note('ok', ''));
  assert.equal(Object.hasOwn(await channel(), 'collector'), false, 'all is well, nothing said');
  notesOf(config, 'key', note('key_not_found', '企业微信 5.0.16.6016 暂不支持，没有找到密钥'));
  assert.deepEqual((await channel()).collector, { state: 'key_not_found', reason: '企业微信 5.0.16.6016 暂不支持，没有找到密钥' });
  notesOf(config, 'half', '{"schema":1,"state":"key_n');
  assert.equal(Object.hasOwn(await channel(), 'collector'), false, 'a half-written note is nothing');
});

test('the answer of sync-now carries the same, and the mail, which has no collector, never does', async (t) => {
  const { app, db, config } = await boot(t, {
    now: () => NOW,
    channels: () => [wecom({}), { channel: 'mail', status: 'idle', lastRunAt: 0, lastOkAt: 0, lastError: '', progress: 0, detail: {} }],
    runSync: async () => 'done',
  });
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  notesOf(config, 'sync-now', JSON.stringify({ schema: 1, channel: 'wecom', state: 'waiting_client', reason: '企业微信没有运行，登录后会在 15 分钟内自动接上', at: new Date(NOW - 60000).toISOString() }));
  const { channels } = (await c.post('/api/system/sync-now', {})).json();
  assert.deepEqual(channels.map((one) => one.collector ?? null), [{ state: 'waiting_client', reason: '企业微信没有运行，登录后会在 15 分钟内自动接上' }, null]);
});
