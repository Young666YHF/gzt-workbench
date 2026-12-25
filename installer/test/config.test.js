// installer\lib\config.mjs: the one way the installer changes a JSON settings file. It is run by the Node the workbench
// uses, and it refuses more than it repairs: a file it cannot read as an object is left as it is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { INSTALLER, put, putAside, stage } from './helpers.js';

const TOOL = path.join(INSTALLER, 'lib', 'config.mjs');

/** One run of the tool, with its output read as UTF-8. @param {...any} args */
function run(...args) {
  const started = spawnSync(process.execPath, [TOOL, ...args.map(String)], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return { status: started.status, out: started.stdout, err: started.stderr };
}

/** A settings file in a fixture directory of its own, written afresh every time: a fixture is never removed. */
function settingsFile(name, text) {
  const file = path.join(stage(`config-${name}`), 'app.json');
  mkdirSync(path.dirname(file), { recursive: true });
  if (text !== undefined) writeFileSync(file, text);
  return file;
}

const bytes = (file) => [...readFileSync(file)];

test('set writes a deep key and leaves every other setting as it was', () => {
  const before = { port: 17800, mail: { enabled: false, host: '', user: 'someone@example.invalid', folders: ['INBOX'] }, wecom: { enabled: false }, ai: { model: 'one' } };
  const file = settingsFile('deep', JSON.stringify(before, null, 2));
  assert.equal(run('set', file, 'mail.host', 'imap.example.invalid').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...before, mail: { ...before.mail, host: 'imap.example.invalid' } });
  assert.equal(run('set', file, 'wecom.enabled', 'true', '--json').status, 0, 'a boolean stays a boolean');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...before, mail: { ...before.mail, host: 'imap.example.invalid' }, wecom: { enabled: true } });
});

test('a number, a false and an object go in as what they are; without --json the value is a string', () => {
  const file = settingsFile('kinds', '{}');
  assert.equal(run('set', file, 'port', '17801', '--json').status, 0);
  assert.equal(run('set', file, 'qmx.enabled', 'false', '--json').status, 0);
  assert.equal(run('set', file, 'mail.folders', '["INBOX","Sent"]', '--json').status, 0);
  assert.equal(run('set', file, 'mail.host', 'true').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { port: 17801, qmx: { enabled: false }, mail: { folders: ['INBOX', 'Sent'], host: 'true' } });
});

test('a file that is not there is begun, with the key and nothing else', () => {
  // A fixture of a run before, which ended with a file in it, is put aside: this one begins with no file.
  putAside(stage('config-begun'));
  const file = settingsFile('begun');
  assert.equal(run('get', file, 'port').status, 0);
  assert.equal(run('get', file, 'port').out, '', 'nothing is the answer where the file is not');
  assert.equal(run('set', file, 'port', '17800', '--json').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { port: 17800 });
});

test('a file started from the example keeps everything of the example', () => {
  const file = path.join(stage('config-example'), 'app.json');
  mkdirSync(path.dirname(file), { recursive: true });
  copyFileSync('config/app.example.json', file);
  const example = JSON.parse(readFileSync('config/app.example.json', 'utf8'));
  assert.equal(run('set', file, 'mail.host', 'imap.example.invalid').status, 0);
  assert.equal(run('set', file, 'mail.user', 'a.person@example.invalid').status, 0);
  assert.equal(run('set', file, 'mail.enabled', 'true', '--json').status, 0);
  assert.equal(run('set', file, 'port', '17801', '--json').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...example, port: 17801, mail: { ...example.mail, enabled: true, host: 'imap.example.invalid', user: 'a.person@example.invalid' } });
});

test('what comes out is UTF-8 without a byte-order mark, indented by two, ended by one newline', () => {
  const file = settingsFile('utf8', '\uFEFF{}');
  const value = '\u4e2d\u6587 value';
  assert.equal(run('set', file, 'name', value).status, 0);
  const out = readFileSync(file);
  assert.deepEqual([...out.subarray(0, 3)], [0x7b, 0x0a, 0x20], 'starts with the brace: no byte-order mark');
  assert.equal(readFileSync(file, 'utf8'), `{\n  "name": "${value}"\n}\n`);
  // A byte-order mark that an editor of Windows wrote before is read as none, and is not written back.
  assert.equal(run('get', file, 'name').out, `${JSON.stringify(value)}\n`);
});

test('get answers the value as JSON, and nothing where the key is not', () => {
  const file = settingsFile('get', '{"port": 17800, "mail": {"enabled": false, "host": ""}, "list": [1, 2]}');
  assert.equal(run('get', file, 'port').out, '17800\n');
  assert.equal(run('get', file, 'mail.enabled').out, 'false\n');
  assert.equal(run('get', file, 'mail.host').out, '""\n');
  assert.equal(run('get', file, 'list').out, '[\n  1,\n  2\n]\n');
  assert.equal(run('get', file, 'mail.user').out, '');
  assert.equal(run('get', file, 'mail.user.deep').out, '');
  assert.equal(run('get', file, 'nothing.here').status, 0);
});

test('a file that cannot be read as an object is refused: nothing is written, and nothing of it is repeated', () => {
  for (const [name, text] of [
    ['broken', '{ "port": 17800, "mail.user": "a.person@example.invalid", }'],
    ['array', '[{"port": 17800}]'],
    ['null', 'null'],
    ['text', 'a.person@example.invalid'],
    ['empty', ''],
  ]) {
    const file = settingsFile(`refused-${name}`, text);
    const before = bytes(file);
    const answer = run('set', file, 'port', '17801', '--json');
    assert.notEqual(answer.status, 0, `"${name}" was taken`);
    assert.deepEqual(bytes(file), before, `"${name}" was written`);
    assert.equal(answer.out, '');
    // The reason says where the file went wrong, not what is in it.
    assert.doesNotMatch(answer.err, /a\.person|example|17800/u);
    const asked = run('get', file, 'port');
    assert.notEqual(asked.status, 0);
    assert.equal(asked.out, '');
    assert.deepEqual(bytes(file), before);
  }
  assert.match(run('set', settingsFile('refused-broken', '{ "port": 17800, "mail.user": "x", }'), 'port', '1', '--json').err, /line 1, column \d+/u);
});

test('a key that crosses something that is not an object is refused, and the file is left as it is', () => {
  const file = settingsFile('crossing', '{"port": 17800, "list": [1, 2]}');
  const before = bytes(file);
  for (const key of ['port.more', 'list.0', 'list.name']) {
    const answer = run('set', file, key, '1', '--json');
    assert.notEqual(answer.status, 0, key);
    assert.deepEqual(bytes(file), before, key);
  }
  // What is not there yet is made on the way down.
  assert.equal(run('set', file, 'wecom.deep.down', '1', '--json').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { port: 17800, list: [1, 2], wecom: { deep: { down: 1 } } });
});

test('what cannot be meant is refused before anything is read: usage, a value that is not JSON, a key of nothing, a key of the language', () => {
  const file = settingsFile('usage', '{"port": 17800}');
  const before = bytes(file);
  const refused = [
    [],
    ['set', file],
    ['set', file, 'port'],
    ['get', file],
    ['set', file, 'port', '{not json', '--json'],
    ['set', file, '', '1', '--json'],
    ['set', file, 'a..b', '1', '--json'],
    ['set', file, 'a.', '1', '--json'],
    ['set', file, '__proto__.x', '1', '--json'],
    ['set', file, 'constructor', '1', '--json'],
    ['set', file, 'a.prototype.b', '1', '--json'],
    ['pick', file, 'port', '1'],
  ];
  for (const args of refused) {
    const answer = run(...args);
    assert.notEqual(answer.status, 0, JSON.stringify(args));
    assert.deepEqual(bytes(file), before, JSON.stringify(args));
  }
});

test('a path with spaces and characters outside ASCII is one path', () => {
  const file = settingsFile('space \u4e2d\u6587', '{}');
  assert.equal(run('set', file, 'port', '17802', '--json').status, 0);
  assert.equal(run('get', file, 'port').out, '17802\n');
});
