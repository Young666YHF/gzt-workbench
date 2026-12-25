#!/usr/bin/env node
// Sets or resets the workbench passphrase. Run it through scripts\reset-password.cmd.
// The passphrase is typed twice at a hidden prompt. It is never read from a
// command-line argument or an environment variable, and the program refuses
// to run when its input is not a real terminal.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { openDatabase, migrate } from '../db/index.js';
import { MIN_PASSPHRASE_LENGTH, setPassword } from '../server/auth/account.js';
import { normalizePassphrase, passphraseLength } from '../server/auth/password.js';
import { loadConfig } from '../server/config.js';

/**
 * Asks for one secret value twice at a hidden prompt. Typed characters are not
 * echoed when the input is a terminal. The first entry cannot be recalled with
 * the up arrow at the second prompt: asked twice, it is meant to be typed
 * twice. Both entries are read without what `normalize` takes off either end.
 * Ctrl+C, or an input that ends before both entries are in, is no answer.
 *
 * @param {{ input?: import('node:stream').Readable, output?: import('node:stream').Writable, first: string, second: string,
 *           cancelled: string, normalize: (value: string) => string, refuse: (value: string) => string | null }} options
 *   `refuse` gives the sentence that refuses the first entry, or null when the second may be asked for
 * @returns {Promise<string | null>} the value, or null when it was refused or there was no answer to be had
 */
export async function promptTwice({ input = process.stdin, output = process.stdout, first, second, cancelled, normalize, refuse }) {
  const terminal = Boolean(input.isTTY);
  // In a terminal, readline keeps a line of its own on the screen. Asked
  // something, it clears from the cursor to the bottom of the screen, which
  // took the prompt off the screen the moment the prompt was written, and left
  // a blank window. So it is given a screen of its own, one that shows
  // nothing; every line the person sees is written to the real one here.
  const nothing = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const rl = readline.createInterface({ input, output: nothing, terminal, historySize: 0 });
  try {
    if (terminal) {
      // In a terminal readline passes Ctrl+C on instead of closing by itself.
      rl.on('SIGINT', () => rl.close());
      return await dialogue(typedAt(rl), { output, first, second, cancelled, normalize, refuse });
    }
    // Not a terminal, as when a script hands over both entries in one piece.
    // readline's question listens for one line from the moment it is asked: a
    // line that arrived before was lost, and the second entry with it.
    return await dialogue(lineByLine(rl), { output, first, second, cancelled, normalize, refuse });
  } finally {
    rl.close();
  }
}

/**
 * Asks for the passphrase twice, as the sign-in page reads it: without the
 * whitespace at either end, and at least `minLength` characters long.
 *
 * @param {{ input?: import('node:stream').Readable, output?: import('node:stream').Writable, minLength?: number }} [options]
 * @returns {Promise<string | null>} the passphrase, or null when it is too
 *   short or the two entries differ, or when there is no answer to be had
 *   (Ctrl+C, an input that ended), in which case the screen says that the
 *   passphrase was not changed
 */
export async function promptNewPassphrase({ input = process.stdin, output = process.stdout, minLength = MIN_PASSPHRASE_LENGTH } = {}) {
  return promptTwice({
    input,
    output,
    first: `新口令（至少 ${minLength} 位，输入时不显示）：`,
    second: '再输一遍口令：',
    cancelled: '已取消，口令没有改。',
    normalize: normalizePassphrase,
    refuse: (value) => (passphraseLength(value) < minLength ? `太短了：至少要 ${minLength} 位。` : null),
  });
}

/**
 * Asks for the value twice through `next`, which gives one entry or null when
 * there is none to be had.
 * @param {() => Promise<string | null>} next
 * @param {{ output: import('node:stream').Writable, first: string, second: string, cancelled: string,
 *           normalize: (value: string) => string, refuse: (value: string) => string | null }} options
 * @returns {Promise<string | null>}
 */
async function dialogue(next, { output, first, second, cancelled, normalize, refuse }) {
  /** One entry. The Enter, the Ctrl+C or the end of the input that ended it puts nothing on the screen: its line break is put there. */
  const ask = async (text) => {
    output.write(text);
    const answer = await next();
    output.write('\n');
    return answer;
  };
  const entered = await ask(first);
  if (entered === null) return notChanged(output, cancelled);
  const value = normalize(entered);
  const refusal = refuse(value);
  if (refusal !== null) {
    output.write(`${refusal}\n`);
    return null;
  }
  const repeated = await ask(second);
  if (repeated === null) return notChanged(output, cancelled);
  if (normalize(repeated) !== value) {
    output.write('两次输入不一致。\n');
    return null;
  }
  return value;
}

const notChanged = (output, words) => {
  output.write(`${words}\n`);
  return null;
};

/** One entry typed at a terminal, or null when there is none to be had: Ctrl+C was pressed, or the input ended. */
const typedAt = (rl) => () =>
  new Promise((resolve) => {
    if (rl.closed) return resolve(null);
    const onClosed = () => resolve(null);
    rl.once('close', onClosed);
    rl.question('', (answer) => {
      rl.removeListener('close', onClosed);
      resolve(answer);
    });
  });

/**
 * Gives the lines of an input that is not a terminal one at a time, as they
 * arrive, and null once the input has ended and its lines are used up. readline
 * does the splitting, across chunks and characters cut in two by a chunk's end.
 * @param {import('node:readline').Interface} rl
 * @returns {() => Promise<string | null>}
 */
const lineByLine = (rl) => {
  const lines = [];
  const waiting = [];
  let ended = false;
  rl.on('line', (line) => (waiting.length > 0 ? waiting.shift()(line) : lines.push(line)));
  rl.on('close', () => {
    ended = true;
    for (const giveUp of waiting.splice(0)) giveUp(null);
  });
  return () => {
    if (lines.length > 0) return Promise.resolve(lines.shift());
    return ended ? Promise.resolve(null) : new Promise((resolve) => waiting.push(resolve));
  };
};

/**
 * Process body: asks for the passphrase and stores it.
 *
 * The configuration is read before anything is typed: it names the shortest
 * length the prompt asks for, and a configuration that cannot be read is
 * reported without making the person type a passphrase first.
 *
 * @param {{ rootDir?: string, input?: import('node:stream').Readable, output?: import('node:stream').Writable,
 *           errorOutput?: import('node:stream').Writable, requireTTY?: boolean, now?: () => number }} [options]
 * @returns {Promise<number>} the process exit code
 */
export async function run({
  rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
  input = process.stdin,
  output = process.stdout,
  errorOutput = process.stderr,
  requireTTY = true,
  now = Date.now,
} = {}) {
  if (requireTTY && !input.isTTY) {
    errorOutput.write('请在真实的控制台窗口里运行（scripts\\reset-password.cmd）：口令要在不回显的提示下输入。\n');
    return 1;
  }
  const config = loadConfig(rootDir);
  const minLength = config.password.minLength;
  const passphrase = await promptNewPassphrase({ input, output, minLength });
  if (passphrase === null) return 1;

  mkdirSync(path.dirname(config.db.path), { recursive: true });
  const db = openDatabase(config.db.path);
  try {
    migrate(db);
    setPassword(db, { passphrase, now: now(), auditDir: config.audit.dir, minLength });
  } finally {
    db.close();
  }
  output.write('口令已设置，所有旧会话已失效。\n');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await run();
  } catch (err) {
    process.stderr.write(`没能设置口令：${err.message}\n`);
    process.exitCode = 1;
  }
}
