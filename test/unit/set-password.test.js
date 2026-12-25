import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { openDatabase } from '../../src/db/index.js';
import { ConfigError } from '../../src/server/config.js';
import { verifyPassword } from '../../src/server/auth/password.js';
import { promptNewPassphrase, run } from '../../src/cli/set-password.js';
import { fixture, freshDbFile } from '../helpers.js';

const GOOD = 'correct horse battery staple';
const SECOND_PROMPT = '再输一遍';

/** A screen that keeps what was written to it, and lets a test wait for a line of it. */
function screen() {
  let written = '';
  const waiting = [];
  const output = new Writable({
    write(chunk, _encoding, done) {
      written += chunk.toString();
      for (const check of waiting.splice(0)) check();
      done();
    },
  });
  return {
    output,
    written: () => written,
    /** Resolves once `text` has appeared on the screen. */
    waitFor: (text) =>
      new Promise((resolve) => {
        const check = () => {
          if (written.includes(text)) resolve();
          else waiting.push(check);
        };
        check();
      }),
  };
}

/** A console that is not a terminal, as when the script is run by a test: each `send` delivers one line. */
function scriptedConsole() {
  const input = new Readable({ read() {} });
  const { output, written, waitFor } = screen();
  return { input, output, written, waitFor, send: (line) => input.push(`${line}\n`), end: () => input.push(null) };
}

/** A terminal as readline sees one: raw-mode input that is a TTY, and a screen. `key` presses keys. */
function terminal() {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  const { output, written, waitFor } = screen();
  output.isTTY = true;
  output.columns = 80;
  return { input, output, written, waitFor, key: (keys) => input.write(keys) };
}

const start = (con) => promptNewPassphrase({ input: con.input, output: con.output });

// The window of scripts\reset-password.cmd is a terminal. There, readline keeps
// a line of its own on the screen: asked something, it clears from the cursor to
// the bottom of the screen, which took the prompt off the screen the moment the
// prompt was written, and left a blank window.

test('in a terminal the screen shows the two prompts, each on its own line, and nothing of what was typed', async () => {
  const con = terminal();
  const prompt = start(con);
  await con.waitFor('新口令');
  con.key(GOOD);
  con.key('\r');
  await con.waitFor(SECOND_PROMPT);
  con.key(GOOD);
  con.key('\r');
  assert.equal(await prompt, GOOD);
  const shown = con.written();
  assert.ok(!shown.includes('\u001b'), `control sequences reached the screen: ${JSON.stringify(shown)}`);
  assert.ok(!shown.includes(GOOD), 'typed text reached the screen');
  assert.deepEqual(shown.split('\n'), ['新口令（至少 10 位，输入时不显示）：', '再输一遍口令：', '']);
});

test('in a terminal a correction does not reach the screen either', async () => {
  const con = terminal();
  const prompt = start(con);
  await con.waitFor('新口令');
  // A wrong character, taken back with Backspace.
  con.key(`${GOOD.slice(0, 3)}X`);
  con.key('\x7f');
  con.key(GOOD.slice(3));
  con.key('\r');
  await con.waitFor(SECOND_PROMPT);
  con.key(GOOD);
  con.key('\r');
  assert.equal(await prompt, GOOD);
  assert.ok(!con.written().includes('\u001b'));
  assert.ok(!con.written().includes('X'));
});

test('the up arrow does not bring the first entry back at the second prompt', async () => {
  const con = terminal();
  const prompt = start(con);
  await con.waitFor('新口令');
  con.key(GOOD);
  con.key('\r');
  await con.waitFor(SECOND_PROMPT);
  con.key('\u001b[A');
  con.key('\r');
  // Asking again is there so that a slip in the first entry is caught; recalled, it would catch nothing.
  assert.equal(await prompt, null);
  assert.match(con.written(), /两次输入不一致/);
});

test('Ctrl+C in a terminal leaves at once and says so on its own line, with no word about the length', async () => {
  const con = terminal();
  const prompt = start(con);
  await con.waitFor('新口令');
  con.key('\x03');
  assert.equal(await prompt, null);
  const shown = con.written();
  assert.deepEqual(shown.split('\n'), ['新口令（至少 10 位，输入时不显示）：', '已取消，口令没有改。', '']);
  assert.ok(!shown.includes('太短'));
});

test('Ctrl+C in a terminal at the second prompt says the same, and nothing of a mismatch', async () => {
  const con = terminal();
  const prompt = start(con);
  await con.waitFor('新口令');
  con.key(GOOD);
  con.key('\r');
  await con.waitFor(SECOND_PROMPT);
  con.key('\x03');
  assert.equal(await prompt, null);
  const shown = con.written();
  assert.deepEqual(shown.split('\n'), ['新口令（至少 10 位，输入时不显示）：', '再输一遍口令：', '已取消，口令没有改。', '']);
  assert.ok(!shown.includes('不一致'), shown);
});

test('two matching entries of enough length are accepted', async () => {
  const con = scriptedConsole();
  const prompt = start(con);
  con.send(GOOD);
  await con.waitFor(SECOND_PROMPT);
  con.send(GOOD);
  assert.equal(await prompt, GOOD);
});

test('a passphrase below the minimum length is refused before it is asked twice', async () => {
  const con = scriptedConsole();
  const prompt = start(con);
  con.send('too short');
  assert.equal(await prompt, null);
  // The refusal names the minimum, and it is asked only once.
  assert.match(con.written(), /太短.*10/);
  assert.ok(!con.written().includes(SECOND_PROMPT));
});

test('whitespace pasted around a passphrase is not part of it, and cannot make up its length either', async () => {
  const padded = scriptedConsole();
  const prompt = start(padded);
  padded.send(`  ${GOOD} \t`);
  await padded.waitFor(SECOND_PROMPT);
  padded.send(`　${GOOD}　`);
  assert.equal(await prompt, GOOD);

  const thin = scriptedConsole();
  const refused = start(thin);
  thin.send(`   ${'x'.repeat(9)}   `);
  assert.equal(await refused, null);
  assert.match(thin.written(), /太短.*10/);
});

test('the minimum the prompt asks for and names is the one it is given', async () => {
  const con = scriptedConsole();
  const prompt = promptNewPassphrase({ input: con.input, output: con.output, minLength: 24 });
  // Long enough for the default of ten, too short for the twenty-four asked here.
  con.send(GOOD);
  await con.waitFor(SECOND_PROMPT);
  con.send(GOOD);
  assert.equal(await prompt, GOOD);
  assert.match(con.written(), /至少 24 位/);

  const short = scriptedConsole();
  const refused = promptNewPassphrase({ input: short.input, output: short.output, minLength: 24 });
  short.send('x'.repeat(23));
  assert.equal(await refused, null);
  assert.match(short.written(), /太短.*24/);
});

test('the prompt counts characters, not code units: nine key emojis are nine', async () => {
  const con = scriptedConsole();
  const prompt = start(con);
  con.send('🔑'.repeat(9));
  con.end();
  assert.equal(await prompt, null);
  assert.match(con.written(), /太短.*10/);
});

test('two entries that differ are refused', async () => {
  const con = scriptedConsole();
  const prompt = start(con);
  con.send(GOOD);
  await con.waitFor(SECOND_PROMPT);
  con.send('another long passphrase x');
  assert.equal(await prompt, null);
  assert.match(con.written(), /两次.*不一致/);
});

test('input that ends before the second entry is refused instead of crashing, and says the passphrase was not changed', async () => {
  const con = scriptedConsole();
  const prompt = start(con);
  con.send(GOOD);
  await con.waitFor(SECOND_PROMPT);
  con.end();
  assert.equal(await prompt, null);
  const shown = con.written();
  assert.match(shown, /已取消，口令没有改。/);
  assert.ok(!shown.includes('不一致'), shown);
});

test('a script that hands over both entries in one piece has both of them read', async () => {
  // Read one line at a time as readline goes, the second line came and went before the second prompt was asked.
  const together = scriptedConsole();
  const prompt = start(together);
  together.send(GOOD);
  together.send(GOOD);
  together.end();
  assert.equal(await prompt, GOOD);

  // And the same, when the two differ.
  const differing = scriptedConsole();
  const refused = start(differing);
  differing.send(GOOD);
  differing.send('another long passphrase x');
  differing.end();
  assert.equal(await refused, null);
  assert.match(differing.written(), /两次.*不一致/);
  assert.ok(!differing.written().includes('已取消'), differing.written());
});

test('a line that a script sends in two pieces is one line', async () => {
  const con = scriptedConsole();
  const prompt = start(con);
  con.input.push(GOOD.slice(0, 10));
  await con.waitFor('新口令');
  con.input.push(`${GOOD.slice(10)}\n`);
  con.send(GOOD);
  con.end();
  assert.equal(await prompt, GOOD);
});

test('run asks for and keeps the shortest length app.json names, reading the configuration first', async () => {
  const root = fixture('cli-minlength');
  mkdirSync(path.join(root, 'config'), { recursive: true });
  writeFileSync(path.join(root, 'config', 'app.json'), JSON.stringify({ password: { minLength: 20 } }));
  // Started from a blank database every time: what an earlier run left must not stand in for a write that failed.
  const dbFile = freshDbFile(path.join(root, 'data', 'gzt.db'));

  const short = scriptedConsole();
  const refused = run({ rootDir: root, input: short.input, output: short.output, requireTTY: false });
  short.send('x'.repeat(19));
  short.end();
  assert.equal(await refused, 1);
  assert.match(short.written(), /至少 20 位/);
  assert.match(short.written(), /太短.*20/);

  const good = scriptedConsole();
  const accepted = run({ rootDir: root, input: good.input, output: good.output, requireTTY: false });
  good.send('x'.repeat(20));
  await good.waitFor(SECOND_PROMPT);
  good.send('x'.repeat(20));
  assert.equal(await accepted, 0);
  assert.match(good.written(), /口令已设置/);
  const db = openDatabase(dbFile);
  const { salt, hash, scrypt_n: n } = db.prepare('select salt, hash, scrypt_n from account where id = 1').get();
  db.close();
  assert.equal(verifyPassword('x'.repeat(20), { salt, hash, n }), true);
});

test('a configuration that cannot be read is refused before anything is asked', async () => {
  const root = fixture('cli-bad-config');
  mkdirSync(path.join(root, 'config'), { recursive: true });
  writeFileSync(path.join(root, 'config', 'app.json'), '{ not json');
  const con = scriptedConsole();
  await assert.rejects(run({ rootDir: root, input: con.input, output: con.output, requireTTY: false }), ConfigError);
  assert.ok(!con.written().includes('新口令'));
});

test('run refuses to ask for a passphrase when its input is not a real terminal', async () => {
  const con = scriptedConsole();
  assert.equal(await run({ rootDir: fixture('cli-minlength'), input: con.input, output: con.output, errorOutput: con.output }), 1);
  assert.match(con.written(), /请在真实的控制台窗口里运行/);
  assert.ok(!con.written().includes('新口令'));
});
