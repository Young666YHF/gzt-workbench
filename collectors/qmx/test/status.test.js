import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers.js';

import * as status from '../collector/status.js';

const KEY_ORDER = ['schema', 'channel', 'state', 'reason', 'clientVersion', 'at'];
const LOCAL_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/;

function fixture() {
  const archiveDir = tmpDir('status');
  const config = { archiveDir };
  return { config, file: path.join(archiveDir, 'collector-status.json') };
}

test('status round trip', () => {
  const { config, file } = fixture();
  const written = status.writeStatus(config, 'ok', '', '3.17.2.1');
  assert.deepEqual(Object.keys(written), KEY_ORDER);
  assert.equal(written.schema, 1);
  assert.equal(written.channel, 'qmx');
  assert.equal(written.state, 'ok');
  assert.equal(written.clientVersion, '3.17.2.1');
  assert.deepEqual(status.readStatus(config), written);
  const bytes = fs.readFileSync(file);
  assert.notEqual(bytes[0], 0xef, 'status file starts with a BOM');
  assert.equal(bytes.toString('utf8').trim(), JSON.stringify(written));
});

test('the time stamp is local time with a UTC offset, to the second', () => {
  const { config } = fixture();
  const before = Date.now();
  const written = status.writeStatus(config, 'paused', 'x');
  const after = Date.now();
  assert.match(written.at, LOCAL_ISO);
  const parsed = Date.parse(written.at);
  assert.ok(parsed >= before - 1000 && parsed <= after + 1000, 'time stamp is not the current local time');
  const offset = new Date().getTimezoneOffset();
  const sign = offset <= 0 ? '+' : '-';
  assert.ok(written.at.endsWith(sign + String(Math.abs(offset) / 60).padStart(2, '0') + ':00'), 'offset does not match this zone');
});

test('failure shapes give a null result to the reader', async (t) => {
  const shapes = {
    'file missing': null,
    'empty file': '',
    'half-written file': '{"schema":1,"channel":"qmx","state":"o',
    'not JSON': 'paused',
    'array instead of object': '[{"schema":1}]',
    'unknown state': '{"schema":1,"channel":"qmx","state":"fine","reason":"","clientVersion":"","at":"2026-12-24T15:04:05+08:00"}',
    'other schema': '{"schema":2,"channel":"qmx","state":"ok","reason":"","clientVersion":"","at":"2026-12-24T15:04:05+08:00"}',
    'other channel': '{"schema":1,"channel":"wecom","state":"ok","reason":"","clientVersion":"","at":"2026-12-24T15:04:05+08:00"}',
    'missing reason': '{"schema":1,"channel":"qmx","state":"error","clientVersion":"","at":"2026-12-24T15:04:05+08:00"}',
  };
  for (const [name, content] of Object.entries(shapes)) {
    await t.test(name, () => {
      const { config, file } = fixture();
      if (content !== null) fs.writeFileSync(file, content, 'utf8');
      assert.equal(status.readStatus(config), null);
    });
  }
});

test('a second write leaves one complete file', () => {
  const { config, file } = fixture();
  const first = status.writeStatus(config, 'ok', '', '3.17.2.1');
  status.writeStatus(config, 'degraded', '部分会话收不到正文', '3.17.2.1');
  const second = status.readStatus(config);
  assert.equal(second.state, 'degraded');
  assert.equal(second.reason, '部分会话收不到正文');
  assert.equal(first.state, 'ok');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.includes('collector-status')), ['collector-status.json']);
});

test('reasons come from the shared table when the caller passes none', () => {
  const { config } = fixture();
  assert.equal(status.writeStatus(config, 'degraded').reason, '部分会话收不到正文');
  assert.equal(status.writeStatus(config, 'waiting_login').reason, '还没认出你是谁，登录后开始采集');
  assert.equal(status.writeStatus(config, 'ok').reason, '');
  assert.equal(status.writeStatus(config, 'paused').reason, status.reasonFor('paused'));
  assert.equal(
    status.writeStatus(config, 'unsupported_version', undefined, '3.18.0.0').reason,
    '量子密信 3.18.0.0 暂不支持采集，已照常启动',
  );
  assert.equal(status.reasonFor('unsupported_version', '3.18.0.0'), '量子密信 3.18.0.0 暂不支持采集，已照常启动');
});

test('every state the launcher or the server writes has a sentence, and an unknown state is refused', () => {
  for (const state of ['waiting_login', 'degraded', 'paused', 'not_managed', 'unsupported_version', 'error']) {
    assert.ok(status.reasonFor(state, '1.2.3.4'), state + ' has no reason sentence');
  }
  assert.equal(status.reasonFor('ok'), '');
  const { config, file } = fixture();
  assert.throws(() => status.writeStatus(config, 'fine'), /state/);
  assert.equal(fs.existsSync(file), false, 'a refused write created a file');
  assert.throws(() => status.writeStatus({}, 'ok'), /archiveDir/);
});

test('a missing archive directory is made, and a relative path means the collector folder', () => {
  const base = tmpDir('status-rel');
  const config = { archiveDir: path.join(base, 'not-yet', 'archive') };
  // The run before may have left this directory standing, empty, so the making is watched rather than guessed.
  const made = [];
  const realMkdir = fs.mkdirSync;
  fs.mkdirSync = (...args) => { made.push(String(args[0])); return realMkdir.apply(fs, args); };
  let written;
  try { written = status.writeStatus(config, 'error', 'x'); } finally { fs.mkdirSync = realMkdir; }
  assert.equal(made.includes(path.join(base, 'not-yet', 'archive')), true, 'the missing directory was not made');
  assert.equal(written.schema, 1);
  assert.equal(status.readStatus(config).state, 'error');
  const expected = path.resolve(import.meta.dirname, '..', 'archive', 'collector-status.json');
  assert.equal(status.statusPath({ archiveDir: 'archive' }), expected, 'relative archiveDir was not resolved against the collector folder');
});
