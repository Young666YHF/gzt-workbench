// The scheduled-task script, the window-less starter, the example config and the layout of the folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from './helpers.js';

const QMX = path.resolve(import.meta.dirname, '..');
const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const POWERSHELL = path.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const ABSOLUTE_PATH = /(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/]/;

// The stand-ins for the Task Scheduler live in their own file.
import HARNESS from './tasks-harness.js';
import * as provision from '../collector/provision.js';
import { loadConfig } from '../collector/server.js';

/** A copy of the collector folder in a temporary installation root, with stand-in runtime files. */
function layout() {
  const root = tmpDir('tasks');
  const qmx = path.join(root, 'collectors', 'qmx');
  fs.mkdirSync(path.join(qmx, 'archiver'), { recursive: true });
  for (const name of ['register-task.ps1', 'start-hidden.vbs']) fs.copyFileSync(path.join(QMX, name), path.join(qmx, name));
  fs.writeFileSync(path.join(qmx, 'archiver', 'sync.py'), '# fixture', 'utf8');
  fs.writeFileSync(path.join(qmx, 'config.json'), JSON.stringify({ token: 'K'.repeat(43) }), 'utf8');
  const runtime = path.join(root, 'runtime');
  const pythonw = path.join(runtime, 'python', 'pythonw.exe');
  const node = path.join(runtime, 'node', 'node.exe');
  for (const file of [pythonw, node]) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'fixture', 'utf8'); }
  return { root, qmx, script: path.join(qmx, 'register-task.ps1'), pythonw, node, nodeNote: path.join(root, 'config', 'node.txt') };
}

function run(l, { action = 'install', pythonw = l.pythonw, node = l.node, installed = '', suffix = '' } = {}) {
  const out = path.join(l.root, 'out.json');
  const calls = path.join(l.root, 'calls.txt');
  fs.writeFileSync(calls, '', 'utf8');
  const harness = path.join(l.root, 'harness.ps1');
  fs.writeFileSync(harness, HARNESS, 'ascii');
  const result = spawnSync(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', harness, '-Mode', 'run'], {
    encoding: 'utf8', windowsHide: true, timeout: 90000,
    env: { ...process.env, QMX_TEST_SCRIPT: l.script, QMX_TEST_OUT: out, QMX_TEST_CALLS: calls, QMX_TEST_ACTION: action, QMX_TEST_PYTHONW: pythonw, QMX_TEST_NODE: node, QMX_TEST_ROOT: l.root, QMX_TEST_INSTALLED: installed, QMX_TEST_SUFFIX: suffix },
  });
  assert.equal(result.error, undefined, 'PowerShell did not run');
  const recorded = fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { ...JSON.parse(fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '')), recorded, stderr: result.stderr, stdout: result.stdout };
}

const q = (text) => '"' + text + '"';

test('the script names each Task Scheduler call exactly once, inside its own table', () => {
  const text = fs.readFileSync(path.join(QMX, 'register-task.ps1'), 'ascii');
  for (const [cmdlet, named] of [['Register-ScheduledTask', 1], ['Unregister-ScheduledTask', 1], ['Get-ScheduledTaskInfo', 1]]) {
    assert.equal(text.split(cmdlet).length - 1, named, cmdlet + ' is named outside the table');
  }
  assert.equal((text.match(/\bGet-ScheduledTask\b/g) || []).length, 1);
  // registering again replaces an older task of the same name instead of failing
  assert.equal(/Register-ScheduledTask[^\r\n]*-Force[^\r\n]*/.test(text), true);
});

test('install registers the two tasks with the documented shape and no path in a description', () => {
  const l = layout();
  const result = run(l);
  assert.equal(result.code, 0, result.stderr + result.lines.join('\n'));
  const registered = result.recorded.filter((r) => r.kind === 'register');
  assert.deepEqual(registered.map((r) => r.name), ['GztQmxArchive', 'GztQmxWatchdog']);
  const [archive, watchdog] = registered;
  assert.equal(archive.execute, l.pythonw);
  assert.equal(archive.arguments, '-X utf8 ' + q(path.join(l.qmx, 'archiver', 'sync.py')) + ' --config ' + q(path.join(l.qmx, 'config.json')));
  assert.equal(archive.working, path.join(l.qmx, 'archiver'));
  assert.equal(archive.interval, 'PT1M');
  assert.equal(watchdog.execute, 'wscript.exe');
  assert.equal(watchdog.arguments, q(path.join(l.qmx, 'start-hidden.vbs')));
  assert.equal(watchdog.interval, 'PT5M');
  for (const task of registered) {
    assert.equal(task.triggerType, 'MSFT_TaskTimeTrigger');
    assert.deepEqual([task.batteries, task.stopOnBatteries, task.startWhenAvailable], [false, false, true]);
    assert.equal(task.multiple, 'IgnoreNew');
    assert.equal(task.logon, 'Interactive');
    assert.equal(task.runLevel, 'Limited');
    assert.equal(ABSOLUTE_PATH.test(task.description), false, 'a description names a path');
  }
  assert.equal(fs.existsSync(l.nodeNote), false, 'config\node.txt was written although Node is in the default place');
  assert.ok(result.lines.some((line) => line.includes('GztQmxArchive')), 'lines: ' + JSON.stringify(result.lines) + ' stderr: ' + result.stderr.slice(0, 400));
});

test('the task script, run directly, refuses an unknown action before it touches anything', () => {
  const l = layout();
  const direct = spawnSync(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', l.script, '-Action', 'remove-everything', '-Root', l.root], { encoding: 'utf8', windowsHide: true, timeout: 90000 });
  assert.equal(direct.error, undefined);
  assert.notEqual(direct.status, 0, 'an unknown action was accepted');
  assert.equal(direct.stdout.trim(), '');
});

test('status and uninstall work on the tasks by name', () => {
  const l = layout();
  const shown = run(l, { action: 'status', installed: 'GztQmxWatchdog' });
  assert.equal(shown.code, 0, shown.stderr);
  assert.equal(shown.lines.filter((line) => line.includes('NOT INSTALLED')).length, 1);
  assert.equal(shown.lines.some((line) => line.includes('GztQmxWatchdog') && line.includes('Ready')), true);
  assert.equal(shown.lines.some((line) => line.includes('wscript.exe')), true);

  const removed = run(l, { action: 'uninstall', installed: 'GztQmxWatchdog' });
  assert.equal(removed.code, 0, removed.stderr);
  assert.deepEqual(removed.recorded, [{ kind: 'unregister', name: 'GztQmxWatchdog' }]);
  assert.equal(removed.lines.some((line) => line.includes('GztQmxArchive') && line.includes('was not installed')), true);
});

test('a second installation beside the first reaches its own tasks by the suffix, and never the first one\'s', async (t) => {
  const l = layout();
  const beside = run(l, { suffix: '_rehearsal' });
  assert.equal(beside.code, 0, beside.stderr);
  assert.deepEqual(beside.recorded.filter((r) => r.kind === 'register').map((r) => r.name), ['GztQmxArchive_rehearsal', 'GztQmxWatchdog_rehearsal']);
  // Each name is made of the name of this collector's task and the suffix, whatever the suffix holds.
  assert.deepEqual(run(l, { suffix: 'A1.2-3_test' }).recorded.filter((r) => r.kind === 'register').map((r) => r.name), ['GztQmxArchiveA1.2-3_test', 'GztQmxWatchdogA1.2-3_test']);
  assert.deepEqual(run(l, { suffix: 'x'.repeat(64) }).recorded.map((r) => r.name), ['GztQmxArchive' + 'x'.repeat(64), 'GztQmxWatchdog' + 'x'.repeat(64)]);

  await t.test('status and uninstall look for the tasks with the suffix, and only for those', () => {
    const shown = run(l, { action: 'status', installed: 'GztQmxArchive_rehearsal,GztQmxArchive', suffix: '_rehearsal' });
    assert.equal(shown.code, 0, shown.stderr);
    assert.equal(shown.lines.filter((line) => line.includes('NOT INSTALLED')).length, 1);
    assert.equal(shown.lines.some((line) => line.includes('GztQmxArchive_rehearsal') && line.includes('Ready')), true);
    assert.equal(shown.lines.some((line) => line.includes('GztQmxArchive:')), false, 'the task of the installation beside it was looked at');
    const removed = run(l, { action: 'uninstall', installed: 'GztQmxArchive_rehearsal,GztQmxArchive,GztQmxWatchdog', suffix: '_rehearsal' });
    assert.equal(removed.code, 0, removed.stderr);
    assert.deepEqual(removed.recorded, [{ kind: 'unregister', name: 'GztQmxArchive_rehearsal' }]);
    assert.equal(removed.lines.some((line) => line.includes('GztQmxWatchdog_rehearsal') && line.includes('was not installed')), true);
    assert.equal(removed.lines.some((line) => !line.includes('_rehearsal')), false, 'a line about a task of the installation beside it: ' + removed.lines.join(' / '));
  });

  await t.test('a suffix a task name cannot hold is refused before anything is registered or taken away', () => {
    for (const bad of ['with space', 'a/b', 'x'.repeat(65), '中文']) {
      const m = layout();
      for (const action of ['install', 'uninstall', 'status']) {
        const refused = run(m, { action, installed: 'GztQmxArchive', suffix: bad });
        assert.notEqual(refused.code, 0, JSON.stringify(bad) + ' was accepted with ' + action);
        assert.deepEqual(refused.recorded, [], JSON.stringify(bad) + ': the Task Scheduler was reached with ' + action);
        assert.ok(refused.lines.some((line) => line.includes('task suffix')), 'why it was refused is not said: ' + refused.lines.join(' / '));
      }
    }
  });
});

test('install refuses what is missing and registers nothing then', async (t) => {
  const cases = {
    'pythonw': (l) => run(l, { pythonw: path.join(l.root, 'no', 'pythonw.exe') }),
    'node': (l) => run(l, { node: path.join(l.root, 'no', 'node.exe') }),
    'config': (l) => { fs.writeFileSync(path.join(l.qmx, 'config.json'), '', 'utf8'); return run(l); },
    'starter': (l) => { fs.renameSync(path.join(l.qmx, 'start-hidden.vbs'), path.join(l.qmx, 'moved.vbs')); return run(l); },
  };
  for (const [name, scenario] of Object.entries(cases)) {
    await t.test(name, () => {
      const l = layout();
      const result = scenario(l);
      assert.notEqual(result.code, 0);
      assert.equal(result.recorded.length, 0);
    });
  }
});

test('a Node outside the default place is written to config\\node.txt, unless that file exists', () => {
  const l = layout();
  const elsewhere = path.join(l.root, 'tools', 'node.exe');
  fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
  fs.writeFileSync(elsewhere, 'fixture', 'utf8');
  assert.equal(run(l, { node: elsewhere }).code, 0);
  assert.equal(fs.readFileSync(l.nodeNote, 'utf8'), elsewhere + '\n');

  const m = layout();
  fs.mkdirSync(path.dirname(m.nodeNote), { recursive: true });
  fs.writeFileSync(m.nodeNote, 'C:\\fixture\\other-node.exe\n', 'utf8');
  assert.equal(run(m, { node: path.join(l.root, 'tools', 'node.exe') }).code, 0);
  assert.equal(fs.readFileSync(m.nodeNote, 'utf8'), 'C:\\fixture\\other-node.exe\n');
});

test('the starter derives everything from its own folder and passes the config and the watchdog switch', () => {
  const bytes = fs.readFileSync(path.join(QMX, 'start-hidden.vbs'));
  const text = bytes.toString('ascii');
  assert.equal(/[^\x00-\x7F]/.test(text), false);
  assert.equal(/(?<!\r)\n/.test(text), false);
  for (const needle of ['WScript.ScriptFullName', 'launcher.ps1', 'config.json', '-Config', '-Watchdog', '-ExecutionPolicy Bypass', '-WindowStyle Hidden', 'shell.Run command, 0, False']) {
    assert.equal(text.includes(needle), true, 'the starter does not contain ' + needle);
  }
  assert.equal(ABSOLUTE_PATH.test(text), false);
});

test('the example config shows the keys with empty or default values', () => {
  const example = JSON.parse(fs.readFileSync(path.join(QMX, 'config.example.json'), 'utf8'));
  assert.deepEqual(Object.keys(example), ['clientExe', 'port', 'tapDir', 'archiveDir', 'token', 'backfill']);
  assert.equal(example.clientExe, '');
  assert.equal(example.port, 17931);
  assert.equal(example.tapDir, 'tap');
  assert.equal(example.archiveDir, 'archive');
  assert.equal(example.token, '');
  assert.equal(example.backfill.enabled, false);
  // the conservative pace of the archive script itself: 200 pages a day, a 15-minute cooldown, a page now and then
  assert.deepEqual([example.backfill.cooldownSec, example.backfill.maxPagesPerDay, example.backfill.maxPagesPerRun, example.backfill.pageDelaySec, example.backfill.maxConversationsPerRun, example.backfill.maxPagesPerConversationPerRun], [900, 200, 10, 2, 3, 0]);
  assert.deepEqual(provision.provisionDefaults().backfill, { enabled: false });
});

test('the folder holds what the other parts call by name, and no data', () => {
  const expected = [
    'collector/agent.js', 'collector/provision.js', 'collector/server.js', 'collector/sidecar.js', 'collector/status.js', 'collector/tap.js',
    'archiver/archive_db.py', 'archiver/backfill.py', 'archiver/sync.py',
    'launcher.ps1', 'leftovers.ps1', 'register-task.ps1', 'start-hidden.vbs', 'supported-clients.json', 'config.example.json', 'status-reasons.json', 'README.md',
  ];
  for (const name of expected) assert.ok(fs.existsSync(path.join(QMX, name)), name + ' is missing');
  // archive/ is data. It holds no code, and nothing may name a script in it.
  const archiveFolder = path.join(QMX, 'archive');
  if (fs.existsSync(archiveFolder)) assert.deepEqual(fs.readdirSync(archiveFolder).filter((name) => /\.py$|^__pycache__$/.test(name)), []);
  for (const name of ['launcher.ps1', 'leftovers.ps1', 'register-task.ps1', 'start-hidden.vbs', 'README.md']) {
    assert.equal(fs.readFileSync(path.join(QMX, name), 'utf8').includes('archive\\sync.py'), false, name + ' names a script in the data folder');
  }
  const example = path.join(tmpDir('layout'), 'config.json');
  const text = fs.readFileSync(path.join(QMX, 'config.example.json'), 'utf8');
  fs.writeFileSync(example, text.replace('"token": ""', '"token": "' + 'E'.repeat(43) + '"'), 'utf8');
  const config = loadConfig(example);
  assert.equal(config.port, 17931);
  assert.equal(config.tapDir, path.resolve(QMX, 'tap'));
  assert.equal(config.archiveDir, path.resolve(QMX, 'archive'));
  assert.equal(config.backfill.enabled, false);
  assert.throws(() => loadConfig(path.join(QMX, 'config.example.json')), /token/, 'the example config as shipped must not start a collector');
});
