#!/usr/bin/env node
// Changes the mailbox client's password in secrets/secrets.json. Run it through scripts\set-secret.cmd.
// The password is typed twice at a hidden prompt. It is never read from a
// command-line argument or an environment variable, and the program refuses
// to run when its input is not a real terminal.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promptTwice } from './set-password.js';

/**
 * Reads the secrets file, or gives an empty object where there is none. A file that cannot be read as an object is
 * named without one word of what it holds: its content is secrets, and the message goes to the screen.
 * @param {string} secretsFile
 * @returns {Record<string, unknown>}
 */
export function readSecrets(secretsFile) {
  if (!existsSync(secretsFile)) return {};
  let parsed;
  try {
    // A byte-order mark at the start, as some editors of Windows write, is not part of the JSON.
    parsed = JSON.parse(readFileSync(secretsFile, 'utf8').replace(/^\uFEFF/u, ''));
  } catch {
    throw new Error('secrets/secrets.json 不是合法的 JSON，什么都没有改。');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('secrets/secrets.json 不是一个对象，什么都没有改。');
  return parsed;
}

/**
 * Restricts one file to the current user, SYSTEM and Administrators: the three the whole tree is locked to by
 * scripts/lock-acl.ps1, named the same way, by SID. The two Windows tools are called by their full path: on this
 * machine a shell earlier on PATH answers to "whoami" with a program of its own, which names no SID. No shell is
 * used, and neither command's output is shown anywhere.
 * @param {string} file
 * @param {{ run?: typeof spawnSync, systemRoot?: string }} [options] for the tests, which run nothing real
 */
export function restrictWithIcacls(file, { run = spawnSync, systemRoot = process.env.SystemRoot ?? 'C:\\Windows' } = {}) {
  const tools = path.join(systemRoot, 'System32');
  const user = run(path.join(tools, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  const sid = /S-1-\d+(?:-\d+)+/.exec(user.stdout ?? '');
  if (user.status !== 0 || sid === null) throw new Error('the current Windows user could not be named');
  // The path and the SIDs are arguments, whatever characters they hold.
  const restricted = run(path.join(tools, 'icacls.exe'), [file, '/inheritance:r', '/grant:r', `*${sid[0]}:F`, '*S-1-5-18:F', '*S-1-5-32-544:F', '/Q'], { encoding: 'utf8', windowsHide: true });
  if (restricted.status !== 0) throw new Error('the permissions of the secrets file could not be restricted');
}

/**
 * Writes the whole secrets file through a fixed temporary slot: the slot is made empty, restricted, filled, and
 * renamed over the real file. The workbench therefore never reads half a file, and a failure before the rename
 * leaves the old secrets exactly as they were. Nothing is deleted: the slot is overwritten next time.
 * @param {string} secretsFile
 * @param {Record<string, unknown>} secrets
 * @param {(file: string) => void} [lockFile]
 */
export function writeSecret(secretsFile, secrets, lockFile = restrictWithIcacls) {
  mkdirSync(path.dirname(secretsFile), { recursive: true });
  const slot = `${secretsFile}.new`;
  closeSync(openSync(slot, 'w', 0o600));
  lockFile(slot);
  writeFileSync(slot, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 });
  renameSync(slot, secretsFile);
}

/**
 * Process body: asks for the mailbox client's password twice and writes it into secrets/secrets.json, leaving every
 * other secret in the file as it was.
 *
 * The file is read before anything is typed: one that cannot be read is reported without making the person type.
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
    errorOutput.write('请在真实的控制台窗口里运行（scripts\\set-secret.cmd）：密码要在不回显的提示下输入。\n');
    return 1;
  }
  const secretsFile = path.join(rootDir, 'secrets', 'secrets.json');
  let secrets;
  try {
    secrets = readSecrets(secretsFile);
  } catch (err) {
    errorOutput.write(`没能改邮箱密码：${err instanceof Error ? err.message : '未知错误'}\n`);
    return 1;
  }
  // The workbench reads this value with the room at either end taken off (readMailPassword); the prompt keeps it the same way.
  const password = await promptTwice({
    input,
    output,
    first: '新的邮箱客户端密码（输入时不显示）：',
    second: '再输一遍密码：',
    cancelled: '已取消，密码没有改。',
    normalize: (value) => value.trim(),
    refuse: (value) => (value === '' ? '密码不能是空的。' : null),
  });
  if (password === null) return 1;
  const mail = secrets.mail !== null && typeof secrets.mail === 'object' && !Array.isArray(secrets.mail) ? secrets.mail : {};
  try {
    writeSecret(secretsFile, { ...secrets, mail: { ...mail, clientPassword: password } }, lockFile);
  } catch (err) {
    errorOutput.write(`没能改邮箱密码：${err instanceof Error ? err.message : '未知错误'}\n`);
    return 1;
  }
  output.write('邮箱客户端密码已改，下次启动工作台时生效。\n');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await run();
  } catch (err) {
    process.stderr.write(`没能改邮箱密码：${err instanceof Error ? err.message : '未知错误'}\n`);
    process.exitCode = 1;
  }
}
