// More of what a fixture needs for the steps in which a person types, the workbench runs, or the collector is run:
// the fact of the passphrase in a database of the root's own, a health answer on a port, the window a step opened, and
// the stand-in of the collector of WeCom.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../../src/db/index.js';
import { SUFFIX, alive, book, makeRoot, notes, put, powerShell, putNode, text } from './helpers.js';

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

/** The two tasks of the collector of the chat client, with the suffix every test gives. */
export const QMX_TASKS = Object.freeze([`GztQmxArchive${SUFFIX}`, `GztQmxWatchdog${SUFFIX}`]);
/** What the collector of the chat client writes in its note, as its own status-reasons.json words it. */
export const QMX_REASONS = Object.freeze({
  waiting_login: '还没认出你是谁，登录后开始采集',
  not_managed: '量子密信现在不是经采集器启动的，退出它以后几分钟内恢复采集',
  unsupported: '量子密信 3.18.0.0 暂不支持采集，已照常启动',
  degraded: '部分会话收不到正文',
  error: '采集器连不上量子密信，退出量子密信再重新打开',
  paused: '已暂停采集，恢复之前不再记录',
});

const QMX_ROOT = "$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)";

// The stand-ins of the collector of the chat client. Each notes what it was asked (one JSON line in .gzt-setup\stub-notes.jsonl).
// The task script keeps its two tasks in the file where the rehearsal reads the tasks from. The launcher does what the real
// one does, with stand-ins: where the book asks (qmx: { launcher: { start: true } }) it starts a stand-in for the collector
// (a node.exe named with this root's sidecar.js, as the real launcher names the real one); it writes the note the book asks
// for (qmx: { launcher: { note: { state, reason } | 'none', fail } }); with -Pause it ends the stand-in it started, after
// asking of the table that the process of that number is still named with this root's sidecar.js, and writes that capture
// is paused. The provision script writes the collector's config as the real one would, with a made-up credential, and
// fails when the book asks (qmx: { provision: { fail } }). No client is ever started, and no program of the collector's.
const QMX_REGISTER = `# A stand-in for the collector's register-task.ps1: it notes what it was asked and keeps its two tasks in a file.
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
if ($Action -eq 'install') { $known[$archive] = 'Ready'; $known[$watchdog] = 'Ready' }
if ($Action -eq 'uninstall') { if ($known.ContainsKey($archive)) { $known.Remove($archive) }; if ($known.ContainsKey($watchdog)) { $known.Remove($watchdog) } }
$asJson = @{}
foreach ($name in $known.Keys) { $asJson[$name] = $known[$name] }
[IO.File]::WriteAllText($states, ((ConvertTo-Json -InputObject $asJson) + [char]10), (New-Object Text.UTF8Encoding($false)))
exit 0
`;
export const QMX_LAUNCHER = `# A stand-in for the collector's launcher.ps1: it notes the switches it was given, starts a stand-in for the collector
# where the book asks for it (qmx: { launcher: { start: true } }), ends that one with -Pause, and writes the note the book asks for.
# As the real launcher does, -Pause leaves the pause marker first and then the note that says "paused", and -Resume turns
# the marker into the resumed one. qmx.launcher.pauseExit makes -Pause end with that code (2: the collector could not be
# stopped; 3: paused, but the client window is still open); qmx.launcher.noteAfter leaves the note to the stand-in of the
# collector, which writes it that many milliseconds after it was started.
param([string]$Config = '', [switch]$Status, [switch]$Pause, [switch]$Resume, [switch]$Watchdog)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$notes = Join-Path $root '.gzt-setup\\stub-notes.jsonl'
$line = @{ script = 'qmx-launcher'; parameters = @{ pause = [bool]$Pause; resume = [bool]$Resume; watchdog = [bool]$Watchdog; status = [bool]$Status } }
[IO.File]::AppendAllText($notes, ((ConvertTo-Json -InputObject $line -Compress) + [char]10), [Text.Encoding]::ASCII)
$book = [IO.File]::ReadAllText((Join-Path $root '.gzt-setup\\rehearsal.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
$want = $book.qmx.launcher
if ($want.fail) { [Console]::Error.WriteLine('the stand-in of the launcher of the chat client was asked to fail'); exit 1 }
$sidecar = Join-Path $PSScriptRoot 'collector\\sidecar.js'
$started = Join-Path $root '.gzt-setup\\qmx-collector-pid.txt'
$archive = Join-Path $PSScriptRoot 'archive'
New-Item -ItemType Directory -Force $archive | Out-Null
$pausedFile = Join-Path $archive 'collector-state.paused'
$resumedFile = Join-Path $archive 'collector-state.resumed'
$utf8 = New-Object Text.UTF8Encoding($false)
# The stand-in of the collector of this root, where it runs: the process of that number must be named with this root's sidecar.js.
$running = $false
$id = 0
if (Test-Path -LiteralPath $started) {
    $id = [int]([IO.File]::ReadAllText($started).Trim())
    $mine = Get-CimInstance Win32_Process -Filter ("ProcessId = " + $id) -ErrorAction SilentlyContinue
    $running = ($null -ne $mine -and ([string]$mine.CommandLine).IndexOf($sidecar, [StringComparison]::OrdinalIgnoreCase) -ge 0)
}
$pauseExit = 0
if ($want.pauseExit) { $pauseExit = [int]$want.pauseExit }
if ($Pause) {
    # The marker comes first, as with the real launcher: from this moment the watchdog leaves everything as it is.
    [IO.File]::WriteAllText($pausedFile, ((Get-Date).ToString('o') + [char]10), $utf8)
    if ($pauseExit -eq 2) {
        [Console]::Out.WriteLine('[qmx] the collector is still running: the capture is not paused.')
        exit 2
    }
    if ($running) {
        Stop-Process -Id $id -Force
        $deadline = (Get-Date).AddSeconds(10)
        while ((Get-Process -Id $id -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
    }
    $record = [ordered]@{ schema = 1; channel = 'qmx'; state = 'paused'; reason = ''; clientVersion = '3.17.2.1'; at = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz') }
    [IO.File]::WriteAllText((Join-Path $archive 'collector-status.json'), ((ConvertTo-Json -InputObject $record -Compress) + [char]10), $utf8)
    if ($pauseExit -eq 3) {
        [Console]::Out.WriteLine('[qmx] capture is paused, but the client window is still open: it did not close by itself.')
        exit 3
    }
    exit 0
}
if (Test-Path -LiteralPath $pausedFile -PathType Leaf) {
    if ([IO.File]::Exists($resumedFile)) { [IO.File]::Replace($pausedFile, $resumedFile, [NullString]::Value) } else { [IO.File]::Move($pausedFile, $resumedFile) }
}
if ($want.start -and -not $running) {
    # What the real launcher does: it starts the collector, hidden, named with this root's sidecar.js and config.
    $process = Start-Process -FilePath ([string]$book.pythonExe) -ArgumentList @(('"' + $sidecar + '"'), '--config', ('"' + (Join-Path $PSScriptRoot 'config.json') + '"')) -WindowStyle Hidden -PassThru
    [IO.File]::WriteAllText($started, [string]$process.Id, $utf8)
}
if ($want.noteAfter) { exit 0 }
$state = [string]$want.note.state
$reason = [string]$want.note.reason
if ($state -eq '') { exit 0 }
$record = [ordered]@{ schema = 1; channel = 'qmx'; state = $state; reason = $reason; clientVersion = '3.17.2.1'; at = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz') }
[IO.File]::WriteAllText((Join-Path $archive 'collector-status.json'), ((ConvertTo-Json -InputObject $record -Compress) + [char]10), $utf8)
exit 0
`;

/** A stand-in for the collector of the chat client. Where the book says so (qmx.launcher.noteAfter), it writes the note the
 * book asks for that many milliseconds after it was started, as the real one writes its first note a moment after the
 * launcher has returned; then it keeps running, as the real one does. */
export const QMX_SIDECAR = `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..', '..');
const book = JSON.parse(readFileSync(path.join(root, '.gzt-setup', 'rehearsal.json'), 'utf8'));
const want = (book.qmx && book.qmx.launcher) || {};
const after = Number(want.noteAfter || 0);
const state = String((want.note && want.note.state) || '');
if (after > 0 && state !== '') {
  setTimeout(() => {
    const archive = path.join(here, '..', 'archive');
    mkdirSync(archive, { recursive: true });
    const pad = (n) => String(n).padStart(2, '0');
    const now = new Date();
    const offset = -now.getTimezoneOffset();
    const sign = offset >= 0 ? '+' : '-';
    const absolute = Math.abs(offset);
    const at = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + 'T' + pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds()) + sign + pad(Math.floor(absolute / 60)) + ':' + pad(absolute % 60);
    const note = { schema: 1, channel: 'qmx', state, reason: String(want.note.reason || ''), clientVersion: '3.17.2.1', at };
    writeFileSync(path.join(archive, 'collector-status.json'), JSON.stringify(note) + '\\n');
  }, after);
}
setInterval(() => {}, 1000);
`;
const QMX_PROVISION = `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// A stand-in for the collector's provision.js: the same command line, the same config written, the same one word printed.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..', '..');
const argv = process.argv.slice(2);
const book = JSON.parse(readFileSync(path.join(root, '.gzt-setup', 'rehearsal.json'), 'utf8'));
const want = (book.qmx && book.qmx.provision) || {};
appendFileSync(path.join(root, '.gzt-setup', 'stub-notes.jsonl'), JSON.stringify({ script: 'qmx-provision', parameters: { argv } }) + '\\n');
if (want.fail) { process.stderr.write('provision failed: fixture failure\\n'); process.exitCode = 1; } else {
  const file = argv[argv.indexOf('--config') + 1];
  let current = {};
  const existed = existsSync(file);
  if (existed) current = JSON.parse(readFileSync(file, 'utf8'));
  const at = argv.indexOf('--port');
  const next = {
    clientExe: path.resolve(argv[argv.indexOf('--client-exe') + 1]),
    port: at > 0 ? Number(argv[at + 1]) : (current.port ?? 17931),
    tapDir: 'tap', archiveDir: 'archive', token: current.token ?? 'K'.repeat(43), backfill: { enabled: false },
  };
  const changed = !existed || JSON.stringify(next) !== JSON.stringify(current);
  if (changed) { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(next, null, 2) + '\\n'); }
  process.stdout.write((changed ? 'provisioned' : 'kept') + '\\n');
}
`;

/** The note of the collector as the test wants it read now: written by hand into the folder of the archive. */
export function writeQmxNote(root, state, reason = '', moment = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const offset = -moment.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const absolute = Math.abs(offset);
  const when = `${moment.getFullYear()}-${pad(moment.getMonth() + 1)}-${pad(moment.getDate())}T${pad(moment.getHours())}:${pad(moment.getMinutes())}:${pad(moment.getSeconds())}${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
  put(at(root, 'collectors/qmx/archive/collector-status.json'), `${JSON.stringify({ schema: 1, channel: 'qmx', state, reason, clientVersion: '3.17.2.1', at: when })}\n`);
  return JSON.parse(text(at(root, 'collectors/qmx/archive/collector-status.json')));
}

/**
 * Takes the long wait out of the copy of lib\qmx.ps1 in a fixture root: the collector is given three seconds to say of
 * itself whether it captures instead of two minutes.
 * @param {string} root
 */
export function shortQmxWait(root) {
  const file = path.join(root, 'installer', 'lib', 'qmx.ps1');
  const line = '$script:qmxWaitSeconds = 120';
  const copy = text(file).replaceAll('\r\n', '\n');
  if (copy.split(line).length !== 2) throw new Error('expected the line of the wait once in lib\\qmx.ps1');
  put(file, copy.replace(line, () => '$script:qmxWaitSeconds = 3'), { crlf: true });
}

/**
 * A root ready for the step of the chat client's channel: the stand-ins of its collector in place, the Node and the two
 * files of the Python beside the workbench, and what the launcher will write in its note.
 * @param {string} name
 * @param {{ note?: { state?: string, reason?: string } | 'none', fail?: boolean, start?: boolean, settings?: object }} [collector]
 *   `note`: what the launcher writes ('none': nothing); `fail`: the launcher ends with an error; `start`: the launcher
 *   starts a stand-in for the collector, which -Pause ends (see endQmxCollector); `noteAfter`: the stand-in of the
 *   collector writes the note that many milliseconds after it was started, and the launcher none; `pauseExit`: the code
 *   -Pause ends with (2 or 3, as the real launcher's)
 * @returns {string} the root
 */
export function qmxRoot(name, { note = { state: 'ok', reason: '' }, fail = false, start = false, noteAfter = 0, pauseExit = 0, settings } = {}) {
  const root = makeRoot(name);
  putNode(root);
  for (const name_ of ['python.exe', 'pythonw.exe']) put(path.join(root, 'runtime', 'python', name_), 'a stand-in, not a program\n');
  put(at(root, 'collectors/qmx/collector/provision.js'), QMX_PROVISION);
  // The place of the entry of the collector: a stand-in process is named with it, as the launcher names the real one.
  put(at(root, 'collectors/qmx/collector/sidecar.js'), QMX_SIDECAR);
  for (const file of ['archiver/sync.py', 'leftovers.ps1', 'start-hidden.vbs']) put(at(root, 'collectors/qmx', file), 'a stand-in, not a program\n');
  put(at(root, 'collectors/qmx/register-task.ps1'), QMX_REGISTER);
  put(at(root, 'collectors/qmx/launcher.ps1'), QMX_LAUNCHER);
  if (settings !== undefined) put(at(root, 'config/app.json'), `${JSON.stringify({ port: 17800, ...settings }, null, 1)}\n`);
  book(root, { qmx: { launcher: { note: note === 'none' ? {} : note, fail, start, noteAfter, pauseExit } } });
  return root;
}

/** What the launcher stand-in was asked, in order: one object of switches for each run. */
export const launcherAsked = (root) => notes(root, 'qmx-launcher').map((one) => one.parameters);

/**
 * A stand-in for the collector of the chat client running from this root: node.exe named with this root's
 * collectors\qmx\collector\sidecar.js and its config, as the launcher names the real one.
 * @param {string} root
 * @returns {import('node:child_process').ChildProcess}
 */
export function qmxCollectorStandIn(root) {
  return spawn(process.execPath, [at(root, 'collectors/qmx/collector/sidecar.js'), '--config', at(root, 'collectors/qmx/config.json')], { windowsHide: true, stdio: 'ignore' });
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
