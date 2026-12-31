// More of what a fixture needs for the steps in which a person types, the workbench runs, or the collector is run:
// the fact of the passphrase in a database of the root's own, a health answer on a port, the window a step opened, and
// the stand-in of the collector of WeCom.
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../../src/db/index.js';
import { SUFFIX, alive, book, makeRoot, notes, put, powerShell, putNode, sharedNode, text } from './helpers.js';

let desktop;

/** Whether this session has a desktop to open a window on: asked of the system once. */
export function interactive() {
  if (desktop === undefined) desktop = powerShell(['-NoProfile', '-Command', '[Environment]::UserInteractive'], { timeout: 60000 }).stdout.trim() === 'True';
  return desktop;
}

/** Skip these tests where there is no desktop to open a window on (a session without one, as over SSH). */
export const NO_DESKTOP = interactive() ? false : 'this session has no desktop: a window cannot be opened here';

/** A port nothing listens on. */
export async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** A server of the test's own on the loopback address that answers the health question as the workbench does. */
export async function healthOn(port) {
  const asked = [];
  const server = createServer((request, response) => {
    asked.push(request.url);
    if (request.url === '/api/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { port, asked, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** The database of the workbench with its tables as the workbench makes them, in the root's data folder. */
function databaseOf(root) {
  const file = path.join(root, 'data', 'gzt.db');
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  migrate(db);
  return { file, db };
}

/**
 * The fact of the sign-in step, staged by the test: the database with a passphrase set. What is stored is a made-up
 * salt and hash that are not those of any passphrase.
 */
export function withPassphrase(root) {
  const { file, db } = databaseOf(root);
  db.prepare('INSERT OR REPLACE INTO account (id, salt, hash, scrypt_n, updated_at) VALUES (1, ?, ?, ?, ?)').run('made-up-salt', 'made-up-hash', 1, 0);
  db.close();
  return file;
}

/** The database as a start leaves it before any passphrase was ever set: there is a table of the account, and no row. */
export function withoutPassphrase(root) {
  const { file, db } = databaseOf(root);
  db.close();
  return file;
}

/** The settings of the root with the mailbox switched on and naming an account: the fact of the mailbox step. */
export function withMailbox(root, extra = {}) {
  put(path.join(root, 'config', 'app.json'), JSON.stringify({ port: 17800, mail: { enabled: true, host: 'imap.example.invalid', user: 'a.person@example.invalid' }, ...extra }, null, 1));
}

/** The process of the window a step opened last, where it is still open. */
export function windowOf(root) {
  const state = JSON.parse(text(path.join(root, '.gzt-setup', 'state.json')) ?? '{}');
  const pid = state.window?.pid;
  return pid !== undefined && alive(pid) ? pid : undefined;
}

/** Ends the window a step opened, with what it started (the stand-in of the command, and that command's ping). */
export function closeWindow(pid) {
  if (pid === undefined || !alive(pid)) return;
  // A process id may be another program's by now. It is asked for its command line first, and only the window of a
  // fixture root (its own name and that of the command it runs) is ever ended, by the two fixture roots this session
  // made. Nothing outside one of those roots can be ended from here.
  // A process id may be another program's by now. It is asked for its command line first, and only a window of this
  // fixture area is ever ended. (The id is a whole number of ours, and is put into the command as a number.)
  if (!Number.isInteger(pid)) throw new Error('a window is asked for by its id');
  const script = [
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue`,
    'if (-not $p) { exit 0 }',
    '$line = [string]$p.CommandLine',
    'if ($line.IndexOf("data\\tmp\\test\\installer", [StringComparison]::OrdinalIgnoreCase) -lt 0) { Write-Output ("NOT THIS FIXTURE: " + $line); exit 3 }',
    `Stop-Process -Id ${pid} -Force`,
  ].join('\r\n');
  const asked = powerShell(['-NoProfile', '-Command', script], { timeout: 60000 });
  if (asked.stdout.includes('NOT THIS FIXTURE')) throw new Error(`the window ${pid} is not this fixture's; nothing was ended`);
  if (alive(pid)) throw new Error(`the window ${pid} could not be ended: ${asked.stderr}`);
}

/** Waits until a process has ended. */
export async function gone(pid) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && alive(pid)) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (alive(pid)) throw new Error(`process ${pid} is still running`);
}

/**
 * Takes the long wait out of the copy of lib\wecom.ps1 in a fixture root, the way test\helpers\watchdog.js takes the
 * pause out of the watchdog: the run of the collector is given up on after three seconds instead of ten minutes.
 * @param {string} root
 */
export function shortCollectorWait(root) {
  const file = path.join(root, 'installer', 'lib', 'wecom.ps1');
  const line = '$script:wecomRunSeconds = 600';
  const copy = text(file).replaceAll('\r\n', '\n');
  if (copy.split(line).length !== 2) throw new Error('expected the line of the wait once in lib\\wecom.ps1');
  put(file, copy.replace(line, () => '$script:wecomRunSeconds = 3'), { crlf: true });
}

/** What the collector of WeCom writes in its note, as its own collector_status.py words it. */
export const REASONS = Object.freeze({
  waiting_client: '企业微信没有运行，登录后会在 15 分钟内自动接上',
  no_account: '找不到企业微信的账号数据，请先在企业微信里登录',
  key_not_found: '企业微信在运行，但没有找到密钥',
  unsupported: '企业微信 9.9.9.9999 暂不支持，没有找到密钥',
  error: '采集出错，详细信息在本目录的 sync.log 里',
});

// The stand-in of the collector of WeCom. The rehearsal has the installer start it with the Node of the tests in the
// place of the embedded Python, and with the collector's own script named as the file to run (which Node cannot run:
// a .py file in a package of modules). The stand-in is loaded before that file would be (it is a .cjs file, given with
// --require), does the collector's work and ends the process. It prints what the real one prints on success (the
// account) and on failure (a traceback with a path of this machine), writes the note the book asks for, and answers
// with the code the book names. The script it was named with is where the root is found.
export const COLLECTOR = `const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { homedir } = require('node:os');
const path = require('node:path');
const script = process.argv[1];
const root = path.resolve(path.dirname(script), '..', '..');
const book = JSON.parse(readFileSync(path.join(root, '.gzt-setup', 'rehearsal.json'), 'utf8'));
const want = book.collector ?? { state: 'ok' };
appendFileSync(path.join(root, '.gzt-setup', 'stub-notes.jsonl'), JSON.stringify({ script: 'collector', parameters: { argv: process.argv.slice(1), flags: process.execArgv, cwd: process.cwd(), exe: process.execPath } }) + '\\n');
console.log('SYNC OK account=ACCOUNT-MARKER-7f3a key_sha=1a2b3c4d');
console.error('Traceback (most recent call last): TRACEBACK-MARKER ' + path.join(homedir(), 'somewhere', 'a-file.py'));
if (want.sleep) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, want.sleep);
if (want.state !== 'none') {
  const archive = path.join(root, 'collectors', 'wecom', 'archive');
  mkdirSync(archive, { recursive: true });
  const at = want.stale ? '2020-01-01T00:00:00+08:00' : new Date().toISOString();
  writeFileSync(path.join(archive, 'collector-status.json'), JSON.stringify({ schema: 1, channel: 'wecom', state: want.state, reason: want.reason ?? '', clientVersion: '', at }));
}
if (want.exit) process.exitCode = want.exit;
`;

/**
 * A root ready for the step of WeCom: the stand-in of the collector in place, the two files of the Python beside the
 * workbench, and what the collector will write in its note.
 * @param {string} name
 * @param {{ state?: string, reason?: string, sleep?: number, exit?: number, stale?: boolean }} [collector]
 * @returns {string} the root
 */
export function wecomRoot(name, collector = { state: 'ok' }) {
  const root = makeRoot(name);
  put(path.join(root, 'collectors', 'wecom', 'wxwork_archive_sync.py'), 'raise SystemExit("this is the place of the collector; the stand-in is loaded before it")\n');
  for (const name_ of ['python.exe', 'pythonw.exe']) put(path.join(root, 'runtime', 'python', name_), 'a stand-in, not a program\n');
  const standIn = path.join(root, '.gzt-setup', 'collector-stand-in.cjs');
  put(standIn, COLLECTOR);
  book(root, { collector, collectorStub: standIn });
  return root;
}

/** A stand-in for npm, where the installer keeps it: it writes down how it was asked, writes what npm writes, and fails when a file says so. */
export const NPM_STUB = `import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
appendFileSync(path.join(root, '.gzt-setup', 'stub-notes.jsonl'), JSON.stringify({ script: 'npm', parameters: { argv: process.argv.slice(2), cwd: process.cwd(), pathFirst: (process.env.PATH || '').split(';')[0], node: process.execPath } }) + '\\n');
for (let i = 1; i <= 25; i += 1) process.stderr.write('npm line ' + i + '\\n');
if (existsSync(path.join(root, '.gzt-setup', 'stub-npm-fail'))) {
  process.stderr.write('npm ERR! code ECONNRESET\\n');
  process.exitCode = 1;
} else {
  // What npm leaves: the folder of what was installed.
  mkdirSync(path.join(root, 'node_modules', 'a-package-made-up'), { recursive: true });
  writeFileSync(path.join(root, 'node_modules', 'a-package-made-up', 'index.js'), 'module.exports = {};\\n');
}
`;

// ---------------------------------------------------------------- the channel of the chat client (qmx)

/** The scheduled task of the local-DB QMX collector (and legacy watchdog name for cleanup tests), with the test suffix. */
export const QMX_TASKS = Object.freeze([`GztQmxArchive${SUFFIX}`, `GztQmxWatchdog${SUFFIX}`]);
/** What the collector of the chat client writes in its note, as its own status-reasons.json words it. */
export const QMX_REASONS = Object.freeze({
  no_account: '找不到量子密信的本地数据，请先打开并登录量子密信',
  unsupported: '量子密信 3.19.0.0 暂不支持采集，本地库格式可能已变化',
  error: '采集出错，详细信息在本目录的 sync.log 里',
});

const QMX_ROOT = "$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)";

const QMX_REGISTER = `# A stand-in for the collector's register-task.ps1: registers GztQmxArchive and cleans up legacy GztQmxWatchdog.
param([string]$Action = 'status', [string]$PythonW = '', [string]$Node = '', [string]$Root = '', [string]$TaskSuffix = '')
$ErrorActionPreference = 'Stop'
${QMX_ROOT}
$notes = Join-Path $root '.gzt-setup\\stub-notes.jsonl'
$line = @{ script = 'qmx-register-task'; parameters = @{} }
foreach ($key in $PSBoundParameters.Keys) { $line.parameters[$key] = [string]$PSBoundParameters[$key] }
[IO.File]::AppendAllText($notes, ((ConvertTo-Json -InputObject $line -Compress) + [char]10), [Text.Encoding]::ASCII)
if ($env:GZT_STUB_FAIL -eq 'qmx-register-task' -or ($env:GZT_STUB_FAIL -eq 'qmx-register-task-uninstall' -and $Action -eq 'uninstall')) { [Console]::Error.WriteLine('the stand-in of the task script of the chat client was asked to fail'); exit 1 }
$states = Join-Path $root '.gzt-setup\\stub-tasks.json'
$known = @{}
if (Test-Path -LiteralPath $states) { $read = [IO.File]::ReadAllText($states, [Text.Encoding]::UTF8) | ConvertFrom-Json; foreach ($one in $read.PSObject.Properties) { $known[$one.Name] = [string]$one.Value } }
$archive = 'GztQmxArchive' + $TaskSuffix
$watchdog = 'GztQmxWatchdog' + $TaskSuffix
if ($Action -eq 'install') { $known[$archive] = 'Ready'; if ($known.ContainsKey($watchdog)) { $known.Remove($watchdog) } }
if ($Action -eq 'uninstall') { if ($known.ContainsKey($archive)) { $known.Remove($archive) }; if ($known.ContainsKey($watchdog)) { $known.Remove($watchdog) } }
$asJson = @{}
foreach ($name in $known.Keys) { $asJson[$name] = $known[$name] }
[IO.File]::WriteAllText($states, ((ConvertTo-Json -InputObject $asJson) + [char]10), (New-Object Text.UTF8Encoding($false)))
exit 0
`;

// Stand-in for collectors\qmx\archiver\sync.py (loaded via --require before the .py script under the rehearsal Python).
export const QMX_COLLECTOR = `const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { homedir } = require('node:os');
const path = require('node:path');
const script = process.argv[1];
const root = path.resolve(path.dirname(script), '..', '..', '..');
const book = JSON.parse(readFileSync(path.join(root, '.gzt-setup', 'rehearsal.json'), 'utf8'));
const want = book.qmxCollector ?? { state: 'ok' };
appendFileSync(path.join(root, '.gzt-setup', 'stub-notes.jsonl'), JSON.stringify({ script: 'qmx-collector', parameters: { argv: process.argv.slice(1), flags: process.execArgv, cwd: process.cwd(), exe: process.execPath } }) + '\\n');
console.log('{"status":"' + (want.state ?? 'ok') + '","marker":"QMX-LOG-MARKER"}');
console.error('QMX-STDERR-MARKER ' + path.join(homedir(), 'somewhere', 'sync.py'));
if (want.sleep) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, want.sleep);
if (want.state !== 'none') {
  const archive = path.join(root, 'collectors', 'qmx', 'archive');
  mkdirSync(archive, { recursive: true });
  const at = want.stale ? '2020-01-01T00:00:00+08:00' : (want.future ? '2099-01-01T00:00:00+08:00' : new Date().toISOString());
  writeFileSync(path.join(archive, 'collector-status.json'), JSON.stringify({ schema: 1, channel: 'qmx', state: want.state, reason: want.reason ?? '', clientVersion: want.clientVersion ?? '3.18.1.1', at }));
  if (want.state === 'ok') writeFileSync(path.join(archive, 'zdxlz_chat_archive.db'), 'stand-in archive');
}
if (want.exit) process.exitCode = want.exit;
`;

/** The note of the collector as the test wants it read now: written by hand into the folder of the archive. */
export function writeQmxNote(root, state, reason = '', moment = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const offset = -moment.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const absolute = Math.abs(offset);
  const when = `${moment.getFullYear()}-${pad(moment.getMonth() + 1)}-${pad(moment.getDate())}T${pad(moment.getHours())}:${pad(moment.getMinutes())}:${pad(moment.getSeconds())}${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
  put(at(root, 'collectors/qmx/archive/collector-status.json'), `${JSON.stringify({ schema: 1, channel: 'qmx', state, reason, clientVersion: '3.18.1.1', at: when })}\n`);
  return JSON.parse(text(at(root, 'collectors/qmx/archive/collector-status.json')));
}

/** Shortens the sync.py timeout in a fixture copy of lib\qmx.ps1 from 600s to 3s. */
export function shortQmxWait(root) {
  const file = path.join(root, 'installer', 'lib', 'qmx.ps1');
  const line = '$script:qmxRunSeconds = 600';
  const copy = text(file).replaceAll('\r\n', '\n');
  if (copy.split(line).length !== 2) throw new Error('expected the line of the wait once in lib\\qmx.ps1');
  put(file, copy.replace(line, () => '$script:qmxRunSeconds = 3'), { crlf: true });
}

/**
 * A root ready for the local-DB qmx step: stand-ins for sync.py and register-task.ps1, plus runtime Node and Python files.
 */
export function qmxRoot(name, collector = { state: 'ok', reason: '' }) {
  const root = makeRoot(name);
  putNode(root);
  for (const name_ of ['python.exe', 'pythonw.exe']) put(path.join(root, 'runtime', 'python', name_), 'a stand-in, not a program\n');
  put(at(root, 'collectors/qmx/archiver/sync.py'), 'raise SystemExit("stand-in place for qmx sync.py")\n');
  put(at(root, 'collectors/qmx/register-task.ps1'), QMX_REGISTER);
  const standIn = path.join(root, '.gzt-setup', 'qmx-collector-stand-in.cjs');
  put(standIn, QMX_COLLECTOR);
  book(root, { qmxCollector: collector, collectorStub: standIn });
  return root;
}

/**
 * A stand-in for the local-DB QMX collector process running from this root:
 * runtime\python\pythonw.exe (node.exe under that name) running collectors\qmx\archiver\sync.py.
 */
export function qmxCollectorStandIn(root) {
  const exe = path.join(root, 'runtime', 'python', 'pythonw.exe');
  mkdirSync(path.dirname(exe), { recursive: true });
  copyFileSync(sharedNode(), exe);
  const script = at(root, 'collectors/qmx/archiver/sync.py');
  put(script, 'setInterval(() => {}, 1000);\n');
  return spawn(exe, [script], { windowsHide: true, stdio: 'ignore' });
}
/** A stand-in for scripts\\check-native.js. */
export const CHECK_STUB = `import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (existsSync(path.join(root, '.gzt-setup', 'stub-check-native-fail'))) {
  process.stderr.write('in the runtime tree: a-package-made-up\\n');
  process.exitCode = 1;
} else {
  process.stdout.write('all under devDependencies\\n');
}
`;

/**
 * A path under a root, named with forward slashes; a further name is a further level.
 * @param {string} root
 * @param {...string} relative
 */
export const at = (root, ...relative) => path.join(root, ...relative.flatMap((one) => one.split('/')));

/** A root with the Node the tests run on where the installer keeps the one it installs, and the stand-ins of npm and of the check. */
export function withRuntimeNode(name) {
  const root = makeRoot(name);
  putNode(root);
  put(at(root, 'runtime/node/node_modules/npm/bin/npm-cli.js'), NPM_STUB);
  put(at(root, 'scripts/check-native.js'), CHECK_STUB);
  return root;
}

/**
 * Ends the stand-in of the collector that the launcher stand-in started from this root, where it still runs. The number
 * is asked for its command line first, and only a process named with the sidecar.js of a fixture root is ever ended.
 * @param {string} root
 */
export function endQmxCollector(root) {
  const pid = Number((text(at(root, '.gzt-setup', 'qmx-collector-pid.txt')) ?? '').trim());
  if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) return;
  // (The id is a whole number of ours, and is put into the command as a number.)
  const script = [
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue`,
    'if (-not $p) { exit 0 }',
    '$line = [string]$p.CommandLine',
    'if ($line.IndexOf("data\\tmp\\test\\installer", [StringComparison]::OrdinalIgnoreCase) -lt 0 -or $line.IndexOf("collectors\\qmx\\collector\\sidecar.js", [StringComparison]::OrdinalIgnoreCase) -lt 0) { Write-Output ("NOT THIS FIXTURE: " + $line); exit 3 }',
    `Stop-Process -Id ${pid} -Force`,
  ].join('\r\n');
  const asked = powerShell(['-NoProfile', '-Command', script], { timeout: 60000 });
  if (asked.stdout.includes('NOT THIS FIXTURE')) throw new Error(`the stand-in collector ${pid} is not this fixture's; nothing was ended`);
  if (alive(pid)) throw new Error(`the stand-in collector ${pid} could not be ended: ${asked.stderr}`);
}
