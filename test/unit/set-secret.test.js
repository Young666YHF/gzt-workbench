import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { restrictWithIcacls, run } from '../../src/cli/set-secret.js';
import { fixture } from '../helpers.js';
import { scriptedConsole, terminal } from '../helpers/console.js';

// Every password and key in this file is made up. No real secret is read or written by any test.

const SECRET = 'a-made-up-client-password';
const OTHER = 'another-made-up-password';
const FIRST_PROMPT = '新的邮箱客户端密码（输入时不显示）：';
const SECOND_PROMPT = '再输一遍密码：';
const DONE = '邮箱客户端密码已改，下次启动工作台时生效。';
const CANCELLED = '已取消，密码没有改。';

const OTHER_SECRETS = {
  ai: { apiKey: 'a-made-up-model-key' },
  mail: { clientPassword: 'an-old-made-up-password' },
  publicEntrance: { enabled: false, teamDomain: '', aud: '', email: '' },
};

function rootWithSecrets(name, content = JSON.stringify(OTHER_SECRETS, null, 2)) {
  const root = fixture(name);
  mkdirSync(path.join(root, 'secrets'), { recursive: true });
  writeFileSync(path.join(root, 'secrets', 'secrets.json'), content);
  return { root, file: path.join(root, 'secrets', 'secrets.json') };
}

const noLock = () => {};

test('in a terminal the two prompts stand on their own lines, nothing typed reaches the screen, and only the one secret changes', async () => {
  const { root, file } = rootWithSecrets('set-secret-terminal');
  const con = terminal();
  const started = run({ rootDir: root, input: con.input, output: con.output, errorOutput: con.output, lockFile: noLock });
  await con.waitFor(FIRST_PROMPT);
  // Room pasted around the first entry is not part of the password.
  con.key(`  ${SECRET}  `);
  con.key('\r');
  await con.waitFor(SECOND_PROMPT);
  con.key(SECRET);
  con.key('\r');
  assert.equal(await started, 0);
  const shown = con.written();
  assert.deepEqual(shown.split('\n'), [FIRST_PROMPT, SECOND_PROMPT, DONE, '']);
  assert.equal(shown.includes(SECRET), false);
  assert.equal(shown.includes('an-old-made-up-password'), false);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...OTHER_SECRETS, mail: { clientPassword: SECRET } });
});

test('two entries that differ are refused, and the file is left exactly as it was', async () => {
  const { root, file } = rootWithSecrets('set-secret-differ');
  const before = readFileSync(file);
  const con = scriptedConsole();
  const started = run({ rootDir: root, input: con.input, output: con.output, errorOutput: con.output, requireTTY: false, lockFile: noLock });
  con.send(SECRET);
  await con.waitFor(SECOND_PROMPT);
  con.send(OTHER);
  con.end();
  assert.equal(await started, 1);
  assert.match(con.written(), /两次输入不一致/);
  assert.deepEqual(readFileSync(file), before);
});

test('an empty password is refused before it is asked twice', async () => {
  const { root, file } = rootWithSecrets('set-secret-empty');
  const before = readFileSync(file);
  const con = scriptedConsole();
  const started = run({ rootDir: root, input: con.input, output: con.output, errorOutput: con.output, requireTTY: false, lockFile: noLock });
  con.send('   ');
  con.end();
  assert.equal(await started, 1);
  assert.match(con.written(), /密码不能是空的/);
  assert.equal(con.written().includes(SECOND_PROMPT), false);
  assert.deepEqual(readFileSync(file), before);
});

test('Ctrl+C leaves at once at either prompt, says so on its own line, and changes nothing', async () => {
  const { root, file } = rootWithSecrets('set-secret-cancel');
  const before = readFileSync(file);
  const first = terminal();
  const startedFirst = run({ rootDir: root, input: first.input, output: first.output, errorOutput: first.output, lockFile: noLock });
  await first.waitFor(FIRST_PROMPT);
  first.key('\x03');
  assert.equal(await startedFirst, 1);
  assert.deepEqual(first.written().split('\n'), [FIRST_PROMPT, CANCELLED, '']);
  const second = terminal();
  const startedSecond = run({ rootDir: root, input: second.input, output: second.output, errorOutput: second.output, lockFile: noLock });
  await second.waitFor(FIRST_PROMPT);
  second.key(SECRET);
  second.key('\r');
  await second.waitFor(SECOND_PROMPT);
  second.key('\x03');
  assert.equal(await startedSecond, 1);
  assert.deepEqual(second.written().split('\n'), [FIRST_PROMPT, SECOND_PROMPT, CANCELLED, '']);
  assert.equal(second.written().includes('不一致'), false);
  assert.deepEqual(readFileSync(file), before);
});

test('an input that is not a real terminal is refused before anything is asked', async () => {
  const { root, file } = rootWithSecrets('set-secret-not-tty');
  const before = readFileSync(file);
  const con = scriptedConsole();
  const started = run({ rootDir: root, input: con.input, output: con.output, errorOutput: con.output });
  con.send(SECRET);
  con.end();
  assert.equal(await started, 1);
  assert.match(con.written(), /请在真实的控制台窗口里运行/);
  assert.equal(con.written().includes(FIRST_PROMPT), false);
  assert.deepEqual(readFileSync(file), before);
});

test('where there is no secrets file yet one is made that holds the password and nothing else', async () => {
  const root = fixture('set-secret-new');
  const con = scriptedConsole();
  const locked = [];
  const started = run({ rootDir: root, input: con.input, output: con.output, errorOutput: con.output, requireTTY: false, lockFile: (target) => locked.push(target) });
  con.send(SECRET);
  await con.waitFor(SECOND_PROMPT);
  con.send(SECRET);
  assert.equal(await started, 0);
  const file = path.join(root, 'secrets', 'secrets.json');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { mail: { clientPassword: SECRET } });
  assert.equal(locked.length, 1, 'the new file is restricted too');
});

test('a damaged secrets file is refused before anything is asked, and its content is never repeated', async () => {
  for (const [name, content] of [
    ['set-secret-broken-json', '{"mail": "private words, not json'],
    ['set-secret-not-object', '[1, 2, 3]'],
    ['set-secret-null', 'null'],
  ]) {
    const { root, file } = rootWithSecrets(name, content);
    const before = readFileSync(file);
    const con = scriptedConsole();
    const started = run({ rootDir: root, input: con.input, output: con.output, errorOutput: con.output, requireTTY: false, lockFile: noLock });
    con.send(SECRET);
    con.end();
    assert.equal(await started, 1, name);
    assert.match(con.written(), /没能改邮箱密码/);
    assert.equal(con.written().includes(FIRST_PROMPT), false, 'nothing is asked first');
    assert.equal(con.written().includes('private words'), false);
    assert.deepEqual(readFileSync(file), before);
  }
});

test('a mail setting that is not an object is replaced by a valid one', async () => {
  const { root, file } = rootWithSecrets('set-secret-mail-shape', JSON.stringify({ ...OTHER_SECRETS, mail: 'not an object' }));
  const con = scriptedConsole();
  const started = run({ rootDir: root, input: con.input, output: con.output, errorOutput: con.output, requireTTY: false, lockFile: noLock });
  con.send(SECRET);
  await con.waitFor(SECOND_PROMPT);
  con.send(SECRET);
  assert.equal(await started, 0);
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([stored.mail, stored.ai, stored.publicEntrance], [{ clientPassword: SECRET }, OTHER_SECRETS.ai, OTHER_SECRETS.publicEntrance]);
});

test('the file is restricted while it is still empty, then renamed over the old one; a locker that fails leaves the old secrets untouched', async () => {
  const { root, file } = rootWithSecrets('set-secret-lock');
  const before = readFileSync(file);
  const seen = [];
  const good = scriptedConsole();
  const started = run({ rootDir: root, input: good.input, output: good.output, errorOutput: good.output, requireTTY: false, lockFile: (target) => seen.push({ target, size: statSync(target).size }) });
  good.send(SECRET);
  await good.waitFor(SECOND_PROMPT);
  good.send(SECRET);
  assert.equal(await started, 0);
  assert.equal(seen.length, 1);
  assert.equal(path.dirname(seen[0].target), path.dirname(file), 'the temporary file is beside the real one');
  assert.equal(seen[0].size, 0, 'restricted before it holds anything');
  assert.equal(existsSync(seen[0].target), false, 'and renamed over the real one');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...OTHER_SECRETS, mail: { clientPassword: SECRET } });

  writeFileSync(file, before);
  const failing = scriptedConsole();
  const refused = run({ rootDir: root, input: failing.input, output: failing.output, errorOutput: failing.output, requireTTY: false, lockFile: () => { throw new Error('made-up lock failure'); } });
  failing.send(SECRET);
  await failing.waitFor(SECOND_PROMPT);
  failing.send(SECRET);
  assert.equal(await refused, 1);
  assert.match(failing.written(), /没能改邮箱密码/);
  assert.equal(failing.written().includes(SECRET), false);
  assert.deepEqual(readFileSync(file), before);
  assert.equal(statSync(`${file}.new`).size, 0, 'the slot that was left holds nothing of the password');
});

test('the permissions are restricted with the Windows tools by their full path, by SID, without a shell and without repeating anything', () => {
  const calls = [];
  const run = (command, args, options) => {
    calls.push({ command, args, options });
    return calls.length === 1 ? { status: 0, stdout: '"DESKTOP\\Someone","S-1-5-21-1-2-3-4-5"\r\n' } : { status: 0 };
  };
  restrictWithIcacls('D:/somewhere/secrets.json.new', { run, systemRoot: 'C:\\Windows' });
  // By their full path: a shell earlier on PATH has a "whoami" of its own, which names no SID.
  assert.deepEqual(calls.map((one) => one.command), ['C:\\Windows\\System32\\whoami.exe', 'C:\\Windows\\System32\\icacls.exe']);
  assert.deepEqual(calls[0].args, ['/user', '/fo', 'csv', '/nh']);
  assert.deepEqual(calls[1].args, ['D:/somewhere/secrets.json.new', '/inheritance:r', '/grant:r', '*S-1-5-21-1-2-3-4-5:F', '*S-1-5-18:F', '*S-1-5-32-544:F', '/Q']);
  assert.ok(calls.every((one) => one.options.shell === undefined && one.options.encoding === 'utf8'));

  // A whoami that names no SID stops before icacls: nothing is restricted by guesswork.
  const blind = [];
  assert.throws(
    () => restrictWithIcacls('x', { run: (command) => { blind.push(command); return { status: 0, stdout: 'just a name' }; }, systemRoot: 'C:\\Windows' }),
    (err) => err instanceof Error && err.message === 'the current Windows user could not be named',
  );
  assert.deepEqual(blind, ['C:\\Windows\\System32\\whoami.exe']);
  // And icacls refusing is a failure of its own, in words that hold nothing of what it printed.
  let step = 0;
  assert.throws(
    () => restrictWithIcacls('x', { run: () => { step += 1; return step === 1 ? { status: 0, stdout: '"n","S-1-5-21-9-9"' } : { status: 5, stdout: 'private path text' }; }, systemRoot: 'C:\\Windows' }),
    (err) => err instanceof Error && err.message === 'the permissions of the secrets file could not be restricted' && !err.message.includes('private path text'),
  );
});

test('the two launchers run the one program and pass nothing of a command line on to it', () => {
  for (const name of ['set-secret.cmd', 'set-secret.ps1']) {
    const text = readFileSync(new URL(`../../scripts/${name}`, import.meta.url), 'utf8');
    assert.match(text, /src\\cli\\set-secret\.js/, name);
    assert.equal(text.includes('%*'), false, `${name} hands no argument on`);
    assert.equal(text.includes('$args'), false, `${name} hands no argument on`);
  }
});
