import test from 'node:test';
import assert from 'node:assert/strict';
import { PASSPHRASE, boot, client, setTestPassphrase } from '../helpers/app.js';

test('the status carries the limits the system page draws, taken from the configuration', async (t) => {
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  assert.deepEqual((await c.get('/api/system/status')).json().limits, { memWarnMb: 150, memExitMb: 250, uptimeDays: 7 });
});

test('a configuration with other limits is reported as it is', async (t) => {
  const { app, db } = await boot(t, { configOverrides: { memwatch: { warnMb: 120, exitMb: 200 }, uptime: { maxDays: 3 } } });
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  assert.deepEqual((await c.get('/api/system/status')).json().limits, { memWarnMb: 120, memExitMb: 200, uptimeDays: 3 });
});

// A quarter past three in the afternoon on the third of December, local time.
const NOW = new Date(2026, 11, 3, 15, 17, 1).getTime();
const wecom = (patch) => ({ channel: 'wecom', status: 'ok', lastRunAt: NOW - 60000, lastOkAt: NOW, lastError: '', progress: 1, detail: {}, ...patch });

test('the status tells of each channel how its sync is going, and how old the archive it reads is', async (t) => {
  const { app, db } = await boot(t, {
    now: () => NOW,
    channels: () => [
      wecom({ detail: { messages: 227379, conversations: 1932, archiveSyncedAt: '2026-12-03 15:08:01' } }),
      { channel: 'mail', status: 'idle', lastRunAt: 0, lastOkAt: 0, lastError: '', progress: 0, detail: {} },
    ],
  });
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  const { channels } = (await c.get('/api/system/status')).json();
  assert.deepEqual(channels, [
    {
      channel: 'wecom',
      status: 'ok',
      lastRunAt: NOW - 60000,
      lastOkAt: NOW,
      lastError: '',
      progress: 1,
      counts: { messages: 227379, conversations: 1932 },
      archiveAgeMin: 9,
    },
    { channel: 'mail', status: 'idle', lastRunAt: 0, lastOkAt: 0, lastError: '', progress: 0, counts: null, archiveAgeMin: null, backoffUntil: null, authStopped: false },
  ]);
});

test('of the mail the status says until when a failed connection is waited out, and whether its password was refused for good', async (t) => {
  const until = NOW + 25 * 60000;
  const { app, db } = await boot(t, {
    now: () => NOW,
    channels: () => [
      { channel: 'mail', status: 'error', lastRunAt: NOW - 60000, lastOkAt: NOW - 3600000, lastError: 'mailbox connection is in backoff', progress: 0, detail: {}, cursor: { backoffUntil: until, backoffMs: 1800000 }, authStopped: false },
    ],
  });
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  const [mail] = (await c.get('/api/system/status')).json().channels;
  assert.equal(mail.status, 'error');
  assert.equal(mail.backoffUntil, until);
  assert.equal(mail.authStopped, false);
});

test('a channel that failed says what stopped it and how far it had got; a sync never heard of says nothing', async (t) => {
  const { app, db } = await boot(t, { channels: () => [wecom({ status: 'error', lastError: 'database is locked', progress: 0.25, lastOkAt: NOW - 3600000 })] });
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  const [channel] = (await c.get('/api/system/status')).json().channels;
  assert.equal(channel.status, 'error');
  assert.equal(channel.lastError, 'database is locked');
  assert.equal(channel.progress, 0.25);
  assert.equal(channel.archiveAgeMin, null);
});

test('without a sync to ask, the status has no channels', async (t) => {
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  assert.deepEqual((await c.get('/api/system/status')).json().channels, []);
});
