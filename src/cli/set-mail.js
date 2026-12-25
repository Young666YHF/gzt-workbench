#!/usr/bin/env node
// Connects a mailbox: writes its account into config\app.json and switches that channel on, and writes the password
// of its client into secrets\secrets.json. Run it through scripts\set-mail.cmd.
// The account and the password are each typed twice at a hidden prompt, so that neither has to be told to a program
// that passes it on. Neither is read from a command-line argument or an environment variable, and the program refuses
// to run when its input is not a real terminal.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promptTwice } from './set-password.js';
import { readSecrets, restrictWithIcacls, writeSecret } from './set-secret.js';

const CANCELLED = '已取消，邮箱没有接入。';

/**
 * Reads the settings file, or gives an empty object where there is none. A file that cannot be read as an object is
 * named without one word of what it holds: nothing of a file is repeated on the screen.
 * @param {string} configFile
 * @returns {Record<string, unknown>}
 */
export function readSettings(configFile) {
  if (!existsSync(configFile)) return {};
  let parsed;
  try {
    // A byte-order mark at the start, as some editors of Windows write, is not part of the JSON.
    parsed = JSON.parse(readFileSync(configFile, 'utf8').replace(/^\uFEFF/u, ''));
  } catch {
    throw new Error('config/app.json 不是合法的 JSON，什么都没有改。');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('config/app.json 不是一个对象，什么都没有改。');
  return parsed;
}

/**
 * Writes the whole settings file through a fixed temporary slot that is renamed over the real one, as the secrets
 * file is written: the workbench never reads half a file, and nothing is deleted. The file is UTF-8 without a byte-order
 * mark, which is what the workbench reads.
 * @param {string} configFile
 * @param {Record<string, unknown>} settings
 */
export function writeSettings(configFile, settings) {
  mkdirSync(path.dirname(configFile), { recursive: true });
  const slot = `${configFile}.new`;
  writeFileSync(slot, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  renameSync(slot, configFile);
}

/**
 * Process body: asks for the account of the mailbox and the password of its client, each twice, and writes them.
 *
 * Both files are read before anything is typed, and the server of the mailbox is wanted of the settings: one that
 * cannot be read, or a mailbox without a server, is reported without making the person type anything.
 *
 * @param {{ rootDir?: string, input?: import('node:stream').Readable, output?: import('node:stream').Writable,
 *           errorOutput?: import('node:stream').Writable, requireTTY?: boolean, lockFile?: (file: string) => void }} [options]
 * @returns {Promise<number>} the process exit code
 */
export async function run({
  rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
  input = process.stdin,
  output = process.stdout,
  errorOutput = process.stderr,
  requireTTY = true,
  lockFile = restrictWithIcacls,
} = {}) {
  if (requireTTY && !input.isTTY) {
    errorOutput.write('请在真实的控制台窗口里运行（scripts\\set-mail.cmd）：账号和密码要在不回显的提示下输入。\n');
    return 1;
  }
  const configFile = path.join(rootDir, 'config', 'app.json');
  const secretsFile = path.join(rootDir, 'secrets', 'secrets.json');
  const failed = (err) => {
    errorOutput.write(`没能接入邮箱：${err instanceof Error ? err.message : '未知错误'}\n`);
    return 1;
  };
  let settings;
  let secrets;
  try {
    settings = readSettings(configFile);
    secrets = readSecrets(secretsFile);
  } catch (err) {
    return failed(err);
  }
  const mail = settings.mail !== null && typeof settings.mail === 'object' && !Array.isArray(settings.mail) ? settings.mail : {};
  // The server is the owner's to give beforehand, in the settings: a mailbox switched on without one would keep the workbench from starting.
  if (typeof mail.host !== 'string' || mail.host.trim() === '') {
    errorOutput.write('没能接入邮箱：邮箱服务器还没有写进 config\\app.json（mail.host），先写上它。\n');
    return 1;
  }

  const account = await promptTwice({
    input,
    output,
    first: '邮箱账号（输入时不显示）：',
    second: '再输一遍账号：',
    cancelled: CANCELLED,
    normalize: (value) => value.trim(),
    refuse: (value) => (value === '' || /\s/u.test(value) ? '账号不能是空的，中间也不能有空格。' : null),
  });
  if (account === null) return 1;
  // The workbench reads this value with the room at either end taken off (readMailPassword); the prompt keeps it the same way.
  const password = await promptTwice({
    input,
    output,
    first: '邮箱客户端密码（输入时不显示）：',
    second: '再输一遍密码：',
    cancelled: CANCELLED,
    normalize: (value) => value.trim(),
    refuse: (value) => (value === '' ? '密码不能是空的。' : null),
  });
  if (password === null) return 1;

  // The password first: should the settings then not be written, the mailbox stays as it was, switched off or as it was.
  const oldMail = secrets.mail !== null && typeof secrets.mail === 'object' && !Array.isArray(secrets.mail) ? secrets.mail : {};
  try {
    writeSecret(secretsFile, { ...secrets, mail: { ...oldMail, clientPassword: password } }, lockFile);
    writeSettings(configFile, { ...settings, mail: { ...mail, user: account, enabled: true } });
  } catch (err) {
    return failed(err);
  }
  output.write('邮箱已接入，下次启动工作台时生效。\n');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await run();
  } catch (err) {
    process.stderr.write(`没能接入邮箱：${err instanceof Error ? err.message : '未知错误'}\n`);
    process.exitCode = 1;
  }
}
