import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../../src/server/config.js';
import { channelSettings, createChannelSync, SYNCED } from '../../src/sync/channels.js';
import { createMailSync } from '../../src/sync/mail/runner.js';
import { fixture, migrated } from '../helpers.js';

test('every channel the workbench syncs is named, in the order the pages use, with the settings of its own source', () => {
  // Off until the owner switches them on: a configuration with all three on, written anew on every run.
  const root = fixture('channels');
  mkdirSync(path.join(root, 'config'), { recursive: true });
  writeFileSync(path.join(root, 'config', 'app.json'), JSON.stringify({ wecom: { enabled: true }, qmx: { enabled: true }, mail: { enabled: true, host: 'mail.example.com', user: 'me@example.com' } }));
  const config = loadConfig(root);
  // And none of them, where nothing is said.
  assert.deepEqual(channelSettings(loadConfig(fixture('channels-none'))), [], 'every channel is off until it is switched on');
  assert.deepEqual([...SYNCED], ['wecom', 'mail', 'qmx']);
  assert.deepEqual(channelSettings(config), [
    { channel: 'wecom', archivePath: config.wecom.archivePath, pollMs: 60000, latePollMs: 300000 },
    { channel: 'mail', mail: config.mail, pollMs: 300000, latePollMs: 1800000 },
    { channel: 'qmx', archivePath: config.qmx.archivePath, pollMs: 60000, latePollMs: 300000 },
  ]);
  // A setting of the configuration is passed on as it was read.
  config.qmx.pollMs = 5000;
  assert.equal(channelSettings(config).find((one) => one.channel === 'qmx').pollMs, 5000);
  config.qmx.enabled = false;
  assert.deepEqual(channelSettings(config).map((one) => one.channel), ['wecom', 'mail']);
  config.mail.enabled = false;
  assert.deepEqual(channelSettings(config).map((one) => one.channel), ['wecom']);
  config.wecom.enabled = false;
  assert.deepEqual(channelSettings(config), [], 'every channel may be off');
});

test('the factory makes each channel’s own sync, in that channel’s name, and refuses a channel it has no sync for', () => {
  const db = migrated();
  const mail = loadConfig(fixture('channels-factory')).mail;
  const made = SYNCED.map((channel) => createChannelSync({ channel, db, dbPath: 'D:/somewhere/data/gzt.db', archivePath: 'D:/somewhere/archive.db', mail }));
  assert.deepEqual(made.map((one) => one.state().channel), ['wecom', 'mail', 'qmx']);
  // Nothing was started: no thread, no timer.
  assert.ok(made.every((one) => one.state().status === 'idle'));
  assert.throws(() => createChannelSync({ channel: 'other', db, dbPath: 'x', archivePath: 'y' }), /no sync is made for the channel other/);
  assert.throws(() => createChannelSync({ db, dbPath: 'x', archivePath: 'y' }), /no sync is made for the channel/);
});

test('after one authentication failure the mail runner does not create another worker or try the password again', async () => {
  const db = migrated();
  const mail = loadConfig(fixture('channels-auth')).mail;
  let spawned = 0;
  const sync = createMailSync({
    db,
    dbPath: 'unused',
    mail,
    setTimer: () => 1,
    clearTimer: () => {},
    spawn: () => {
      spawned += 1;
      const worker = new EventEmitter();
      worker.terminate = async () => 0;
      setImmediate(() => worker.emit('message', { type: 'failed', error: 'mailbox authentication failed' }));
      return worker;
    },
  });
  // What the system page is told: nothing is wrong until something is.
  assert.equal(sync.state().authStopped, false);
  const first = await sync.start();
  assert.equal(first.status, 'error');
  const second = await sync.runNow();
  assert.equal(second.status, 'error');
  assert.equal(spawned, 1);
  assert.equal(sync.state().lastError, 'mailbox authentication failed');
  assert.equal(sync.state().authStopped, true, 'and the page is told that it stopped for good');
  await sync.stop();
  db.close();
});

test('the mail runner says in the log, once while it lasts, when the server would not give the original of a mail: how many, and which', async () => {
  const db = migrated();
  const mail = loadConfig(fixture('channels-refused')).mail;
  const said = [];
  const logger = { info() {}, warn: (line, extra) => said.push([line, extra]), error() {} };
  // Five rounds: the server refuses originals, again, none, again, and again.
  const refusedByRound = [[412], [412, 415], [], [412], [412]];
  let rounds = 0;
  const sync = createMailSync({
    db,
    dbPath: 'unused',
    mail,
    logger,
    setTimer: () => 1,
    clearTimer: () => {},
    spawn: () => {
      rounds += 1;
      const worker = new EventEmitter();
      worker.terminate = async () => 0;
      setImmediate(() => worker.emit('message', { type: 'done', written: 0, lateScanned: 0, caughtUp: true, refusedMessages: refusedByRound[rounds - 1], conversations: [] }));
      return worker;
    },
  });
  assert.equal((await sync.start()).status, 'ok');
  for (let round = 2; round <= 5; round += 1) assert.equal((await sync.runNow()).status, 'ok');
  // Said when it begins, with the mails it is about; not for every round it lasts. Said again when it begins again.
  assert.deepEqual(said, [
    ['the server would not give the original of some mail', { refused: 1, messages: [412] }],
    ['the server would not give the original of some mail', { refused: 1, messages: [412] }],
  ]);
  // And nothing of it is a failure of the channel.
  assert.deepEqual([sync.state().status, sync.state().lastError, sync.state().authStopped], ['ok', '', false]);
  await sync.stop();
  db.close();
});
