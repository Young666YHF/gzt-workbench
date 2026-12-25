import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fixture } from '../helpers.js';
import { boot } from '../helpers/app.js';
import { configFor, writeProcessConfig } from '../helpers/live.js';
import { loadConfig } from '../../src/server/config.js';

test('the configuration a test gives a workbench points no channel at the owner’s archives: a channel whose archive a test does not make finds none', async (t) => {
  const nowhere = (config, channel) => {
    assert.ok(config[channel].archivePath.startsWith(config.rootDir), `${channel}: under the folder of the test`);
    assert.equal(existsSync(config[channel].archivePath), false, `${channel}: no archive is there`);
  };
  const config = configFor('helpers-no-archive', 17890);
  for (const channel of ['wecom', 'qmx']) nowhere(config, channel);
  assert.equal(config.mail.enabled, false, 'a test never connects to the real mailbox by default');
  const booted = (await boot(t)).config;
  for (const channel of ['wecom', 'qmx']) nowhere(booted, channel);
  assert.equal(booted.mail.enabled, false, 'and the app helper does the same');
});

test('the configuration the tests give the process body points no channel at the owner’s archives either; a test that names an archive gets it', () => {
  const root = fixture('helpers-process');
  writeProcessConfig(root, { qmx: { enabled: true } }, 17890);
  const config = loadConfig(root);
  assert.equal(config.port, 17890);
  assert.equal(config.qmx.enabled, true, 'what the test asked for stands');
  assert.equal(config.mail.enabled, false, 'mail stays off unless a mail test explicitly enables it');
  for (const channel of ['wecom', 'qmx']) {
    assert.ok(config[channel].archivePath.startsWith(root), `${channel}: under the folder of the test`);
    assert.equal(existsSync(config[channel].archivePath), false, `${channel}: no archive is there`);
  }
  // A test that made an archive of its own names it, and it is that one the channel points at.
  const made = path.join(root, 'made', 'qmx.db');
  writeProcessConfig(fixture('helpers-process-made'), { qmx: { enabled: true, archivePath: made } }, 17891);
  assert.equal(loadConfig(path.join(root, '..', 'helpers-process-made')).qmx.archivePath, made);
});
