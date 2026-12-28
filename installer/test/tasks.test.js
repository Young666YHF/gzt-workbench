// The scheduled tasks, really: the scripts of the workbench and of the two collectors are asked for real, and the tasks
// are registered, disabled and taken away under names that carry the suffix. It is run only where GZT_INSTALLER_REAL_TASKS
// is set, because it writes into the task store of the machine (as a user, without administrator rights); the tasks it
// makes cannot do anything (their scripts are stand-ins, or the collectors' own scripts with a config that names no
// client), and it takes them away again at its end and at its beginning.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { SUFFIX, makeRoot, notes, powerShell, put, runSetup, tasksOf } from './helpers.js';

const WANTED = process.env.GZT_INSTALLER_REAL_TASKS !== undefined;
const WORKBENCH = `GztWorkbench${SUFFIX}`;
const COLLECTOR = `GztWecomArchive${SUFFIX}`;
const QMX_ARCHIVE = `GztQmxArchive${SUFFIX}`;
const QMX_WATCHDOG = `GztQmxWatchdog${SUFFIX}`;
/** The tasks as they are named without the suffix: the workbench's own of this machine, if it has any. */
const WITHOUT_SUFFIX = ['GztWorkbench', 'GztWecomArchive', 'GztQmxArchive', 'GztQmxWatchdog', 'SomeOtherProgram'];
const real = (file) => readFileSync(path.resolve(file), 'utf8');
const qmx = (root, file) => path.join(root, 'collectors', 'qmx', file);

/** The state of a real task as the system tells it; nothing where there is none. */
function stateOf(name) {
  const asked = powerShell(['-NoProfile', '-Command', `if ($t = Get-ScheduledTask -TaskName '${name}' -ErrorAction SilentlyContinue) { [string]$t.State }`], { timeout: 60000 });
  return asked.stdout.trim();
}

/** Asks the three real scripts to take the tasks away, whatever the installer did or did not do. */
function takeAway(root) {
  powerShell(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'register-tasks.ps1'), '-Action', 'uninstall', '-TaskName', WORKBENCH], { timeout: 60000 });
  powerShell(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'collectors', 'wecom', 'register-task.ps1'), '-Action', 'uninstall', '-TaskName', COLLECTOR], { timeout: 60000 });
  if (readable(qmx(root, 'register-task.ps1'))) powerShell(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', qmx(root, 'register-task.ps1'), '-Action', 'uninstall', '-TaskSuffix', SUFFIX], { timeout: 60000 });
}
function readable(file) {
  try { readFileSync(file); return true; } catch { return false; }
}

/** A root whose scripts for the tasks are the workbench's real ones (and nothing else of the rehearsal). */
function realRoot() {
  const root = makeRoot('tasks-real', { rehearsal: false });
  // The scripts of the chat client's collector are copied as they are, not put: their folder is made first.
  mkdirSync(path.join(root, 'collectors', 'qmx'), { recursive: true });
  // The real register-tasks.ps1 starts scripts\start-hidden.vbs, which starts the ensure.ps1 beside it: the stand-in.
  for (const file of ['scripts/register-tasks.ps1', 'scripts/start-hidden.vbs']) put(path.join(root, file), real(file).replaceAll('\r\n', '\n'), { crlf: true });
  copyFileSync(path.resolve('collectors/wecom/register-task.ps1'), path.join(root, 'collectors', 'wecom', 'register-task.ps1'));
  // The collector of the chat client, as it is in the tree: its task script, its launcher and what the two read. Its config
  // names no client and a credential made up for the test, so that the launcher, asked to pause, writes the marker and the
  // note and starts nothing; if the watchdog task ever ran it would do the same.
  for (const file of ['register-task.ps1', 'start-hidden.vbs', 'launcher.ps1', 'leftovers.ps1', 'supported-clients.json', 'status-reasons.json']) copyFileSync(path.resolve('collectors/qmx', file), qmx(root, file));
  put(qmx(root, 'archiver/sync.py'), 'raise SystemExit("a stand-in: this is the place of the archive script")\n');
  put(qmx(root, 'config.json'), `${JSON.stringify({ clientExe: '', port: 17931, tapDir: 'tap', archiveDir: 'archive', token: 'K'.repeat(43), backfill: { enabled: false } })}\n`);
  // The task of a collector is given a pythonw.exe that is a file and nothing more, and the watchdog of the chat client's
  // collector a node.exe: if either ever ran, it could not. (The task script of that collector will not register unless
  // both are there.)
  for (const file of ['python.exe', 'pythonw.exe']) put(path.join(root, 'runtime', 'python', file), '');
  put(path.join(root, 'runtime', 'node', 'node.exe'), '');
  return root;
}

test('the real tasks: registered, disabled and taken away under the names with the suffix, and the others are not touched', { timeout: 600000, skip: !WANTED && 'GZT_INSTALLER_REAL_TASKS is not set: this test registers real scheduled tasks (under names with the suffix)' }, async (t) => {
  const root = realRoot();
  const mine = [WORKBENCH, COLLECTOR, QMX_ARCHIVE, QMX_WATCHDOG];
  t.after(() => {
    takeAway(root);
    for (const name of mine) assert.equal(stateOf(name), '', `${name} is still registered`);
  });
  // Whatever a run before left (one that was ended before its end), is taken away first.
  takeAway(root);
  for (const name of mine) assert.equal(stateOf(name), '');
  const others = WITHOUT_SUFFIX.map((name) => stateOf(name));
  const run = (...args) => runSetup(root, [...args, '-TaskSuffix', SUFFIX], { timeout: 180000 });

  // Registered through the installer.
  const autostart = await run('-Step', 'autostart');
  assert.equal(autostart.result.status, 'ok', `${autostart.stdout}\n${autostart.stderr}`);
  assert.equal(stateOf(WORKBENCH), 'Ready');
  assert.equal(autostart.stdout.includes('TaskName'), false, 'what the script prints of the task is not repeated');

  // The task of the collector, through its own script with the arguments the installer gives it.
  const registered = powerShell(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'collectors', 'wecom', 'register-task.ps1'), '-Action', 'install', '-PythonW', path.join(root, 'runtime', 'python', 'pythonw.exe'), '-TaskName', COLLECTOR], { timeout: 60000 });
  assert.equal(registered.status, 0, registered.stderr);
  assert.equal(stateOf(COLLECTOR), 'Ready');

  // The two tasks of the chat client's collector, through its own script with the suffix the installer gives it.
  const qmxRegistered = powerShell(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', qmx(root, 'register-task.ps1'), '-Action', 'install', '-PythonW', path.join(root, 'runtime', 'python', 'pythonw.exe'), '-Node', path.join(root, 'runtime', 'node', 'node.exe'), '-Root', root, '-TaskSuffix', SUFFIX], { timeout: 60000 });
  assert.equal(qmxRegistered.status, 0, qmxRegistered.stderr + qmxRegistered.stdout);
  assert.deepEqual([stateOf(QMX_ARCHIVE), stateOf(QMX_WATCHDOG)], ['Ready', 'Ready']);

  // Stopped with the capture of the chat client: all four are disabled, and they are still there.
  put(path.join(root, 'config', 'app.json'), `${JSON.stringify({ port: 17800, qmx: { enabled: true } }, null, 1)}\n`);
  const stopped = await run('-Step', 'stop', '-WithQmx');
  assert.equal(stopped.result.status, 'ok', stopped.stdout);
  assert.deepEqual(mine.map((name) => stateOf(name)), ['Disabled', 'Disabled', 'Disabled', 'Disabled']);
  // The pause went through the collector's own launcher: the marker and the note are there, and no collector was started.
  const note = JSON.parse(readFileSync(qmx(root, 'archive/collector-status.json'), 'utf8'));
  assert.equal(note.state, 'paused');
  assert.equal(readFileSync(qmx(root, 'archive/collector-state.paused'), 'utf8').trim().length > 0, true);

  // Uninstalled: all four are gone.
  const uninstalled = await run('-Step', 'uninstall');
  assert.equal(uninstalled.result.status, 'ok', uninstalled.stdout);
  assert.deepEqual(mine.map((name) => stateOf(name)), ['', '', '', '']);

  // The tasks of the real workbench of this machine, if it has any, are as they were.
  assert.deepEqual(WITHOUT_SUFFIX.map((name) => stateOf(name)), others);
  assert.deepEqual(notes(root, 'register-tasks').map((one) => one.parameters), []);
  assert.deepEqual(tasksOf(root), {});
});
