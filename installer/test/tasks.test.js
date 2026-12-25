// The scheduled tasks, really: the scripts of the workbench are asked for real, and the tasks are registered, disabled
// and taken away under names that carry the suffix. It is run only where GZT_INSTALLER_REAL_TASKS is set, because it
// writes into the task store of the machine (as a user, without administrator rights); the tasks it makes cannot do
// anything (their scripts are stand-ins), and it takes them away again at its end and at its beginning.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { SUFFIX, makeRoot, notes, powerShell, put, runSetup, tasksOf } from './helpers.js';

const WANTED = process.env.GZT_INSTALLER_REAL_TASKS !== undefined;
const WORKBENCH = `GztWorkbench${SUFFIX}`;
const COLLECTOR = `GztWecomArchive${SUFFIX}`;
const real = (file) => readFileSync(path.resolve('scripts', '..', file), 'utf8');

/** The state of a real task as the system tells it; nothing where there is none. */
function stateOf(name) {
  const asked = powerShell(['-NoProfile', '-Command', `if ($t = Get-ScheduledTask -TaskName '${name}' -ErrorAction SilentlyContinue) { [string]$t.State }`], { timeout: 60000 });
  return asked.stdout.trim();
}

/** Asks the two real scripts to take the tasks away, whatever the installer did or did not do. */
function takeAway(root) {
  powerShell(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'register-tasks.ps1'), '-Action', 'uninstall', '-TaskName', WORKBENCH], { timeout: 60000 });
  powerShell(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'collectors', 'wecom', 'register-task.ps1'), '-Action', 'uninstall', '-TaskName', COLLECTOR], { timeout: 60000 });
}

/** A root whose scripts are the workbench's real ones for the tasks (and nothing else of the rehearsal). */
function realRoot() {
  const root = makeRoot('tasks-real', { rehearsal: false });
  // The real register-tasks.ps1 starts scripts\start-hidden.vbs, which starts the ensure.ps1 beside it: the stand-in.
  for (const file of ['scripts/register-tasks.ps1', 'scripts/start-hidden.vbs']) put(path.join(root, file), real(file).replaceAll('\r\n', '\n'), { crlf: true });
  copyFileSync(path.resolve('collectors/wecom/register-task.ps1'), path.join(root, 'collectors', 'wecom', 'register-task.ps1'));
  // The task of the collector is given a pythonw.exe that is a file and nothing more: if it ever ran, it could not.
  put(path.join(root, 'runtime', 'python', 'pythonw.exe'), '');
  return root;
}

test('the real tasks: registered, disabled and taken away under the names with the suffix, and the others are not touched', { timeout: 600000, skip: !WANTED && 'GZT_INSTALLER_REAL_TASKS is not set: this test registers real scheduled tasks (under names with the suffix)' }, async (t) => {
  const root = realRoot();
  t.after(() => {
    takeAway(root);
    assert.equal(stateOf(WORKBENCH), '', `${WORKBENCH} is still registered`);
    assert.equal(stateOf(COLLECTOR), '', `${COLLECTOR} is still registered`);
  });
  // Whatever a run before left (one that was ended before its end), is taken away first.
  takeAway(root);
  assert.equal(stateOf(WORKBENCH), '');
  assert.equal(stateOf(COLLECTOR), '');
  const others = [stateOf('GztWorkbench'), stateOf('GztWecomArchive'), stateOf('SomeOtherProgram')];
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

  // Stopped: both are disabled, and they are still there.
  const stopped = await run('-Step', 'stop');
  assert.equal(stopped.result.status, 'ok', stopped.stdout);
  assert.equal(stateOf(WORKBENCH), 'Disabled');
  assert.equal(stateOf(COLLECTOR), 'Disabled');

  // Uninstalled: both are gone.
  const uninstalled = await run('-Step', 'uninstall');
  assert.equal(uninstalled.result.status, 'ok', uninstalled.stdout);
  assert.equal(stateOf(WORKBENCH), '');
  assert.equal(stateOf(COLLECTOR), '');

  // The tasks of the real workbench of this machine, if it has ones, are as they were.
  assert.deepEqual([stateOf('GztWorkbench'), stateOf('GztWecomArchive'), stateOf('SomeOtherProgram')], others);
  assert.deepEqual(notes(root, 'register-tasks').map((one) => one.parameters), []);
  assert.deepEqual(tasksOf(root), {});
});
