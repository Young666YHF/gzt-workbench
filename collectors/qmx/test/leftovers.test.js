// leftovers.ps1, run through powershell.exe on the real file, against a table of processes the test makes up.
// Nothing is asked of the machine's own process table and nothing is ended: what the script wanted to read
// and to end is recorded by the stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from './helpers.js';

const QMX = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(QMX, 'leftovers.ps1');
const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const POWERSHELL = path.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const ABSOLUTE_PATH = /(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/]/;

// The stand-ins for everything the script does to the system live in their own file.
import HARNESS from './leftovers-harness.js';

const MAIN = 4200;
const OTHER_MAIN = 9000;

let harnessFile = null;
function harnessPath() {
  if (!harnessFile) {   // one copy for the whole run, written over on the next run
    harnessFile = path.join(tmpDir('leftovers-harness'), 'harness.ps1');
    fs.writeFileSync(harnessFile, HARNESS, 'ascii');
  }
  return harnessFile;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function powershell(file, args, env = {}) {
  const result = spawnSync(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 90000, env: { ...process.env, ...env },
  });
  assert.equal(result.error, undefined, 'PowerShell did not run');
  return result;
}

/** A client program file in a temporary folder, with the rows of a process table made for it. */
function scene(exe = path.join(tmpDir('leftovers'), 'client with spaces', 'client.exe')) {
  if (!fs.existsSync(exe)) { fs.mkdirSync(path.dirname(exe), { recursive: true }); fs.writeFileSync(exe, 'fixture', 'utf8'); }
  const name = path.basename(exe);
  const quoted = '"' + exe + '"';
  // Each row carries "helper": true or false. The script never looks at it; the stand-in of the wait does.
  const row = (ProcessId, ParentProcessId, CommandLine, ExecutablePath = exe) => ({ ProcessId, ParentProcessId, Name: name, ExecutablePath, CommandLine, helper: false });
  const stays = (entry) => ({ ...entry, helper: true });
  return {
    exe,
    main: (pid = MAIN, parent = 4100) => row(pid, parent, quoted + ' --remote-debugging-pipe'),
    // What the client starts again below the old number when it relaunches itself: a main process (with a switch or with nothing after
    // the program file), and its own helpers.
    relaunched: { main: row(4300, MAIN, quoted), hidden: row(4305, MAIN, quoted + ' --hidden'), renderer: row(4301, 4300, quoted + ' --type=renderer') },
    // Found on a real machine: these were the ones that stayed for days.
    renderer: (pid, parent = MAIN) => stays(row(pid, parent, quoted + ' --type=renderer --remote-debugging-pipe --no-sandbox --lang=zh-CN')),
    crashHandler: (pid, parent = MAIN) => stays(row(pid, parent, quoted + ' --type=crashpad-handler --database=a-folder')),
    gpu: (pid, parent = MAIN) => stays(row(pid, parent, quoted + ' --type=gpu-process --gpu-preferences=WAAAA')),
    // A helper of a helper.
    belowHelper: (pid, parent) => stays(row(pid, parent, quoted + ' --type=utility --service-sandbox-type=none')),
    // The client runs parts of itself as plain workers: its own program file, and the script it runs. The folder holds spaces, so the
    // script is told in both ways a program may write it: in quotation marks, and bare.
    worker: (pid, parent = MAIN) => stays(row(pid, parent, quoted + ' ' + path.join(path.dirname(exe), 'resources', 'app.asar', 'node_modules', 'a-package', 'dist', 'worker', 'sign.js') + ' ' + path.join(path.dirname(exe), 'resources', 'extraResources'))),
    workerQuoted: (pid, parent = MAIN) => stays(row(pid, parent, quoted + ' "' + path.join(path.dirname(exe), 'resources', 'app.asar', 'dist', 'worker', 'network.js') + '"')),
    // A program of another name that happens to be called the same: another program file.
    otherImage: (pid, parent = MAIN) => row(pid, parent, quoted + ' --type=renderer', path.join(path.dirname(path.dirname(exe)), 'elsewhere', name)),
    unreadable: (pid, parent = MAIN) => row(pid, parent, null),
  };
}

/** Runs the real script through the harness with the table and the behaviour the stand-ins are given. */
function clean(s, procs, { main = MAIN, wait = 0, goneAfter = 0, dropOnRead = '', mainBackAfter = 0 } = {}) {
  const dir = tmpDir('leftovers-run');
  const out = path.join(dir, 'out.json');
  const calls = path.join(dir, 'calls.txt');
  fs.writeFileSync(calls, '', 'utf8');
  const result = powershell(harnessPath(), ['-Mode', 'run'], {
    QMX_TEST_SCRIPT: SCRIPT, QMX_TEST_OUT: out, QMX_TEST_CALLS: calls, QMX_TEST_MAIN: String(main), QMX_TEST_EXE: s.exe, QMX_TEST_WAIT: String(wait),
    QMX_TEST_PROCS: JSON.stringify(procs), QMX_TEST_GONE_AFTER: String(goneAfter), QMX_TEST_DROP_ON_READ: dropOnRead, QMX_TEST_MAIN_BACK_AFTER: String(mainBackAfter),
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const recorded = fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { ...readJson(out), endedIds: recorded.filter((c) => c.kind === 'end').map((c) => c.id), waited: recorded.filter((c) => c.kind === 'wait').map((c) => c.ms), output: result.stdout + result.stderr };
}

test('the script is ASCII, CRLF, parses without errors, and reaches the system only through its own table', () => {
  const bytes = fs.readFileSync(SCRIPT);
  assert.equal([...bytes].every((b) => b < 128), true, 'a non-ASCII byte');
  const text = bytes.toString('ascii');
  assert.equal(/(?<!\r)\n/.test(text), false, 'a bare line feed');
  assert.equal(ABSOLUTE_PATH.test(text), false, 'an absolute path: ' + (text.match(ABSOLUTE_PATH) || [])[0]);
  for (const [cmdlet, named] of [['Get-CimInstance', 1], ['Stop-Process', 1], ['Start-Sleep', 1]]) {
    assert.equal(text.split(cmdlet).length - 1, named, cmdlet + ' is named outside the system table');
  }
  // Nothing is ended through a name: the one cmdlet that ends takes a number alone.
  assert.match(text, /Stop-Process -Id \(\[int\]\$Process\.ProcessId\) -Force/u);
  assert.equal(/Stop-Process[^\r\n]*-Name/u.test(text), false);
});

test('run as a program it refuses a number that is not one before anything is read', () => {
  const s = scene();
  const refused = spawnSync(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-MainPid', 'four-thousand', '-ClientExe', s.exe], { encoding: 'utf8', windowsHide: true, timeout: 90000 });
  assert.equal(refused.error, undefined);
  assert.notEqual(refused.status, 0, 'a number that is not one was accepted');
  assert.equal(refused.stdout.trim(), '');
  const none = spawnSync(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-ClientExe', s.exe], { encoding: 'utf8', windowsHide: true, timeout: 90000 });
  assert.notEqual(none.status, 0, 'the number of the main process was not asked for');
  assert.equal(none.stdout.trim(), '');
});

test('an instance that lives is not touched, and the table is read once for it', () => {
  const s = scene();
  const run = clean(s, [s.main(), s.renderer(5001), s.crashHandler(5002), s.worker(5003)], { wait: 30 });
  assert.deepEqual([run.line, run.code, run.endedIds, run.waited, run.reads], ['running', 0, [], [], 1]);
});

test('where nothing was left behind nothing is ended and nobody waits', () => {
  const s = scene();
  const run = clean(s, [s.main(OTHER_MAIN, 1), s.renderer(6001, OTHER_MAIN)], { wait: 30 });
  assert.deepEqual([run.line, run.code, run.endedIds, run.waited], ['clean', 0, [], []]);
  // A number that cannot be one of a process is nothing to look for: the table is not even read.
  for (const main of [0, -1]) {
    const asked = clean(s, [s.renderer(6002, main)], { main });
    assert.deepEqual([asked.line, asked.endedIds, asked.reads], ['clean', [], 0]);
  }
});

test('helpers that go by themselves are given time, and then nothing is ended', () => {
  const s = scene();
  const run = clean(s, [s.renderer(5001), s.crashHandler(5002)], { wait: 30, goneAfter: 3 });
  assert.deepEqual([run.line, run.endedIds, run.waited], ['clean', [], [500, 500, 500]], run.output);
});

test('what stays is ended by its number: the helpers of that instance and nobody else', () => {
  const s = scene();
  const procs = [
    s.renderer(5001),                                   // below the main process
    s.crashHandler(5002),                               // below it
    s.gpu(5003),
    s.belowHelper(5004, 5001),                          // below a helper of it
    s.worker(5005),                                     // a worker of the client, below it
    s.workerQuoted(5006),                               // another one, its script in quotation marks
    s.main(OTHER_MAIN, 1), s.renderer(6001, OTHER_MAIN),  // another instance that lives, with its own helper
    s.relaunched.main, s.relaunched.hidden, s.relaunched.renderer,   // a client started again below the old number, twice, and the helper of one of them
    s.otherImage(7001),                                 // another program file of the same name
    s.unreadable(7002),                                 // a command line that cannot be read
  ];
  // No time is given (the deadline is past when it is read), so what is there is what stays.
  const run = clean(s, procs, { wait: 0 });
  assert.equal(run.line, 'ended 6', run.output);
  assert.equal(run.code, 0);
  assert.deepEqual([...run.endedIds].sort(), [5001, 5002, 5003, 5004, 5005, 5006]);
  for (const id of [MAIN, OTHER_MAIN, 4300, 4301, 4305, 6001, 7001, 7002]) assert.equal(run.endedIds.includes(id), false, id + ' was ended');
});

test('a helper that is gone by the time its turn comes is not ended, and the rest are', () => {
  const s = scene();
  // Reading 1 is the listing. Then each process is asked of the table once more before it is ended: on reading 2 the
  // second one is gone, and it is still gone when its own turn comes (reading 3).
  const run = clean(s, [s.renderer(5001), s.crashHandler(5002), s.gpu(5003), s.worker(5004)], { wait: 0, dropOnRead: '2:5002' });
  assert.equal(run.line, 'ended 3', run.output);
  assert.deepEqual(run.endedIds, [5001, 5003, 5004]);
  assert.equal(run.reads, 5);
});

test('where the main number is held again by a process of the image, everything is left alone', () => {
  const s = scene();
  const run = clean(s, [s.renderer(5001), s.crashHandler(5002)], { wait: 30, mainBackAfter: 2 });
  assert.deepEqual([run.line, run.endedIds], ['running', []], run.output);
  assert.equal(run.waited.length, 2);
});
