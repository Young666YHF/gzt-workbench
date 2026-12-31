// Tests for register-task.ps1, the launcher.ps1 compatibility shim, and the folder layout.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from './helpers.js';
import HARNESS from './tasks-harness.js';

const QMX = path.resolve(import.meta.dirname, '..');
const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const POWERSHELL = path.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const ABSOLUTE_PATH = /(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/]/;

function layout() {
  const root = tmpDir('tasks');
  const qmx = path.join(root, 'collectors', 'qmx');
  fs.mkdirSync(path.join(qmx, 'archiver'), { recursive: true });
  for (const name of ['register-task.ps1', 'launcher.ps1']) {
    fs.copyFileSync(path.join(QMX, name), path.join(qmx, name));
  }
  fs.writeFileSync(path.join(qmx, 'archiver', 'sync.py'), '# fixture', 'utf8');
  const pythonw = path.join(root, 'runtime', 'python', 'pythonw.exe');
  fs.mkdirSync(path.dirname(pythonw), { recursive: true });
  fs.writeFileSync(pythonw, 'fixture', 'utf8');
  return { root, qmx, script: path.join(qmx, 'register-task.ps1'), launcher: path.join(qmx, 'launcher.ps1'), pythonw };
}

function run(l, { action = 'install', pythonw = l.pythonw, installed = '', suffix = '', interval = 1 } = {}) {
  const out = path.join(l.root, 'out.json');
  const calls = path.join(l.root, 'calls.txt');
  fs.writeFileSync(calls, '', 'utf8');
  const harness = path.join(l.root, 'harness.ps1');
  fs.writeFileSync(harness, HARNESS, 'ascii');
  const result = spawnSync(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', harness, '-Mode', 'run'], {
    encoding: 'utf8', windowsHide: true, timeout: 90000,
    env: {
      ...process.env,
      QMX_TEST_SCRIPT: l.script, QMX_TEST_OUT: out, QMX_TEST_CALLS: calls,
      QMX_TEST_ACTION: action, QMX_TEST_PYTHONW: pythonw, QMX_TEST_ROOT: l.root,
      QMX_TEST_INSTALLED: installed, QMX_TEST_SUFFIX: suffix, QMX_TEST_INTERVAL: String(interval),
    },
  });
  assert.equal(result.error, undefined, 'PowerShell did not run');
  const recorded = fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { ...JSON.parse(fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '')), recorded, stderr: result.stderr, stdout: result.stdout };
}

const q = (text) => '"' + text + '"';

test('register-task.ps1 names each Task Scheduler cmdlet exactly once inside its own table', () => {
  const text = fs.readFileSync(path.join(QMX, 'register-task.ps1'), 'ascii');
  for (const cmdlet of ['Register-ScheduledTask', 'Unregister-ScheduledTask', 'Get-ScheduledTaskInfo', 'Start-ScheduledTask']) {
    assert.equal(text.split(cmdlet).length - 1, 1, cmdlet + ' is named outside the table');
  }
  assert.equal((text.match(/\bGet-ScheduledTask\b/g) || []).length, 1);
  assert.equal(/Register-ScheduledTask[^\r\n]*-Force[^\r\n]*/.test(text), true);
});

test('install registers single GztQmxArchive task and removes legacy GztQmxWatchdog if present', () => {
  const l = layout();
  const result = run(l, { installed: 'GztQmxWatchdog', interval: 2 });
  assert.equal(result.code, 0, result.stderr + result.lines.join('\n'));
  const unregistered = result.recorded.filter((r) => r.kind === 'unregister');
  assert.deepEqual(unregistered, [{ kind: 'unregister', name: 'GztQmxWatchdog' }]);
  const registered = result.recorded.filter((r) => r.kind === 'register');
  assert.deepEqual(registered.map((r) => r.name), ['GztQmxArchive']);
  const [archive] = registered;
  assert.equal(archive.execute, l.pythonw);
  assert.equal(archive.arguments, '-X utf8 ' + q(path.join(l.qmx, 'archiver', 'sync.py')));
  assert.equal(archive.working, path.join(l.qmx, 'archiver'));
  assert.equal(archive.interval, 'PT2M');
  assert.equal(archive.triggerType, 'MSFT_TaskTimeTrigger');
  assert.deepEqual([archive.batteries, archive.stopOnBatteries, archive.startWhenAvailable], [false, false, true]);
  assert.equal(archive.multiple, 'IgnoreNew');
  assert.equal(archive.logon, 'Interactive');
  assert.equal(archive.runLevel, 'Limited');
  assert.equal(ABSOLUTE_PATH.test(archive.description), false, 'description names a path');
});

test('unknown action is refused before touching anything', () => {
  const l = layout();
  const direct = spawnSync(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', l.script, '-Action', 'remove-everything', '-Root', l.root], { encoding: 'utf8', windowsHide: true, timeout: 90000 });
  assert.equal(direct.error, undefined);
  assert.notEqual(direct.status, 0);
  assert.equal(direct.stdout.trim(), '');
});

test('status, run-now, and uninstall (including legacy watchdog cleanup) work by name', () => {
  const l = layout();
  const shown = run(l, { action: 'status', installed: '' });
  assert.equal(shown.code, 0);
  assert.ok(shown.lines.some((line) => line.includes('GztQmxArchive') && line.includes('NOT INSTALLED')));

  const started = run(l, { action: 'run-now', installed: 'GztQmxArchive' });
  assert.equal(started.code, 0);
  assert.deepEqual(started.recorded, [{ kind: 'start', name: 'GztQmxArchive' }]);

  const startMissing = run(l, { action: 'run-now', installed: '' });
  assert.notEqual(startMissing.code, 0);
  assert.deepEqual(startMissing.recorded, []);

  const removed = run(l, { action: 'uninstall', installed: 'GztQmxArchive,GztQmxWatchdog' });
  assert.equal(removed.code, 0);
  assert.deepEqual(removed.recorded, [
    { kind: 'unregister', name: 'GztQmxArchive' },
    { kind: 'unregister', name: 'GztQmxWatchdog' },
  ]);
});

test('task suffix isolates a side-by-side installation and rejects invalid suffixes', () => {
  const l = layout();
  const beside = run(l, { suffix: '_rehearsal', installed: 'GztQmxWatchdog,GztQmxWatchdog_rehearsal' });
  assert.equal(beside.code, 0);
  assert.deepEqual(beside.recorded.filter((r) => r.kind === 'unregister'), [{ kind: 'unregister', name: 'GztQmxWatchdog_rehearsal' }]);
  assert.deepEqual(beside.recorded.filter((r) => r.kind === 'register').map((r) => r.name), ['GztQmxArchive_rehearsal']);

  for (const bad of ['with space', 'a/b', 'x'.repeat(65)]) {
    const m = layout();
    const refused = run(m, { action: 'install', suffix: bad });
    assert.notEqual(refused.code, 0);
    assert.deepEqual(refused.recorded, []);
  }
});

test('install refuses missing pythonw, missing sync.py, or invalid interval', () => {
  const l1 = layout();
  assert.notEqual(run(l1, { pythonw: path.join(l1.root, 'no', 'pythonw.exe') }).code, 0);

  const l2 = layout();
  fs.renameSync(path.join(l2.qmx, 'archiver', 'sync.py'), path.join(l2.qmx, 'archiver', 'moved.py'));
  assert.notEqual(run(l2).code, 0);

  const l3 = layout();
  assert.notEqual(run(l3, { interval: 0 }).code, 0);
});

test('launcher.ps1 compatibility shim handles -Status, -Pause and -Resume safely', () => {
  const l = layout();
  const archive = path.join(l.qmx, 'archive');
  fs.mkdirSync(archive, { recursive: true });

  const sNone = spawnSync(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', l.launcher, '-Status'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(sNone.status, 0);
  assert.equal(sNone.stdout.trim(), 'none');

  const statusBody = JSON.stringify({ schema: 1, channel: 'qmx', state: 'ok', reason: '', clientVersion: '3.18.1.1', at: '2026-12-31T12:00:00+08:00' });
  fs.writeFileSync(path.join(archive, 'collector-status.json'), statusBody, 'utf8');
  const sOk = spawnSync(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', l.launcher, '-Status'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(sOk.status, 0);
  assert.equal(sOk.stdout.trim(), statusBody);

  // -Resume moves legacy collector-state.paused to collector-state.resumed without deleting
  fs.writeFileSync(path.join(archive, 'collector-state.paused'), '1', 'utf8');
  const rRes = spawnSync(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', l.launcher, '-Resume'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(rRes.status, 0, rRes.stderr);
  assert.equal(fs.existsSync(path.join(archive, 'collector-state.paused')), false);
  assert.equal(fs.existsSync(path.join(archive, 'collector-state.resumed')), true);

  const rPause = spawnSync(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', l.launcher, '-Pause'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(rPause.status, 0, rPause.stderr);
});

test('folder holds expected local-DB collector files and no code inside archive/', () => {
  const expected = [
    'archiver/archive_db.py',
    'archiver/collector_status.py',
    'archiver/qmx_decrypt.py',
    'archiver/sync.py',
    'launcher.ps1',
    'register-task.ps1',
    'status-reasons.json',
    'README.md',
  ];
  for (const name of expected) assert.ok(fs.existsSync(path.join(QMX, name)), name + ' is missing');
  const archiveFolder = path.join(QMX, 'archive');
  if (fs.existsSync(archiveFolder)) {
    assert.deepEqual(fs.readdirSync(archiveFolder).filter((name) => /\.py$|^__pycache__$/.test(name)), []);
  }
});
