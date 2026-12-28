import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from './helpers.js';

import * as provision from '../collector/provision.js';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const SID = 'S-1-5-21-111111111-222222222-3333333333-1001';
const KEYS = ['clientExe', 'port', 'tapDir', 'archiveDir', 'token', 'backfill'];

/** A stand-in for whoami.exe and icacls.exe: records every call and answers like the real tools. */
function standIn(options = {}) {
  const calls = [];
  const run = (file, args) => {
    const name = path.basename(String(file));
    calls.push({ file: String(file), name, args });
    if (name === 'whoami.exe') {
      if (options.whoamiFails) return { status: 1, stdout: '', stderr: 'fixture failure' };
      return { status: 0, stdout: '"COMPUTER\\fixture user","' + SID + '"\r\n', stderr: '' };
    }
    if (name === 'icacls.exe') {
      if (options.icaclsFails) return { status: 1332, stdout: '', stderr: 'fixture failure' };
      return { status: 0, stdout: 'processed file\r\n', stderr: '' };
    }
    throw new Error('unexpected program: ' + name);
  };
  return { run, calls, acl: () => calls.filter((c) => c.name === 'icacls.exe') };
}

function env(options) {
  const dir = tmpDir('provision');
  const configPath = path.join(dir, 'nested', 'config.json');
  const tools = standIn(options);
  return { dir, configPath, tools, run: (extra) => provision.provision(configPath, { run: tools.run, ...extra }) };
}

test('a port given on the command line is written into the config, in the place of what stood there', async (t) => {
  // Where another program on the machine holds the default port, the installer names one that is free.
  const first = env();
  const changed = first.run({ clientExe: 'C:\\fixture\\client.exe', port: 18222 });
  assert.equal(changed.output, 'provisioned');
  assert.equal(changed.config.port, 18222);
  assert.deepEqual(JSON.parse(fs.readFileSync(first.configPath, 'utf8')).clientExe, 'C:\\fixture\\client.exe', 'the rest of what was asked was written too');
  // Without --port the port is left as it is, and the file byte for byte.
  const before = fs.readFileSync(first.configPath);
  assert.equal(first.run({ clientExe: 'C:\\fixture\\client.exe' }).config.port, 18222);
  assert.equal(fs.readFileSync(first.configPath).equals(before), true);

  await t.test('taken again by another program: the port is changed once more, and nothing else in the file', () => {
    const e = env();
    e.run({ clientExe: 'C:\\fixture\\client.exe', port: 18222 });
    const was = JSON.parse(fs.readFileSync(e.configPath, 'utf8'));
    const again = e.run({ port: 18223 });
    assert.equal(again.output, 'provisioned');
    const now = JSON.parse(fs.readFileSync(e.configPath, 'utf8'));
    assert.deepEqual(Object.keys(now), Object.keys(was));
    for (const key of Object.keys(was)) assert.deepEqual(now[key], key === 'port' ? 18223 : was[key], key);
  });

  await t.test('the ends of the range are ports; what is not a port is refused, and the config is left as it was', () => {
    for (const good of [1, 65535, ' 18000 ']) {
      const e = env();
      assert.equal(e.run({ port: good }).config.port, Number(String(good).trim()));
    }
    const e = env();
    e.run({ port: 18222 });
    const before = fs.readFileSync(e.configPath);
    for (const bad of [0, 65536, -1, 1.5, '', 'abc', '80 eight', '999999999']) {
      assert.throws(() => e.run({ port: bad }), /port/, JSON.stringify(bad) + ' was taken for a port');
    }
    assert.equal(fs.readFileSync(e.configPath).equals(before), true);
    assert.equal(e.tools.acl().length, 1, 'icacls ran again after a port that cannot be used');
  });
});

test('the command line takes --port, and says of one it cannot use before anything is read or written', () => {
  const script = path.resolve(import.meta.dirname, '..', 'collector', 'provision.js');
  const dir = tmpDir('provision-port');
  const config = path.join(dir, 'config.json');
  const direct = spawnSync(process.execPath, [script, '--config', config, '--port', '70000'], { encoding: 'utf8' });
  assert.notEqual(direct.status, 0);
  assert.match(direct.stderr, /--port <number>/);
  assert.match(direct.stderr, /the port must be a whole number from 1 to 65535/);
  assert.equal(direct.stdout.trim(), '');
  assert.equal(fs.existsSync(config), false, 'a config was written although the port could not be used');
  const missing = spawnSync(process.execPath, [script, '--config', config, '--port'], { encoding: 'utf8' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /usage: node provision\.js --config <path> \[--client-exe <path>\] \[--port <number>\]/);
  assert.equal(fs.existsSync(config), false);
});

test('a missing config is created with everything the collector needs', () => {
  const e = env();
  const out = e.run();
  assert.equal(out.output, 'provisioned');
  const bytes = fs.readFileSync(e.configPath);
  assert.notEqual(bytes[0], 0xef, 'config starts with a BOM');
  const saved = JSON.parse(bytes.toString('utf8'));
  assert.deepEqual(Object.keys(saved).slice(0, KEYS.length), KEYS);
  assert.match(saved.token, TOKEN);
  assert.equal(saved.port, 17931);
  assert.equal(saved.tapDir, 'tap');
  assert.equal(saved.archiveDir, 'archive');
  assert.equal(saved.clientExe, '');
  assert.deepEqual(saved.backfill, { enabled: false });
  assert.equal(out.output.includes(saved.token), false, 'the token was printed');
  assert.deepEqual(fs.readdirSync(path.dirname(e.configPath)), ['config.json'], 'a temporary file was left behind');
});

test('a second run keeps a valid token and the file byte for byte', () => {
  const e = env();
  e.run();
  const before = fs.readFileSync(e.configPath);
  const out = e.run();
  assert.equal(out.output, 'kept');
  assert.equal(out.changed, false);
  assert.deepEqual(fs.readFileSync(e.configPath), before);
});

test('clientExe is filled from the argument and kept when the argument is absent', () => {
  const e = env();
  const exe = path.join(e.dir, 'client with spaces', 'client.exe');
  assert.equal(e.run({ clientExe: exe }).config.clientExe, exe);
  assert.equal(e.run().config.clientExe, exe);
});

test('a token that is not a 43-character base64url value is replaced, a valid one is kept', async (t) => {
  const bad = ['', 'short', 'A'.repeat(42), 'A'.repeat(44), 'A'.repeat(42) + '+/', ' A'.repeat(21) + 'BC', 12345, null];
  for (const value of bad) {
    await t.test(JSON.stringify(value), () => {
      const e = env();
      fs.mkdirSync(path.dirname(e.configPath), { recursive: true });
      fs.writeFileSync(e.configPath, JSON.stringify({ token: value }), 'utf8');
      const out = e.run();
      assert.equal(out.output, 'provisioned');
      assert.match(out.config.token, TOKEN);
    });
  }
  const good = 'z'.repeat(21) + '-_9' + 'Q'.repeat(19);
  assert.equal(good.length, 43);
  const e = env();
  fs.mkdirSync(path.dirname(e.configPath), { recursive: true });
  fs.writeFileSync(e.configPath, JSON.stringify({ token: good }), 'utf8');
  assert.equal(e.run().config.token, good);
});

test('the ACL call is made by full path with the identifier taken from the CSV line', async (t) => {
  const e = env();
  e.run();
  const whoami = e.tools.calls.find((c) => c.name === 'whoami.exe');
  assert.deepEqual(whoami.args, ['/user', '/fo', 'csv', '/nh']);
  assert.ok(path.isAbsolute(whoami.file), 'whoami was not called by full path');
  const acl = e.tools.acl();
  assert.equal(acl.length, 1);
  assert.ok(path.isAbsolute(acl[0].file), 'icacls was not called by full path');
  assert.deepEqual(acl[0].args, [e.configPath, '/inheritance:r', '/grant:r', '*' + SID + ':F']);

  await t.test('a failing icacls is an error and never goes unnoticed', () => {
    const failing = env({ icaclsFails: true });
    assert.throws(() => failing.run(), /icacls/);
    assert.equal(failing.tools.acl().length, 1);
  });
  await t.test('a user identifier that cannot be read is an error before icacls runs', () => {
    const failing = env({ whoamiFails: true });
    assert.throws(() => failing.run(), /identifier/);
    assert.equal(failing.tools.acl().length, 0);
  });
});

test('a config that is not a JSON object is reported and left alone', () => {
  const e = env();
  fs.mkdirSync(path.dirname(e.configPath), { recursive: true });
  for (const content of ['{', '[]', 'nonsense', '"text"']) {
    fs.writeFileSync(e.configPath, content, 'utf8');
    assert.throws(() => e.run(), /config/);
    assert.equal(fs.readFileSync(e.configPath, 'utf8'), content);
  }
});

test('unknown keys and other values in the config are preserved', () => {
  const e = env();
  fs.mkdirSync(path.dirname(e.configPath), { recursive: true });
  const extra = { port: 18555, tapDir: 'elsewhere/tap', note: 'keep me', backfill: { enabled: false, cooldownSec: 900 } };
  fs.writeFileSync(e.configPath, JSON.stringify(extra), 'utf8');
  const saved = e.run().config;
  assert.equal(saved.port, 18555);
  assert.equal(saved.tapDir, 'elsewhere/tap');
  assert.equal(saved.note, 'keep me');
  assert.deepEqual(saved.backfill, { enabled: false, cooldownSec: 900 });
  assert.equal(saved.archiveDir, 'archive');
});

test('the command line needs a config path and refuses one it cannot use', () => {
  const script = path.resolve(import.meta.dirname, '..', 'collector', 'provision.js');
  const missing = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /--config/);
  const dir = tmpDir('provision-cli');
  const broken = path.join(dir, 'config.json');
  fs.writeFileSync(broken, '{', 'utf8');
  const result = spawnSync(process.execPath, [script, '--config', broken], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout.trim(), '');
  assert.match(result.stderr, /config/);
});

test('restrictToOwner grants inheritable full control to the identifier and nothing else', () => {
  const e = env();
  const dir = path.join(e.dir, 'data');
  fs.mkdirSync(dir, { recursive: true });
  provision.restrictToOwner(dir, { run: e.tools.run, inherit: true });
  assert.deepEqual(e.tools.acl()[0].args, [dir, '/inheritance:r', '/grant:r', '*' + SID + ':(OI)(CI)F']);
});
