// The launcher, run through powershell.exe on the real file. Processes are stand-ins: nothing
// here starts a client, and the stubs record what the launcher wanted to start or stop.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from './helpers.js';
import * as status from '../collector/status.js';

const QMX = path.resolve(import.meta.dirname, '..');
const LAUNCHER = path.join(QMX, 'launcher.ps1');
const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const POWERSHELL = path.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const CSCRIPT = path.join(SYSTEM32, 'cscript.exe');
const SIDECAR = path.join(QMX, 'collector', 'sidecar.js');

const NOT_MANAGED = '量子密信现在不是经采集器启动的，注销或重启后恢复采集';
const UNSUPPORTED = '量子密信 3.18.0.0 暂不支持采集，已照常启动';
const ABSOLUTE_PATH = /(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/]/;

// The stand-ins for everything the launcher does to the system live in their own file.
import HARNESS from './launcher-harness.js';

let harnessFile = null;
function harnessPath() {
  if (!harnessFile) {   // one copy for the whole run, written over on the next run
    harnessFile = path.join(tmpDir('launcher-harness'), 'harness.ps1');
    fs.writeFileSync(harnessFile, HARNESS, 'ascii');
  }
  return harnessFile;
}

function powershell(file, args, env = {}) {
  const result = spawnSync(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 90000, env: { ...process.env, ...env },
  });
  assert.equal(result.error, undefined, 'PowerShell did not run');
  return result;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

/** A config in a temporary folder, with a stand-in client executable. */
function setup(options = {}) {
  const dir = tmpDir('launcher');
  const clientExe = path.join(dir, 'client with spaces', 'client.exe');
  if (options.exe !== false) {
    fs.mkdirSync(path.dirname(clientExe), { recursive: true });
    fs.writeFileSync(clientExe, 'fixture', 'utf8');
  }
  const archiveDir = path.join(dir, 'data', 'archive');
  const configPath = path.join(dir, 'config.json');
  if (options.config !== null) {
    fs.writeFileSync(configPath, JSON.stringify({ clientExe: options.noClientExe ? '' : clientExe, port: 18555, tapDir: path.join(dir, 'data', 'tap'), archiveDir, token: 'K'.repeat(43) }), 'utf8');
  }
  return { dir, clientExe, archiveDir, configPath, statusFile: path.join(archiveDir, 'collector-status.json'), paused: path.join(archiveDir, 'collector-state.paused'), resumed: path.join(archiveDir, 'collector-state.resumed') };
}

/** Runs the real launcher through the harness with the given process table and switches. */
function launch(f, { switches = {}, procs = [], version = '3.17.2.1', nodeOnPath = '' } = {}) {
  const out = path.join(f.dir, 'out.json');
  const calls = path.join(f.dir, 'calls.txt');
  fs.writeFileSync(calls, '', 'utf8');
  const result = powershell(harnessPath(), ['-Mode', 'run'], {
    QMX_TEST_LAUNCHER: LAUNCHER, QMX_TEST_CONFIG: f.configPath, QMX_TEST_OUT: out, QMX_TEST_CALLS: calls,
    QMX_TEST_EXE: f.clientExe, QMX_TEST_VERSION: version, QMX_TEST_PROCS: JSON.stringify(procs),
    QMX_TEST_SWITCHES: JSON.stringify(switches), QMX_TEST_NODE_ON_PATH: nodeOnPath,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const recorded = fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return {
    ...readJson(out),
    starts: recorded.filter((c) => c.kind === 'start'),
    stops: recorded.filter((c) => c.kind === 'stop'),
    status: status.readStatus({ archiveDir: f.archiveDir }),
    output: result.stdout + result.stderr,
  };
}

const collectorProcess = (pid = 4100) => ({ ProcessId: pid, Name: 'node.exe', ExecutablePath: 'C:\\fixture\\node.exe', CommandLine: '"C:\\fixture\\node.exe" "' + SIDECAR + '" --config "C:\\fixture\\config.json"' });
const clientProcess = (clientExe, pid = 4200) => ({ ProcessId: pid, Name: 'client.exe', ExecutablePath: clientExe, CommandLine: '"' + clientExe + '"' });
const NODE = 'C:\\fixture\\node.exe';

test('the version gate compares by prefix and stops at a dot', () => {
  const out = path.join(tmpDir('launcher-version'), 'out.json');
  const cases = [
    { file: '3.17.2.1', prefixes: ['3.17.2'] }, { file: '3.17.2', prefixes: ['3.17.2'] }, { file: '3.18.0.0', prefixes: ['3.17.2'] },
    { file: '3.17.20.0', prefixes: ['3.17.2'] }, { file: '3.17.1.9', prefixes: ['3.17.2'] }, { file: '', prefixes: ['3.17.2'] },
    { file: '3.17.2.1', prefixes: [] }, { file: '3.17.2.1', prefixes: ['3.16.0', '3.17.2'] },
  ];
  const result = powershell(harnessPath(), ['-Mode', 'version'], { QMX_TEST_LAUNCHER: LAUNCHER, QMX_TEST_OUT: out, QMX_TEST_CASES: JSON.stringify(cases) });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(readJson(out).map((row) => row.supported), [true, true, false, false, false, false, false, true]);
});

test('before anything ran, -Status prints none', () => {
  const f = setup();
  const first = powershell(LAUNCHER, ['-Status', '-Config', f.configPath]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.trim(), 'none');
  assert.equal(fs.existsSync(f.statusFile), false, 'looking at the status wrote one');
  const missing = powershell(LAUNCHER, ['-Status', '-Config', path.join(f.dir, 'nowhere.json')]);
  assert.equal(missing.status, 0);
  assert.equal(missing.stdout.trim(), 'none');

  fs.mkdirSync(f.archiveDir, { recursive: true });
  const written = status.writeStatus({ archiveDir: f.archiveDir }, 'paused', 'fixture reason');
  const shown = powershell(LAUNCHER, ['-Status', '-Config', f.configPath]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout.trim(), JSON.stringify(written));
});

test('the scripts are ASCII, CRLF, parse without errors and name no absolute path', async (t) => {
  for (const name of ['launcher.ps1', 'start-hidden.vbs', 'register-task.ps1']) {
    await t.test(name, () => {
      assert.ok(fs.existsSync(path.join(QMX, name)), name + ' is missing');
      const bytes = fs.readFileSync(path.join(QMX, name));
      assert.equal([...bytes].every((b) => b < 128), true, name + ' has a non-ASCII byte');
      assert.equal(/(?<!\r)\n/.test(bytes.toString('ascii')), false, name + ' has a bare line feed');
      const text = bytes.toString('ascii');
      assert.equal(ABSOLUTE_PATH.test(text), false, name + ' contains an absolute path: ' + (text.match(ABSOLUTE_PATH) || [])[0]);
    });
  }
  // Each system call is named once, inside the launcher's own table; nothing else in the file reaches the system.
  const launcherText = fs.readFileSync(LAUNCHER, 'ascii');
  for (const [cmdlet, named] of [['Start-Process', 2], ['Stop-Process', 1], ['Get-CimInstance', 1], ['Get-Command', 1], ['Get-Item', 1]]) {
    assert.equal(launcherText.split(cmdlet).length - 1, named, cmdlet + ' is named outside the system table');
  }
  const out = path.join(tmpDir('launcher-parse'), 'out.json');
  const parsed = powershell(harnessPath(), ['-Mode', 'parse'], { QMX_TEST_LAUNCHER: LAUNCHER, QMX_TEST_OUT: out });
  assert.equal(parsed.status, 0, parsed.stderr);
  assert.equal(readJson(out).errors, 0, 'a script does not parse');
  assert.ok(readJson(out).files >= 2);
});

test('a supported client is started through the collector, hidden, with the config and nothing else', () => {
  const f = setup();
  const run = launch(f, { nodeOnPath: NODE });
  assert.equal(run.code, 0, run.output);
  assert.equal(run.starts.length, 1);
  const start = run.starts[0];
  assert.equal(start.file, NODE);
  assert.deepEqual(start.args, ['"' + SIDECAR + '"', '--config', '"' + f.configPath + '"']);   // quoted for a command line with spaces
  assert.equal(start.window, 'Hidden');
  assert.equal(path.resolve(start.cwd), path.resolve(QMX), 'the collector is not started from its own folder');
  assert.equal(start.version, '3.17.2.1', 'the client version did not reach the collector');
  assert.equal(run.stops.length, 0);
  assert.equal(run.status, null, 'the launcher wrote a status although the collector writes it');
});

test('when the collector already runs, nothing is started a second time', () => {
  const f = setup();
  const run = launch(f, { procs: [collectorProcess(), clientProcess(f.clientExe)] });
  assert.equal(run.code, 0, run.output);
  assert.equal(run.starts.length, 0);
  assert.equal(run.stops.length, 0);
});

test('a client that is running on its own is left alone, and the status says so', () => {
  const f = setup();
  const decoy = { ProcessId: 4300, Name: 'node.exe', ExecutablePath: NODE, CommandLine: '"' + NODE + '" "' + SIDECAR + '.bak" --config "x"' };
  const run = launch(f, { procs: [clientProcess(f.clientExe), decoy] });
  assert.equal(run.code, 0, run.output);
  assert.equal(run.starts.length, 0);
  assert.equal(run.stops.length, 0);
  assert.equal(run.status.state, 'not_managed');
  assert.equal(run.status.reason, NOT_MANAGED);
  assert.equal(run.status.clientVersion, '3.17.2.1');
});

test('an unsupported client version: the client is started on its own, without capture', async (t) => {
  const off = setup();
  const started = launch(off, { version: '3.18.0.0' });
  assert.equal(started.code, 0, started.output);
  assert.equal(started.starts.length, 1);
  assert.equal(started.starts[0].file, off.clientExe);
  assert.deepEqual(started.starts[0].args, []);
  assert.equal(path.resolve(started.starts[0].cwd), path.resolve(path.dirname(off.clientExe)));
  assert.equal(started.status.state, 'unsupported_version');
  assert.equal(started.status.reason, UNSUPPORTED);
  assert.equal(started.status.clientVersion, '3.18.0.0');

  await t.test('and while that client keeps running the reason does not drift to another one', () => {
    const running = launch(off, { version: '3.18.0.0', procs: [clientProcess(off.clientExe)] });
    assert.equal(running.starts.length, 0);
    assert.equal(running.status.reason, UNSUPPORTED);
  });
  await t.test('a version resource that cannot be read counts as unsupported', () => {
    const f = setup();
    const run = launch(f, { version: '' });
    assert.equal(run.starts[0].file, f.clientExe);
    assert.equal(run.status.state, 'unsupported_version');
    assert.equal(run.status.clientVersion, '');
  });
});

test('pause: a marker is left, the collector process is stopped, the client is not', () => {
  const f = setup();
  const run = launch(f, { switches: { pause: true }, procs: [collectorProcess(), clientProcess(f.clientExe)] });
  assert.equal(run.code, 0, run.output);
  assert.equal(fs.existsSync(f.paused), true);
  assert.deepEqual(run.stops.map((s) => s.id), [4100]);
  assert.equal(run.starts.length, 0);
  assert.equal(run.status.state, 'paused');
  assert.ok(run.status.reason.length > 0);
});

test('while paused the watchdog starts nothing, and a user who opens the client gets it without capture', async (t) => {
  const f = setup();
  launch(f, { switches: { pause: true }, procs: [collectorProcess()] });
  const marker = fs.readFileSync(f.paused, 'utf8');

  await t.test('watchdog', () => {
    const run = launch(f, { switches: { watchdog: true } });
    assert.equal(run.code, 0, run.output);
    assert.equal(run.starts.length, 0);
    assert.equal(run.status.state, 'paused');
  });
  await t.test('user', () => {
    const run = launch(f, {});
    assert.equal(run.code, 0, run.output);
    assert.equal(run.starts.length, 1);
    assert.equal(run.starts[0].file, f.clientExe);
    assert.deepEqual(run.starts[0].args, []);
    assert.equal(run.status.state, 'paused');
  });
  await t.test('user, client already open', () => {
    const run = launch(f, { procs: [clientProcess(f.clientExe)] });
    assert.equal(run.starts.length, 0);
    assert.equal(run.status.state, 'paused');
  });
  assert.equal(fs.readFileSync(f.paused, 'utf8'), marker);
});

test('resume renames the marker and then starts like a plain start', async (t) => {
  const f = setup();
  launch(f, { switches: { pause: true }, procs: [collectorProcess()] });
  const marker = fs.readFileSync(f.paused, 'utf8');
  let run = launch(f, { switches: { resume: true }, nodeOnPath: NODE });
  assert.equal(run.code, 0, run.output);
  assert.equal(fs.existsSync(f.paused), false);
  assert.equal(fs.readFileSync(f.resumed, 'utf8'), marker);
  assert.equal(run.starts.length, 1);
  assert.equal(run.starts[0].file, NODE);

  await t.test('pausing and resuming again leaves exactly one marker, and nothing is deleted', () => {
    launch(f, { switches: { pause: true }, procs: [collectorProcess()] });
    launch(f, { switches: { pause: true } });
    run = launch(f, { switches: { resume: true, watchdog: true }, nodeOnPath: NODE });
    assert.equal(run.code, 0, run.output);
    assert.equal(fs.existsSync(f.paused), false);
    assert.equal(fs.existsSync(f.resumed), true);
    assert.deepEqual(fs.readdirSync(f.archiveDir).filter((name) => name.startsWith('collector-state')), ['collector-state.resumed']);
    // the status was written several times into the same folder: the second and later writes replace the file in place
    assert.deepEqual(fs.readdirSync(f.archiveDir).filter((name) => name.endsWith('.tmp')), []);
    assert.equal(fs.existsSync(f.statusFile), true);
    assert.equal(run.starts.length, 1);
  });
  await t.test('resuming when nothing was paused simply starts', () => {
    const g = setup();
    const again = launch(g, { switches: { resume: true }, nodeOnPath: NODE });
    assert.equal(again.starts.length, 1);
    assert.equal(fs.existsSync(g.resumed), false);
  });
});

test('a config that is missing or has no client is refused, and the status says why when it can', () => {
  const missing = setup({ config: null });
  const direct = powershell(LAUNCHER, ['-Config', missing.configPath]);
  assert.notEqual(direct.status, 0);

  const none = launch(setup({ noClientExe: true, exe: false }), { nodeOnPath: NODE });
  assert.equal(none.code, 1);
  assert.equal(none.starts.length, 0);
  assert.equal(none.status.state, 'error');
  assert.equal(none.status.reason, status.reasonFor('error_config'));

  const gone = launch(setup({ exe: false }), { nodeOnPath: NODE });
  assert.equal(gone.code, 1);
  assert.equal(gone.starts.length, 0);
  assert.equal(gone.status.reason, status.reasonFor('error_client'));

  const noNode = launch(setup(), {});
  assert.equal(noNode.code, 1);
  assert.equal(noNode.starts.length, 0);
  assert.equal(noNode.status.state, 'error');
});

test('Node is found in the documented order', () => {
  const root = tmpDir('launcher-root');
  const out = path.join(root, 'out.json');
  const run = () => {
    const result = powershell(harnessPath(), ['-Mode', 'node'], { QMX_TEST_LAUNCHER: LAUNCHER, QMX_TEST_OUT: out, QMX_TEST_ROOT: root, QMX_TEST_NODE_ON_PATH: 'C:\\fixture\\path-node.exe' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return readJson(out);
  };
  assert.deepEqual(run(), { found: 'C:\\fixture\\path-node.exe', notes: [] });

  const bundled = path.join(root, 'runtime', 'node', 'node.exe');
  fs.mkdirSync(path.dirname(bundled), { recursive: true });
  fs.writeFileSync(bundled, 'fixture', 'utf8');
  assert.equal(run().found, bundled);

  const configDir = path.join(root, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  const note = path.join(configDir, 'node.txt');
  const custom = path.join(root, 'elsewhere', 'node.exe');
  fs.mkdirSync(path.dirname(custom), { recursive: true });
  fs.writeFileSync(custom, 'fixture', 'utf8');
  fs.writeFileSync(note, '\n  ' + custom + '  \r\nsecond line\n', 'utf8');
  assert.deepEqual(run(), { found: custom, notes: [] });

  fs.writeFileSync(note, path.join(root, 'not-there', 'node.exe') + '\n', 'utf8');
  const fallen = run();
  assert.equal(fallen.found, bundled);
  assert.equal(fallen.notes.length, 1, 'the fallback was not announced');
});

test('the version list and the reason sentences are what the design names', () => {
  assert.deepEqual(readJson(path.join(QMX, 'supported-clients.json')), { clients: [{ fileVersionPrefix: '3.17.2' }] });
  assert.equal(status.reasonFor('not_managed'), NOT_MANAGED);
  assert.equal(status.reasonFor('degraded'), '部分会话收不到正文');
  assert.equal(status.reasonFor('waiting_login'), '还没认出你是谁，登录后开始采集');
  assert.equal(status.reasonFor('unsupported_version', '3.18.0.0'), UNSUPPORTED);
});

test('start-hidden.vbs runs the launcher next to it with the config next to it, as the watchdog', async () => {
  const f = setup();
  const dir = tmpDir('launcher-vbs');
  for (const name of ['launcher.ps1', 'start-hidden.vbs', 'status-reasons.json', 'supported-clients.json']) fs.copyFileSync(path.join(QMX, name), path.join(dir, name));
  fs.writeFileSync(path.join(dir, 'client.exe'), 'fixture', 'utf8');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ clientExe: path.join(dir, 'client.exe'), port: 18555, tapDir: path.join(dir, 'tap'), archiveDir: f.archiveDir, token: 'K'.repeat(43) }), 'utf8');
  fs.mkdirSync(f.archiveDir, { recursive: true });
  fs.writeFileSync(f.paused, 'paused before the test\n', 'utf8');
  const run = spawnSync(CSCRIPT, ['//nologo', path.join(dir, 'start-hidden.vbs')], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(run.error, undefined);
  const deadline = Date.now() + 25000;
  let seen = null;
  while (Date.now() < deadline && !seen) {
    await new Promise((r) => setTimeout(r, 300));
    const now = status.readStatus({ archiveDir: f.archiveDir });
    if (now && now.state === 'paused') seen = now;
  }
  assert.ok(seen, 'the watchdog launcher did not run through the script');
  assert.ok(seen.reason.length > 0);
  assert.equal(fs.readFileSync(f.paused, 'utf8'), 'paused before the test\n');
});
