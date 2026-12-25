import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readSettings, run, writeSettings } from '../../src/cli/set-mail.js';
import { loadConfig } from '../../src/server/config.js';
import { fixture } from '../helpers.js';
import { scriptedConsole, terminal } from '../helpers/console.js';

// Every account and password in this file is made up. No real one is read or written by any test.

const ACCOUNT = 'someone@example.com';
const OTHER_ACCOUNT = 'someone.else@example.com';
const SECRET = 'a-made-up-client-password';
const OTHER = 'another-made-up-password';

const ACCOUNT_PROMPTS = ['邮箱账号（输入时不显示）：', '再输一遍账号：'];
const PASSWORD_PROMPTS = ['邮箱客户端密码（输入时不显示）：', '再输一遍密码：'];
const DONE = '邮箱已接入，下次启动工作台时生效。';
const CANCELLED = '已取消，邮箱没有接入。';

const SETTINGS = { password: { minLength: 12 }, wecom: { enabled: false }, mail: { host: 'mail.example.com', port: 993 } };
const SECRETS = { ai: { apiKey: 'a-made-up-model-key' }, mail: { clientPassword: 'an-old-made-up-password' } };

/** A root whose two files are as given on every run: a fixture is never removed, so they are written anew each time. */
function rootWith(name, { settings = SETTINGS, secrets = SECRETS, settingsText, secretsText } = {}) {
  const root = fixture(name);
  if (settings !== null) {
    mkdirSync(path.join(root, 'config'), { recursive: true });
    writeFileSync(path.join(root, 'config', 'app.json'), settingsText ?? JSON.stringify(settings, null, 2));
  }
  if (secrets !== null) {
    mkdirSync(path.join(root, 'secrets'), { recursive: true });
    writeFileSync(path.join(root, 'secrets', 'secrets.json'), secretsText ?? JSON.stringify(secrets, null, 2));
  }
  return { root, configFile: path.join(root, 'config', 'app.json'), secretsFile: path.join(root, 'secrets', 'secrets.json') };
}

const noLock = () => {};
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
/** The script of a console: which prompt it stands at, and what it types at each. */
const typed = { account: ACCOUNT, again: ACCOUNT, password: SECRET, repeated: SECRET };

test('in a terminal the four prompts stand on their own lines, nothing typed reaches the screen, and the two files hold the mailbox afterwards', async () => {
  const { root, configFile, secretsFile } = rootWith('set-mail-terminal');
  const con = terminal();
  const started = run({ rootDir: root, input: con.input, output: con.output, errorOutput: con.output, lockFile: noLock });
  for (const prompt of [ACCOUNT_PROMPTS[0], ACCOUNT_PROMPTS[1], PASSWORD_PROMPTS[0], PASSWORD_PROMPTS[1]]) {
    await con.waitFor(prompt);
    con.key(prompt === ACCOUNT_PROMPTS[0] || prompt === ACCOUNT_PROMPTS[1] ? typed.account : typed.password);
    con.key('\r');
  }
  assert.equal(await started, 0);
  const shown = con.written();
  assert.deepEqual(shown.split('\n'), [...ACCOUNT_PROMPTS, ...PASSWORD_PROMPTS, DONE, '']);
  for (const words of [ACCOUNT, SECRET, 'an-old-made-up-password']) assert.equal(shown.includes(words), false, words);
  assert.deepEqual(json(secretsFile), { ...SECRETS, mail: { clientPassword: SECRET } });
  assert.deepEqual(json(configFile), { ...SETTINGS, mail: { host: 'mail.example.com', port: 993, user: ACCOUNT, enabled: true } });
  // What the workbench will make of it: the mailbox on, with its server and its account.
  const cfg = loadConfig(root);
  assert.deepEqual([cfg.mail.enabled, cfg.mail.host, cfg.mail.user, cfg.mail.clientPassword], [true, 'mail.example.com', ACCOUNT, SECRET]);
  // Written the way the workbench reads: no byte-order mark.
  assert.equal(readFileSync(configFile).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false);
});

test('an account that differs the second time is refused before the password is asked, and nothing is written', async () => {
  const { root, configFile, secretsFile } = rootWith('set-mail-account-differs');
  const before = [readFileSync(configFile), readFileSync(secretsFile)];
  const con = scriptedConsole();
  const started = run({ rootDir: root, input: con.input, output: con.output, errorOutput: con.output, requireTTY: false, lockFile: noLock });
  con.send(ACCOUNT);
  await con.waitFor(ACCOUNT_PROMPTS[1]);
  con.send(OTHER_ACCOUNT);
  con.end();
  assert.equal(await started, 1);
  assert.match(con.written(), /两次输入不一致/);
  assert.equal(con.written().includes(PASSWORD_PROMPTS[0]), false);
  assert.deepEqual([readFileSync(configFile), readFileSync(secretsFile)], before);
});

test('passwords that differ leave both files exactly as they were', async () => {
  const { root, configFile, secretsFile } = rootWith('set-mail-password-differs');
  const before = [readFileSync(configFile), readFileSync(secretsFile)];
  const con = scriptedConsole();
  const started = run({ rootDir: root, input: con.input, output: con.output, errorOutput: con.output, requireTTY: false, lockFile: noLock });
  con.send(ACCOUNT);
  await con.waitFor(ACCOUNT_PROMPTS[1]);
  con.send(ACCOUNT);
  await con.waitFor(PASSWORD_PROMPTS[0]);
  con.send(SECRET);
  await con.waitFor(PASSWORD_PROMPTS[1]);
  con.send(OTHER);
  con.end();
  assert.equal(await started, 1);
  assert.match(con.written(), /两次输入不一致/);
  assert.deepEqual([readFileSync(configFile), readFileSync(secretsFile)], before);
});

test('Ctrl+C at the password leaves at once, says so on its own line, and changes nothing', async () => {
  const { root, configFile, secretsFile } = rootWith('set-mail-cancel');
  const before = [readFileSync(configFile), readFileSync(secretsFile)];
  const con = terminal();
  const started = run({ rootDir: root, input: con.input, output: con.output, errorOutput: con.output, lockFile: noLock });
  await con.waitFor(ACCOUNT_PROMPTS[0]);
  con.key(`${ACCOUNT}\r`);
  await con.waitFor(ACCOUNT_PROMPTS[1]);
  con.key(`${ACCOUNT}\r`);
  await con.waitFor(PASSWORD_PROMPTS[0]);
  con.key('\x03');
  assert.equal(await started, 1);
  const shown = con.written();
  assert.equal(shown.split('\n').at(-2), CANCELLED);
  assert.equal(shown.includes(ACCOUNT), false);
  assert.equal(shown.includes(PASSWORD_PROMPTS[1]), false);
  assert.deepEqual([readFileSync(configFile), readFileSync(secretsFile)], before);
});

test('an account with nothing in it, or with room inside it, is refused before it is asked twice', async () => {
  for (const [index, account] of ['   ', 'some one@example.com'].entries()) {
    const { root, configFile, secretsFile } = rootWith(`set-mail-account-refused-${index}`);
    const before = [readFileSync(configFile), readFileSync(secretsFile)];
    const con = scriptedConsole();
    const started = run({ rootDir: root, input: con.input, output: con.output, errorOutput: con.output, requireTTY: false, lockFile: noLock });
    con.send(account);
    con.end();
    assert.equal(await started, 1);
    assert.match(con.written(), /账号不能是空的，中间也不能有空格/);
    assert.equal(con.written().includes(ACCOUNT_PROMPTS[1]), false);
    assert.deepEqual([readFileSync(configFile), readFileSync(secretsFile)], before);
  }
});

test('a mailbox without a server is refused before anything is typed', async () => {
  for (const [index, mail] of [undefined, { host: '' }, { host: '   ' }, { host: 4 }, 'made-up'].entries()) {
    const { root, configFile, secretsFile } = rootWith(`set-mail-no-server-${index}`, { settings: { ...SETTINGS, mail } });
    const before = [readFileSync(configFile), readFileSync(secretsFile)];
    const con = scriptedConsole();
    const started = run({ rootDir: root, input: con.input, output: con.output, errorOutput: con.output, requireTTY: false, lockFile: noLock });
    con.end();
    assert.equal(await started, 1);
    assert.match(con.written(), /邮箱服务器还没有写进/);
    assert.equal(con.written().includes(ACCOUNT_PROMPTS[0]), false);
    assert.deepEqual([readFileSync(configFile), readFileSync(secretsFile)], before);
  }
});

test('a settings file or a secrets file that cannot be read is named without one word of what it holds', async () => {
  // A settings file that is not JSON.
  const broken = rootWith('set-mail-settings-broken', { settingsText: '{ "mail": made-up private text' });
  const con = scriptedConsole();
  const started = run({ rootDir: broken.root, input: con.input, output: con.output, errorOutput: con.output, requireTTY: false, lockFile: noLock });
  con.end();
  assert.equal(await started, 1);
  assert.match(con.written(), /config\/app\.json 不是合法的 JSON/);
  assert.equal(con.written().includes('made-up private text'), false);
  // A secrets file that is not an object (here a JSON string), while what it holds stays off the screen.
  const notObject = rootWith('set-mail-secrets-shape', { secretsText: '"made-up secret text"' });
  const other = scriptedConsole();
  const refused = run({ rootDir: notObject.root, input: other.input, output: other.output, errorOutput: other.output, requireTTY: false, lockFile: noLock });
  other.end();
  assert.equal(await refused, 1);
  assert.match(other.written(), /secrets\/secrets\.json 不是一个对象/);
  assert.equal(other.written().includes('made-up secret text'), false);
});

test('without a secrets file one is made, and a byte-order mark before the settings is forgiven', async () => {
  const { root, configFile, secretsFile } = rootWith('set-mail-fresh', { secrets: null, settingsText: `\uFEFF${JSON.stringify(SETTINGS, null, 2)}` });
  const con = scriptedConsole();
  const started = run({ rootDir: root, input: con.input, output: con.output, errorOutput: con.output, requireTTY: false, lockFile: noLock });
  // One line at a time, each after its prompt: the two questions are asked by two readers of the same input, and a
  // line that arrives before its reader is there is not kept for it.
  for (const [index, prompt] of [ACCOUNT_PROMPTS[0], ACCOUNT_PROMPTS[1], PASSWORD_PROMPTS[0], PASSWORD_PROMPTS[1]].entries()) {
    await con.waitFor(prompt);
    con.send(index < 2 ? ACCOUNT : SECRET);
  }
  con.end();
  assert.equal(await started, 0);
  assert.deepEqual(json(secretsFile), { mail: { clientPassword: SECRET } });
  assert.equal(json(configFile).mail.user, ACCOUNT);
});

test('it refuses to run when its input is not a terminal, and changes nothing', async () => {
  const { root, configFile, secretsFile } = rootWith('set-mail-not-terminal');
  const before = [readFileSync(configFile), readFileSync(secretsFile)];
  const con = scriptedConsole();
  const said = [];
  const started = run({ rootDir: root, input: con.input, output: con.output, errorOutput: { write: (chunk) => { said.push(String(chunk)); return true; } } });
  con.end();
  assert.equal(await started, 1);
  assert.match(said.join(''), /请在真实的控制台窗口里运行/);
  assert.deepEqual([readFileSync(configFile), readFileSync(secretsFile)], before);
});

test('the settings are written through a temporary slot renamed over the real one, keeping every other setting', () => {
  const file = path.join(fixture('set-mail-slot'), 'config', 'app.json');
  writeSettings(file, { a: 1, mail: { host: 'mail.example.com' } });
  writeSettings(file, { ...readSettings(file), b: [1, 2], mail: { ...readSettings(file).mail, user: ACCOUNT } });
  assert.deepEqual(readSettings(file), { a: 1, b: [1, 2], mail: { host: 'mail.example.com', user: ACCOUNT } });
  assert.equal(readFileSync(file, 'utf8').startsWith('{\r\n  "a": 1,') || readFileSync(file, 'utf8').startsWith('{\n  "a": 1,'), true);
});

test('the batch launcher runs the one program and passes nothing of a command line on to it', () => {
  const text = readFileSync(new URL('../../scripts/set-mail.cmd', import.meta.url), 'utf8');
  assert.match(text, /src\\cli\\set-mail\.js/);
  assert.equal(text.includes('%*'), false, 'it hands no argument on');
  assert.equal(text.includes('%1'), false, 'it hands no argument on');
});
