import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture } from '../helpers.js';

// The launchers used to carry the path of a node.exe on the machine the workbench was written on. They now find it
// through two helpers, one for PowerShell and one for batch, which look in the same three places in the same order.

const SCRIPTS = fileURLToPath(new URL('../../scripts/', import.meta.url));
const PS = path.join(SCRIPTS, 'node-path.ps1');
const CMD = path.join(SCRIPTS, 'node-path.cmd');
/** A path into a folder that is one machine's way of keeping Node (folder names made up for this test). */
const MACHINE_PATH = /[A-Za-z]:[\\/](?:nvm4w|node-keeper|dev-tools|nodejs-shelf|sdk-box)[\\/]/i;
/** PATH without any node.exe on it: only the system's own folder. */
const WITHOUT_NODE = { ...process.env, PATH: `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32` };
// PowerShell is slow to start on a machine that is short of memory: a test says how long it may take.
const POWERSHELL = { timeout: 120000 };

test('every launcher finds node.exe through the shared lookup and names no path of one machine', () => {
  const through = {
    'ensure.ps1': 'node-path.ps1',
    'set-secret.ps1': 'node-path.ps1',
    'build.ps1': 'node-path.ps1',
    'reset-password.cmd': 'node-path.cmd',
    'set-secret.cmd': 'node-path.cmd',
    'set-mail.cmd': 'node-path.cmd',
  };
  for (const [name, helper] of Object.entries(through)) {
    const text = readFileSync(path.join(SCRIPTS, name), 'utf8');
    assert.equal(MACHINE_PATH.test(text), false, `${name} names a path of one machine`);
    assert.ok(text.includes(helper), `${name} does not find node.exe through ${helper}`);
  }
  for (const helper of [PS, CMD]) assert.equal(MACHINE_PATH.test(readFileSync(helper, 'utf8')), false, helper);
});

test('the two helpers look in the same three places, in the same order', () => {
  const ps = readFileSync(PS, 'utf8');
  const cmd = readFileSync(CMD, 'utf8');
  assert.match(ps, /config\\node\.txt[\s\S]*runtime\\node\\node\.exe[\s\S]*Get-Command node\.exe/);
  assert.match(cmd, /config\\node\.txt[\s\S]*runtime\\node\\node\.exe[\s\S]*set "GZT_NODE=node\.exe"/);
});

/**
 * A root for a lookup. Its files are written the same way on every run: a fixture is never removed, so one that was
 * written differently would still be there.
 * @param {string} name
 * @param {{ hint?: string, bundled?: boolean }} [kept]
 */
function rootWith(name, { hint, bundled } = {}) {
  const root = fixture(name);
  if (hint !== undefined) {
    mkdirSync(path.join(root, 'config'), { recursive: true });
    writeFileSync(path.join(root, 'config', 'node.txt'), `${hint}\r\n`);
  }
  if (bundled) {
    mkdirSync(path.join(root, 'runtime', 'node'), { recursive: true });
    writeFileSync(path.join(root, 'runtime', 'node', 'node.exe'), '');
  }
  return root;
}

const quoted = (value) => `'${value.replace(/'/g, "''")}'`;

/** What `Resolve-NodeExe` answers for each root, `(none)` where it answers nothing. */
function askPowerShell(roots, env) {
  const script = [
    `. ${quoted(PS)}`,
    ...roots.map((root, index) => `$r${index} = Resolve-NodeExe -Root ${quoted(root)}; if (-not $r${index}) { $r${index} = '(none)' }`),
    ...roots.map((_, index) => `'[${index}]=[' + $r${index} + ']'`),
  ].join('; ');
  // By its full path: with node.exe, the rest of PATH is taken away too, and PowerShell is not in the system folder itself.
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const run = spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', env });
  assert.equal(run.error, undefined, String(run.error));
  assert.equal(run.status, 0, run.stderr);
  const answers = {};
  for (const found of run.stdout.matchAll(/\[(\d+)\]=\[(.*)\]/g)) answers[Number(found[1])] = found[2];
  assert.equal(Object.keys(answers).length, roots.length, run.stdout);
  return roots.map((_, index) => answers[index]);
}

test('Resolve-NodeExe answers the named copy, then the bundled one, then the one on PATH, and nothing when there is none', POWERSHELL, () => {
  const named = path.join(fixture('node-lookup-named-file'), 'node.exe');
  mkdirSync(path.dirname(named), { recursive: true });
  writeFileSync(named, '');
  const roots = [
    rootWith('node-lookup-none'),
    rootWith('node-lookup-hint', { hint: `  "${named}"  ` }),
    rootWith('node-lookup-bundled', { bundled: true }),
    rootWith('node-lookup-bad-hint', { hint: 'Z:\\no\\such\\node.exe' }),
  ];
  // With no node.exe on PATH: only a named copy or a bundled one is found.
  const stripped = askPowerShell(roots, WITHOUT_NODE);
  assert.equal(stripped[0], '(none)');
  assert.equal(stripped[1].toLowerCase(), path.resolve(named).toLowerCase(), 'the copy named in config\\node.txt, with the room and the quotes around it taken off');
  assert.equal(stripped[2].toLowerCase(), path.join(roots[2], 'runtime', 'node', 'node.exe').toLowerCase());
  assert.equal(stripped[3], '(none)', 'a hint that names nothing is passed over');
  // With node.exe on PATH it is the last resort.
  const onPath = askPowerShell([roots[0], roots[2]], process.env);
  if (onPath[0] !== '(none)') assert.equal(readFileSync(onPath[0]).length > 0, true);
  assert.equal(onPath[1].toLowerCase(), path.join(roots[2], 'runtime', 'node', 'node.exe').toLowerCase());
});

/** A batch file that calls the helper from its own folder and prints what was set. */
function driverWith(name) {
  const dir = fixture(name);
  const file = path.join(dir, 'ask.cmd');
  writeFileSync(file, ['@echo off', 'cd /d "%~dp0"', `call "${CMD}"`, 'echo [%GZT_NODE%]', ''].join('\r\n'));
  return file;
}

test('the batch helper sets GZT_NODE by the same order', () => {
  const named = path.join(fixture('node-lookup-named-file'), 'node.exe');
  const ask = (driver, env) => {
    const run = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', driver], { encoding: 'utf8', env });
    assert.equal(run.status, 0, run.stderr);
    const found = /\[(.*)\]\r?\n?$/.exec(run.stdout);
    assert.notEqual(found, null, run.stdout);
    return found[1];
  };
  // Nothing anywhere: the bare name, for PATH to answer when the window is opened.
  assert.equal(ask(driverWith('node-lookup-cmd-none'), WITHOUT_NODE), 'node.exe');
  // A bundled copy: its full path, as the helper writes it from the current directory.
  const bundled = path.join(rootWith('node-lookup-cmd-bundled', { bundled: true }), 'runtime', 'node', 'node.exe');
  assert.equal(ask(driverWith('node-lookup-cmd-bundled'), WITHOUT_NODE).toLowerCase(), bundled.toLowerCase());
  // A named copy: it, before the bundled one.
  const hint = path.join(rootWith('node-lookup-cmd-hint', { hint: named, bundled: true }), 'runtime', 'node', 'node.exe');
  assert.equal(hint.length > 0, true);
  assert.equal(ask(driverWith('node-lookup-cmd-hint'), WITHOUT_NODE).toLowerCase(), path.resolve(named).toLowerCase());
});
