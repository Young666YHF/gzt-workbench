// How the tests start the installer and read what it answers. PowerShell is slow to start on a machine that is short of
// memory, so every test that starts it says how long it may take.
//
// A fixture root is the installer as it stands after the bootstrap: installer\ copied as it is, .gzt-setup\RELEASES.md,
// and stand-ins for the workbench's own scripts. What the installer asks of the system - who listens on a port, what
// the tasks are, how much memory is free, which browser opens - is answered from a book, a JSON file named by the
// environment variable GZT_SETUP_SYSTEM: the rehearsal appends its own answers to the copy of lib\common.ps1, and
// nothing of it is in the installer itself. The processes are real: a stand-in workbench is a node.exe whose command
// line names the root's src\boot.js, and the installer finds and ends it as it would the real one.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';
import { linkSync, mkdirSync, copyFileSync, existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture } from '../../test/helpers.js';

export const INSTALLER = fileURLToPath(new URL('../', import.meta.url));
export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const POWERSHELL = 'powershell.exe';
/** The switches the skill's command line carries, before `-File`. */
export const SWITCHES = ['-NoProfile', '-ExecutionPolicy', 'Bypass'];
/** The suffix every test gives, so that no task of a test can be the workbench's own. */
export const SUFFIX = '_installer-test';
/** What the installer asks the system is answered from this file. */
export const SYSTEM_VARIABLE = 'GZT_SETUP_SYSTEM';
/** The four steps of the installer's order, and where each one goes after it is done. */
export const ORDER = [['check', 'runtime'], ['runtime', 'deps'], ['deps', 'build'], ['build', 'acl'], ['acl', 'configure'], ['configure', 'signin'], ['signin', 'start'], ['start', 'mail'], ['mail', 'wecom'], ['wecom', 'autostart'], ['autostart', 'doctor']];
/** What `-Step check` wants to be in the root, outside the installer's own folder. */
export const REQUIRED = [
  'package.json',
  'scripts/build.ps1',
  'scripts/ensure.ps1',
  'scripts/lock-acl.ps1',
  'scripts/register-tasks.ps1',
  'scripts/reset-password.cmd',
  'scripts/set-mail.cmd',
  'config/app.example.json',
  'collectors/wecom/wxwork_archive_sync.py',
  'collectors/wecom/register-task.ps1',
];

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** A fixture directory under data/tmp/test/installer, made when it is not there; nothing is ever removed. */
export function stage(name) {
  const dir = fixture(path.join('installer', name));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Writes a file with the line endings a Windows script is read with.
 * @param {string} file
 * @param {string} text
 * @param {{ crlf?: boolean }} [options]
 */
export function put(file, text, { crlf = false } = {}) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, crlf ? text.replace(/\r?\n/g, '\r\n') : text);
}

/** Reads a file as UTF-8, or undefined where there is none. */
export function text(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** Every file under `dir`, as paths relative to it with forward slashes; nothing where there is no folder. */
export function filesUnder(dir, relative = '') {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    const rel = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesUnder(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

/** The last line of the installer's answer, read as JSON; throws when there is not exactly one such line. */
export function resultOf(stdout) {
  const lines = stdout.split(/\r?\n/u).filter((line) => line.startsWith('gzt-result:'));
  if (lines.length !== 1) throw new Error(`expected exactly one gzt-result line, found ${lines.length} in:\n${stdout}`);
  return JSON.parse(lines[0].slice('gzt-result:'.length).trim());
}

/**
 * Runs one PowerShell script and waits for it. For the installer, use `runSetup`: it starts PowerShell without
 * blocking, so that a server of the test's own can answer while it runs.
 * @param {string[]} args
 * @param {{ timeout?: number, env?: Record<string, string>, cwd?: string }} [options]
 * @returns {{ status: number | null, stdout: string, stderr: string }}
 */
export function powerShell(args, { timeout = 120000, env, cwd } = {}) {
  const run = spawnSync(POWERSHELL, [...SWITCHES, ...args], { timeout, windowsHide: true, encoding: 'utf8', env: env === undefined ? process.env : { ...process.env, ...env }, cwd });
  return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
}

/**
 * Runs `installer\setup.ps1` of a fixture root the way the skill does, from a directory that is not the root, and
 * reads its answer as UTF-8: the installer writes the bytes itself, whatever the console's code page is.
 * @param {string} root
 * @param {string[]} args what follows `-File <root>\installer\setup.ps1`
 * @param {{ env?: Record<string, string>, timeout?: number, tolerant?: boolean }} [options] `tolerant`: the run may
 *   end without a line of answer (a rehearsal ends the installer itself)
 * @returns {Promise<{ status: number | null, stdout: string, stderr: string, result: { step: string, status: string, message: string, next: string } | undefined }>}
 */
export function runSetup(root, args = [], { env, timeout = 120000, tolerant = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(POWERSHELL, [...SWITCHES, '-File', path.join(root, 'installer', 'setup.ps1'), ...args], {
      windowsHide: true,
      cwd: path.dirname(root),
      env: { ...process.env, [SYSTEM_VARIABLE]: bookFile(root), ...(env ?? {}) },
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`setup.ps1 ${args.join(' ')} did not end within ${timeout} ms`));
    }, timeout);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (status) => {
      clearTimeout(timer);
      const decode = (chunks) => new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      let stdout;
      let stderr;
      try {
        stdout = decode(out);
        stderr = decode(err);
      } catch (error) {
        return reject(new Error(`setup.ps1 wrote something that is not UTF-8: ${error.message}`));
      }
      // The output protocol, asked of every run: a line is for the person (it begins with the mark) or for the agent
      // (the one line of answer, and it is the last).
      const stray = stdout.split(/\r?\n/u).filter((line) => line !== '' && !line.startsWith('[gzt] ') && !line.startsWith('gzt-result:'));
      if (stray.length > 0) {
        return reject(new Error(`setup.ps1 ${args.join(' ')} wrote ${stray.length} line(s) for nobody:\n${stray.join('\n')}\n--- all it wrote:\n${stdout}`));
      }
      let result;
      try {
        result = resultOf(stdout);
      } catch (error) {
        // `tolerant` is for the one rehearsal in which the installer is ended before it can answer.
        if (tolerant && !stdout.includes('gzt-result:')) return resolve({ status, stdout, stderr, result: undefined });
        return reject(new Error(`${error.message}\nstderr:\n${stderr}`));
      }
      if (stdout.trimEnd().split(/\r?\n/u).at(-1) !== `gzt-result: ${JSON.stringify(result)}`) {
        return reject(new Error(`setup.ps1 ${args.join(' ')}: the line of answer is not the last line:\n${stdout}`));
      }
      resolve({ status, stdout, stderr, result });
    });
  });
}

// ---------------------------------------------------------------- the fixture root

/** The copy of the installer in a fixture root: setup.ps1 and lib\, as they are in this tree. */
export function copyInstaller(root) {
  const lib = path.join(INSTALLER, 'lib');
  put(path.join(root, 'installer', 'setup.ps1'), readFileSync(path.join(INSTALLER, 'setup.ps1'), 'utf8'), { crlf: true });
  mkdirSync(path.join(root, 'installer', 'lib'), { recursive: true });
  for (const name of readdirSync(lib)) copyFileSync(path.join(lib, name), path.join(root, 'installer', 'lib', name));
}

export const bookFile = (root) => path.join(root, '.gzt-setup', 'rehearsal.json');
export const notesFile = (root) => path.join(root, '.gzt-setup', 'stub-notes.jsonl');
export const tasksFile = (root) => path.join(root, '.gzt-setup', 'stub-tasks.json');
export const browserFile = (root) => path.join(root, '.gzt-setup', 'stub-browser.log');
export const stateFile = (root) => path.join(root, '.gzt-setup', 'state.json');

/**
 * What the system will answer the installer, written to the book. Written afresh each time, so that a test says all it
 * wants to be true and nothing of the test before remains.
 * @param {string} root
 * @param {{ facts?: object, freeMemoryBytes?: number, portOwners?: Record<string, number[]>, processes?: Record<string, { name?: string, commandLine?: string }>, tasks?: Record<string, string>, collector?: object, health?: object }} [answers]
 *   `facts`: any of the machine's own answers (OsMajor, Is64Bit, PowerShellMajor, PowerShellMinor, Interactive, DriveNetwork, DriveFreeBytes)
 *   `freeMemoryBytes`: what is free; `portOwners`: by port, the processes that listen on it; `processes`: what each of
 *   them is; `tasks`: by name, the state of each task; `collector`: what the stand-in of the WeCom collector writes
 */
export function book(root, answers = {}) {
  const { facts, freeMemoryBytes, portOwners, processes, tasks, collector, ...rest } = answers;
  const written = {
    pythonExe: process.execPath,
    ...rest,
    ...(facts === undefined ? {} : { facts }),
    ...(freeMemoryBytes === undefined ? {} : { freeMemoryBytes }),
    ...(portOwners === undefined ? {} : { portOwners }),
    ...(processes === undefined ? {} : { processes }),
    tasksFile: tasksFile(root),
    browserFile: browserFile(root),
    ...(collector === undefined ? {} : { collector }),
  };
  put(bookFile(root), `${JSON.stringify(written, null, 1)}\n`);
  if (tasks !== undefined) put(tasksFile(root), `${JSON.stringify(tasks, null, 1)}\n`);
  return written;
}

/**
 * Appends the rehearsal to the copy of lib\common.ps1 in a fixture root: the questions the installer asks the system
 * are answered from the book from then on. And it takes the window off the desktop (see hideWindows).
 * @param {string} root
 */
export function rehearse(root) {
  const file = path.join(root, 'installer', 'lib', 'common.ps1');
  put(file, `${text(file)}\n${REHEARSAL}`, { crlf: true });
  hideWindows(root);
}

/** The one line of lib\windows.ps1 that opens the window for the person, as it is written in the installer. */
export const WINDOW_LINE = "    $process = Start-Process -FilePath 'cmd.exe' -ArgumentList $command -WorkingDirectory $script:Root -PassThru -ErrorAction Stop";

/**
 * Takes the window off the desktop in the copy of lib\windows.ps1 in a fixture root, the way test\helpers\watchdog.js
 * takes a line out of the watchdog: the line that opens the window, found exactly once, is replaced by the same one
 * with the window hidden. The process is there as before (a cmd.exe with the workbench's command, which a test can
 * ask the system about), but nothing shows on the desktop of the machine the tests run on, and nothing takes the
 * focus. The installer itself always opens the window for the person to see.
 * @param {string} root
 */
export function hideWindows(root) {
  const file = path.join(root, 'installer', 'lib', 'windows.ps1');
  const copy = text(file).replaceAll('\r\n', '\n');
  if (copy.split(WINDOW_LINE).length !== 2) throw new Error('expected the line that opens the window once in lib\\windows.ps1');
  const hidden = "    $process = Start-Process -FilePath 'cmd.exe' -ArgumentList $command -WorkingDirectory $script:Root -WindowStyle Hidden -PassThru -ErrorAction Stop";
  put(file, copy.replace(WINDOW_LINE, () => `    # Rehearsal only: the window is a process with its command line, as before; nothing shows on the desktop.\n${hidden}`), { crlf: true });
}

/**
 * A fixture root: the installer copied in, the list, and the stand-ins of the workbench's scripts. Every call writes
 * all of it afresh over what a run before left, and removes nothing.
 * @param {string} name
 * @param {{ rehearsal?: boolean }} [options]
 * @returns {string} the root
 */
export function makeRoot(name, { rehearsal = true, aside = true } = {}) {
  const root = stage(name);
  // What the run before left in the root is put aside, never removed: a test begins with the root as if new.
  if (aside) putAside(root);
  mkdirSync(path.join(root, '.gzt-setup'), { recursive: true });
  put(notesFile(root), '');
  copyInstaller(root);
  put(path.join(root, '.gzt-setup', 'RELEASES.md'), manifest());
  // The package of the workbench as the public tree has it, as far as the installer and its stand-ins look.
  put(path.join(root, 'package.json'), `${JSON.stringify({ name: 'gzt', version: '0.1.0', private: true, type: 'module', scripts: { 'check:deps': 'node scripts/check-native.js' } }, null, 2)}\n`);
  // Every file the pre-check wants is there: a stand-in where there is one, an empty placeholder where the content
  // does not matter to the installer.
  for (const file of REQUIRED) {
    if (file !== 'package.json') put(path.join(root, file), STUBS[file] ?? '');
  }
  // The installer finds node.exe for its own tools as the workbench's scripts do.
  copyFileSync(path.resolve(INSTALLER, '..', 'scripts', 'node-path.ps1'), path.join(root, 'scripts', 'node-path.ps1'));
  if (rehearsal) {
    rehearse(root);
    book(root, { freeMemoryBytes: 8 * 1024 * 1024 * 1024 });
  }
  return root;
}

/**
 * Moves every entry of a folder into `<folder>-left/<moment>/`: the folder is empty again and nothing is removed.
 * @param {string} dir
 */
export function putAside(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  if (entries.length === 0) return;
  const left = path.join(`${dir}-left`, new Date().toISOString().replace(/[^0-9]/gu, ''));
  mkdirSync(left, { recursive: true });
  for (const entry of entries) renameSync(path.join(dir, entry.name), path.join(left, entry.name));
}

/**
 * Takes the check of what an unzipped part does out of the copy of lib\runtime.ps1 in a fixture root, the way
 * test\helpers\watchdog.js takes a line out of the watchdog: one line, found exactly once, is replaced. The zips a
 * test makes hold stand-ins that are not programs, and whether they are taken for the real ones is the real test's
 * (GZT_INSTALLER_RUNTIME_DIR); what is rehearsed with this is everything around that check.
 * @param {string} root
 */
export function trustBinaries(root) {
  const file = path.join(root, 'installer', 'lib', 'runtime.ps1');
  const line = '        $check = Test-RuntimePart -Part $part -Version $row.Version';
  const copy = text(file).replaceAll('\r\n', '\n');
  if (copy.split(line).length !== 2) throw new Error('expected the line of the check once in lib\\runtime.ps1');
  put(file, copy.replace(line, () => "        $check = @{ Ok = $true; Detail = '' }"), { crlf: true });
}

/**
 * Puts a copy of node.exe, the one that runs the tests, at `<root>\runtime\node\node.exe`: a hard link where the two
 * are on one drive, a copy otherwise. It is where the installer keeps the Node it installs, and so the tests have a
 * real interpreter there without downloading one.
 * @param {string} root
 */
/**
 * One copy of the node.exe the tests run on, under data\tmp\test\installer-executable\node.exe, made the first time
 * it is wanted (about 87 MB, once). The fixtures get hard links of this copy and not of the file the tests were
 * started with: a hard link is the same file (the same bytes and the same permissions), and nothing a test does to
 * what stands in its fixtures is to reach a program of the machine's own.
 * @returns {string} where the copy is
 */
export function sharedNode() {
  const file = path.join('data', 'tmp', 'test', 'installer-executable', 'node.exe');
  const size = statSync(process.execPath).size;
  if (!existsSync(file) || statSync(file).size !== size) {
    mkdirSync(path.dirname(file), { recursive: true });
    copyFileSync(process.execPath, file);
  }
  return file;
}

export function putNode(root) {
  const file = path.join(root, 'runtime', 'node', 'node.exe');
  mkdirSync(path.dirname(file), { recursive: true });
  try {
    linkSync(sharedNode(), file);
  } catch (error) {
    if (error.code !== 'EEXIST') copyFileSync(process.execPath, file);
  }
  return file;
}

/** What the stand-ins wrote down: one JSON per line, in the order they were asked. */
export function notes(root, script) {
  return (text(notesFile(root)) ?? '')
    .split(/\r?\n/u)
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line))
    .filter((note) => script === undefined || note.script === script);
}

/** The states the stand-in tasks are in, by name. */
export const tasksOf = (root) => JSON.parse(text(tasksFile(root)) ?? '{}');

// ---------------------------------------------------------------- the list and the files it names

/**
 * The list as release/tools/release-build.mjs writes it, for files made up here. `base` is where the files are served
 * from (a server of the test's own): every address is under it, except the row of the tree where `repo` is given: that
 * one is the address on GitHub, as the release tool writes it (the rehearsal keeps that address from being asked).
 * @param {{ base?: string, hashes?: Record<string, string>, version?: string, mirrors?: Record<string, string[]>, repo?: string }} [options]
 * @returns {string}
 */
export function manifest({ base = 'http://127.0.0.1:8080', hashes = {}, version = '0.1.0', mirrors = {}, repo } = {}) {
  const of = (name) => hashes[name] ?? sha256(`made up for ${name}`);
  const files = {
    gzt: `gzt-${version}.zip`,
    node: 'node-v22.23.4-win-x64.zip',
    python: 'python-3.12.10-embed-amd64.zip',
    pycryptodome: 'pycryptodome-3.23.0-cp37-abi3-win_amd64.whl',
  };
  const versions = { gzt: version, node: '22.23.4', python: '3.12.10', pycryptodome: '3.23.0' };
  const names = Object.keys(files);
  const rows = [
    '# Releases',
    '',
    '| component | version | url | sha256 |',
    '|---|---|---|---|',
    ...names.map((name) => `| ${name} | ${versions[name]} | ${name === 'gzt' && repo !== undefined ? githubFile(repo, version) : `${base}/${files[name]}`} | ${of(name)} |`),
    '',
    '| for | url |',
    '|---|---|',
    ...names.flatMap((name) => (mirrors[name] ?? []).map((address) => `| ${name} | ${address} |`)),
    '',
  ];
  return rows.join('\n');
}

/** The address of a version's zip on GitHub, as the release tool writes it into the list. */
export const githubFile = (repo, version) => `https://github.com/${repo}/releases/download/v${version}/gzt-${version}.zip`;
/** The first of the two addresses of GitHub the update reads the list from. */
export const githubList = (repo) => `https://raw.githubusercontent.com/${repo}/main/RELEASES.md`;

/**
 * Zips files into one buffer the way release/tools/zip.mjs does: every entry deflated where that makes it smaller,
 * names in UTF-8 with forward slashes, no entries for folders. (That tool is not in the public tree, so the tests
 * carry their own writer of the same shape.)
 * @param {{ name: string, data: Buffer | string }[]} entries
 * @returns {Buffer}
 */
export function zipOf(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  const day = (1 << 9) | (1 << 5) | 1;
  for (const entry of entries) {
    if (entry.name === '' || entry.name.includes('\\') || entry.name.startsWith('/') || entry.name.split('/').includes('..')) throw new Error(`not a name that can go into a zip: ${entry.name}`);
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const packed = deflateRawSync(raw, { level: 9 });
    const method = packed.length < raw.length ? 8 : 0;
    const body = method === 8 ? packed : raw;
    const sum = crc32(raw);
    const name = Buffer.from(entry.name, 'utf8');
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(day, 12);
    header.writeUInt32LE(sum, 14);
    header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, body);
    const index = Buffer.alloc(46);
    index.writeUInt32LE(0x02014b50, 0);
    index.writeUInt16LE(20, 4);
    index.writeUInt16LE(20, 6);
    index.writeUInt16LE(0x0800, 8);
    index.writeUInt16LE(method, 10);
    index.writeUInt16LE(day, 14);
    index.writeUInt32LE(sum, 16);
    index.writeUInt32LE(body.length, 20);
    index.writeUInt32LE(raw.length, 24);
    index.writeUInt16LE(name.length, 28);
    index.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    index.writeUInt32LE(offset, 42);
    central.push(index, name);
    offset += header.length + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

// ---------------------------------------------------------------- the stand-ins of the workbench's scripts

// Each stand-in writes down with what it was asked (one JSON line in .gzt-setup\stub-notes.jsonl), and does what it is
// for as far as the installer can tell: the tasks it registers are kept in .gzt-setup\stub-tasks.json. The environment
// variable GZT_STUB_FAIL names the one that fails.
const NOTED = (script) => `
$notes = Join-Path $root '.gzt-setup\\stub-notes.jsonl'
$line = @{ script = '${script}'; parameters = @{} }
foreach ($key in $PSBoundParameters.Keys) { $line.parameters[$key] = [string]$PSBoundParameters[$key] }
[IO.File]::AppendAllText($notes, ((ConvertTo-Json -InputObject $line -Compress) + [char]10), [Text.Encoding]::ASCII)
if ($env:GZT_STUB_FAIL -eq '${script}') { [Console]::Error.WriteLine('the stand-in of ${script} was asked to fail'); exit 1 }
`;
const TASKS = `
$states = Join-Path $root '.gzt-setup\\stub-tasks.json'
$known = @{}
if (Test-Path -LiteralPath $states) { $read = [IO.File]::ReadAllText($states, [Text.Encoding]::UTF8) | ConvertFrom-Json; foreach ($one in $read.PSObject.Properties) { $known[$one.Name] = [string]$one.Value } }
if ($Action -eq 'install') { $known[$TaskName] = 'Ready' }
if ($Action -eq 'uninstall') { if ($known.ContainsKey($TaskName)) { $known.Remove($TaskName) } }
$asJson = @{}
foreach ($name in $known.Keys) { $asJson[$name] = $known[$name] }
[IO.File]::WriteAllText($states, ((ConvertTo-Json -InputObject $asJson) + [char]10), (New-Object Text.UTF8Encoding($false)))
exit 0
`;
const NOTE = (script, then) => `
$notes = Join-Path $root '.gzt-setup\\stub-notes.jsonl'
[IO.File]::AppendAllText($notes, ((ConvertTo-Json -InputObject @{ script = '${script}'; parameters = @{} } -Compress) + [char]10), [Text.Encoding]::ASCII)
${then}
`;
const CR = String.fromCharCode(13, 10);

export const STUBS = {
  'config/app.example.json': readFileSync(new URL('../../config/app.example.json', import.meta.url), 'utf8'),
  'scripts/register-tasks.ps1': `# A stand-in for the workbench's register-tasks.ps1: it notes what it was asked and keeps the task in a file.\nparam([string]$Action = 'status', [string]$TaskName = 'GztWorkbench')\n$ErrorActionPreference = 'Stop'\n$root = Split-Path -Parent $PSScriptRoot\n${NOTED('register-tasks')}${TASKS}`,
  'collectors/wecom/register-task.ps1': `# A stand-in for the collector's register-task.ps1: it notes what it was asked and keeps the task in a file.\nparam([string]$Action = 'status', [string]$TaskName = 'GztWecomArchive', [int]$IntervalMinutes = 15, [string]$PythonW = '')\n$ErrorActionPreference = 'Stop'\n$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)\n${NOTED('wecom-register-task')}${TASKS}`,
  'scripts/ensure.ps1': `# A stand-in for the watchdog: it notes that it ran, and fails when it is asked to.\n$ErrorActionPreference = 'Stop'\n$root = Split-Path -Parent $PSScriptRoot\n${NOTE(
    'ensure',
    `$log = Join-Path $root 'logs\\watchdog.log'\nNew-Item -ItemType Directory -Force (Split-Path -Parent $log) | Out-Null\nif ($env:GZT_STUB_FAIL -eq 'ensure') {\n    Add-Content -LiteralPath $log -Value ((Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK') + " port 17800 is owned by 'stand-in.exe' (pid 4242), not by gzt: leaving it alone")\n    exit 1\n}\nexit 0`,
  )}`,
  'scripts/build.ps1': ['# A stand-in for the build: it answers with the code a file names, the error log when it fails, and the built page when it does not.', "$ErrorActionPreference = 'Stop'", '$root = Split-Path -Parent $PSScriptRoot', '$code = 0', "$wanted = Join-Path $root '.gzt-setup\\stub-build-exit.txt'", 'if (Test-Path -LiteralPath $wanted) { $code = [int]([IO.File]::ReadAllText($wanted).Trim()) }', "if ($code -eq 2) { Write-Output 'free memory is 600 MB, below the 1024 MB the build needs: build skipped'; exit 2 }", 'if ($code -ne 0) {', "    New-Item -ItemType Directory -Force (Join-Path $root 'logs') | Out-Null", '    [IO.File]::WriteAllText((Join-Path $root \'logs\\build.err.log\'), "error TS2322: Type \'string\' is not assignable to type \'number\'." + [char]13 + [char]10, (New-Object Text.UTF8Encoding($false)))', "    Write-Output 'build FAILED: tsc exited with code 2'", '    exit $code', '}', "New-Item -ItemType Directory -Force (Join-Path $root 'web\\dist') | Out-Null", "[IO.File]::WriteAllText((Join-Path $root 'web\\dist\\index.html'), '<!doctype html>', (New-Object Text.UTF8Encoding($false)))", "Write-Output 'build ok; peak working set of a build step: 1 MB (vite)'", 'exit 0', ''].join('\n'),
  'scripts/lock-acl.ps1': `# A stand-in for locking the tree: it says what it was asked, and fails when it is asked to.\n$ErrorActionPreference = 'Stop'\n$root = Split-Path -Parent $PSScriptRoot\n${NOTE('lock-acl', `Write-Output "root: $root"\nif ($env:GZT_STUB_FAIL -eq 'lock-acl') { [Console]::Error.WriteLine('icacls grant on the root failed with exit code 5'); exit 1 }\nexit 0`)}`,
  'scripts/reset-password.cmd': `@echo off${CR}rem A stand-in for the window that asks for the passphrase: it stays open, as the real one does until a key is pressed.${CR}echo The passphrase is asked here in the real window.${CR}ping -n 600 127.0.0.1 >nul${CR}`,
  'scripts/set-mail.cmd': `@echo off${CR}rem A stand-in for the window that asks for the mailbox: it stays open, as the real one does until a key is pressed.${CR}echo The mailbox is asked here in the real window.${CR}ping -n 600 127.0.0.1 >nul${CR}`,
};

// What the rehearsal adds to the copy of lib\common.ps1. It keeps the real answers and lays the book's over them.
// (@@{ stands for a dollar sign and a brace, which a template literal of its own would read otherwise.)
const REHEARSAL = String.raw`
# ---------------------------------------------------------------- rehearsal only
# What the installer asks the system is answered from a book: a JSON file named by GZT_SETUP_SYSTEM. The real answers
# are taken first and the book's are laid over them, so that a test says only what it wants to be otherwise.
$script:rehearsalReal = @{
    GetMachineFacts = @@{function:Get-MachineFacts}
    FreeMemory = @@{function:Get-FreeMemoryBytes}
    PortOwner = @@{function:Get-PortOwner}
    SaveWebFile = @@{function:Save-WebFile}
    HealthAnswer = @@{function:Get-HealthAnswer}
    Processes = @@{function:Get-ProcessesNamed}
    EndProcess = @@{function:End-Process}
}
function Get-RehearsalBook {
    if (-not $env:GZT_SETUP_SYSTEM) { throw 'the rehearsal has no book' }
    return ([IO.File]::ReadAllText($env:GZT_SETUP_SYSTEM, [Text.Encoding]::UTF8) | ConvertFrom-Json)
}
function Get-MachineFacts {
    param([string]$Root)
    $facts = & $script:rehearsalReal.GetMachineFacts $Root
    $book = Get-RehearsalBook
    $wanted = Get-Field $book 'facts'
    if ($null -ne $wanted) {
        foreach ($one in $wanted.PSObject.Properties) { $facts[$one.Name] = $one.Value }
    }
    return $facts
}
function Get-FreeMemoryBytes {
    $book = Get-RehearsalBook
    $wanted = Get-Field $book 'freeMemoryBytes'
    if ($null -eq $wanted) { return (& $script:rehearsalReal.FreeMemory) }
    return [int64]$wanted
}
function Get-PortOwner {
    param([int]$Port)
    $book = Get-RehearsalBook
    $owners = @()
    $byPort = Get-Field $book 'portOwners'
    $what = Get-Field $book 'processes'
    if ($null -ne $byPort) {
        $listed = Get-Field $byPort ([string]$Port)
        if ($null -ne $listed) {
            foreach ($processId in @($listed)) {
                $known = Get-Field $what ([string]$processId)
                $owners += [pscustomobject]@{ Id = [int]$processId; Name = [string](Get-Field $known 'name'); CommandLine = [string](Get-Field $known 'commandLine') }
            }
        }
    }
    return $owners
}
function Get-RehearsalTasks {
    $book = Get-RehearsalBook
    $file = [string](Get-Field $book 'tasksFile')
    $states = @{}
    if ($file -and (Test-Path -LiteralPath $file -PathType Leaf)) {
        $read = [IO.File]::ReadAllText($file, [Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($null -ne $read) { foreach ($one in $read.PSObject.Properties) { $states[$one.Name] = [string]$one.Value } }
    }
    return @{ File = $file; States = $states }
}
function Set-RehearsalTask {
    param([string]$Name, [string]$State)
    $tasks = Get-RehearsalTasks
    $tasks.States[$Name] = $State
    $asJson = @{}
    foreach ($one in $tasks.States.Keys) { $asJson[$one] = $tasks.States[$one] }
    [IO.File]::WriteAllText($tasks.File, ((ConvertTo-Json -InputObject $asJson) + [char]10), (New-Object Text.UTF8Encoding($false)))
}
function Get-TaskState {
    param([string]$Name)
    $tasks = Get-RehearsalTasks
    if ($tasks.States.ContainsKey($Name)) { return $tasks.States[$Name] }
    return 'absent'
}
function Enable-Task { param([string]$Name) Set-RehearsalTask $Name 'Ready' }
function Disable-Task { param([string]$Name) Set-RehearsalTask $Name 'Disabled' }
function Open-WorkbenchPage {
    param([string]$Address)
    $book = Get-RehearsalBook
    $file = [string](Get-Field $book 'browserFile')
    $folder = Split-Path -Parent $file
    if (-not (Test-Path -LiteralPath $folder)) { New-Item -ItemType Directory -Force $folder | Out-Null }
    [IO.File]::AppendAllText($file, ($Address + [char]10), [Text.Encoding]::ASCII)
}
# The interpreter of the collectors is the Node of the tests. It is given the collector's script as its main file, which
# it cannot run (a .py file in a package of modules), so the stand-in is loaded before that, does the collector's work
# and ends the process: the step starts the collector exactly as it starts the real one, with the same file names.
# An address the book names (web: { address: file }) is answered with that file, or not at all (unreachable); every
# other address is really asked.
function Save-WebFile {
    param([string]$Address, [string]$OutFile, [int]$TimeoutSeconds = 600)
    $book = Get-RehearsalBook
    $pages = Get-Field $book 'web'
    $from = [string](Get-Field $pages $Address)
    if ($from -ne '') {
        if ($from -eq 'unreachable') { throw ('the address could not be reached: ' + $Address) }
        Make-Folder (Split-Path -Parent $OutFile)
        [IO.File]::Copy($from, $OutFile, $true)
        return
    }
    & $script:rehearsalReal.SaveWebFile $Address $OutFile $TimeoutSeconds
}
# The health answer is really asked, on any port but one: the workbench that runs on 17800 of the machine the tests run
# on is nobody's stand-in, and the rehearsal never asks it anything.
function Get-HealthAnswer {
    param([int]$Port)
    if ($Port -eq 17800) { return $null }
    return (& $script:rehearsalReal.HealthAnswer $Port)
}
function Get-PythonCommand {
    param([string]$Root)
    $book = Get-RehearsalBook
    $flags = @()
    $standIn = [string](Get-Field $book 'collectorStub')
    if ($standIn -ne '') { $flags = @('--require', $standIn) }
    return @{ Exe = [string](Get-Field $book 'pythonExe'); Flags = $flags }
}
# Where the client of a channel is: answered from the book (clients: { <channel>: <path> }), so that no test looks for a
# program of the machine it runs on. An empty answer is a client that cannot be found.
function Find-ChannelClient {
    param([string]$Channel)
    $book = Get-RehearsalBook
    return [string](Get-Field (Get-Field $book 'clients') $Channel)
}
# Nothing outside this fixture root is seen, and nothing outside it is ended: not by a test, and not by an installer
# whose lookup is broken. The real table is asked once and filtered to what belongs to the fixture, and a process is
# ended only after being found there again, by id and by its own command line. This is a second gate, on purpose not
# the same one the installer uses: a broken lookup cannot make the two agree.
function Get-ProcessesNamed {
    param([string[]]$Names)
    $all = @(& $script:rehearsalReal.Processes $Names)
    return @($all | Where-Object {
        $line = [string]$_.CommandLine
        $exe = [string]$_.ExecutablePath
        ($line.IndexOf($script:Root, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or ($exe.IndexOf($script:Root, [StringComparison]::OrdinalIgnoreCase) -ge 0)
    })
}
function End-Process {
    param([int]$ProcessId, [string]$Name)
    $mine = @(Get-ProcessById -Id $ProcessId -Names @($Name))
    $notes = Join-Path $script:Root '.gzt-setup\stub-notes.jsonl'
    [IO.File]::AppendAllText($notes, ((ConvertTo-Json -InputObject ([ordered]@{ kind = 'end'; script = 'process'; pid = $ProcessId; name = $Name; mine = ($mine.Count -gt 0) }) -Compress) + [char]10), (New-Object Text.UTF8Encoding($false)))
    if ($mine.Count -gt 0) { & $script:rehearsalReal.EndProcess $ProcessId $Name }
}
`.replaceAll('@@{', '${');

/** Whether a process still runs. */
export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Ends the processes a test started, and waits until each is gone. A process that ended already is left alone. */
export async function end(...children) {
  await Promise.all(
    children.filter((child) => child !== undefined && child !== null).map(
      (child) =>
        new Promise((resolve) => {
          if (typeof child === 'number') {
            try {
              process.kill(child);
            } catch {
              // it is gone already
            }
            return resolve();
          }
          // Ended already, by a code or by a signal: a process that end() itself killed has no code and is named by its
          // signal, and to ask for its end a second time is to wait for an exit that came already.
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          child.once('exit', resolve);
          child.kill();
        }),
    ),
  );
}

/** Waits for a process that has only just started to be known to the system as what it is. */
export const settled = () => new Promise((resolve) => setTimeout(resolve, 700));

/**
 * A stand-in for the workbench: node.exe named with this root's src\boot.js, which is how the watchdog names the real
 * one, doing nothing until the test ends it.
 * @param {string} root
 * @returns {import('node:child_process').ChildProcess}
 */
export function workbenchStandIn(root) {
  put(path.join(root, 'src', 'boot.js'), 'setInterval(() => {}, 1000);\n');
  return spawn(process.execPath, [path.join(root, 'src', 'boot.js')], { windowsHide: true, stdio: 'ignore' });
}

/**
 * A stand-in for the collector's process: the root's runtime\python\pythonw.exe (node.exe under that name) running the
 * root's collector script, as the task of the collector runs the real one.
 * @param {string} root
 * @returns {import('node:child_process').ChildProcess}
 */
export function collectorStandIn(root) {
  const exe = path.join(root, 'runtime', 'python', 'pythonw.exe');
  mkdirSync(path.dirname(exe), { recursive: true });
  try {
    linkSync(sharedNode(), exe);
  } catch (error) {
    if (error.code !== 'EEXIST') copyFileSync(process.execPath, exe);
  }
  const script = path.join(root, 'collectors', 'wecom', 'wxwork_archive_sync.py');
  put(script, 'setInterval(() => {}, 1000);\n');
  return spawn(exe, ['-X', 'utf8', script], { windowsHide: true, stdio: 'ignore' });
}
