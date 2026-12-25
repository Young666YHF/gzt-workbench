// Why this file exists: on 2026-12-24 a test of the installer ran `-Step stop` with the real process table and the
// real `Stop-Process`, and one line of the lookup changed on purpose (a mutation check) made it end every node.exe of
// the machine, among them two that really run on it. Nothing of a machine may stand within reach of these tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { alive, end, notes, runSetup, settled, workbenchStandIn } from './helpers.js';
import { makeRoot } from './helpers.js';

const LIB = fileURLToPath(new URL('../lib/', import.meta.url));
const HELPERS = readFileSync(fileURLToPath(new URL('./helpers.js', import.meta.url)), 'utf8');

/** The lines of a PowerShell file, with the name of the function each line belongs to (the last one defined above it). */
function byFunction(file) {
  let current = '(outside a function)';
  return readFileSync(file, 'utf8').split(/\r?\n/u).map((line, index) => {
    const named = /^function ([A-Za-z][A-Za-z0-9-]*)[\s{]/u.exec(line);
    if (named) current = named[1];
    return { line, at: current, number: index + 1 };
  });
}

test('only two functions read the process table or end a process, and the rehearsal replaces both', () => {
  // What only these functions may call. Everything of the machine is asked through them.
  const allowed = {
    'common.ps1': {
      'Get-ProcessesNamed': ['Get-CimInstance'],
      'End-Process': ['Stop-Process'],
      'Get-FreeMemoryBytes': ['Get-CimInstance'],
      'Get-TaskState': ['Get-ScheduledTask'],
      'Enable-Task': ['Enable-ScheduledTask'],
      'Disable-Task': ['Disable-ScheduledTask'],
    },
  };
  const forbidden = /\b(Get-CimInstance|Stop-Process|taskkill(?:\.exe)?|Get-Process\b|Get-ScheduledTask\b|Enable-ScheduledTask\b|Disable-ScheduledTask\b|Register-ScheduledTask\b|Unregister-ScheduledTask\b|TerminateProcess)\b/u;
  for (const file of readdirSync(LIB).filter((one) => one.endsWith('.ps1'))) {
    for (const one of byFunction(path.join(LIB, file))) {
      const found = forbidden.exec(one.line);
      if (!found) continue;
      const may = allowed[file]?.[one.at] ?? [];
      assert.ok(may.includes(found[1]), `${path.basename(file)}:${one.number} in ${one.at}: ${found[1]} — ${one.line.trim().slice(0, 160)}`);
    }
  }
  // The rehearsal, which every fixture uses, replaces both, so that no test ends a process it did not start.
  assert.match(HELPERS, /^function Get-ProcessesNamed \{[^]*?script:rehearsalReal\.Processes/mu, 'the rehearsal answers the process table');
  assert.match(HELPERS, /^function End-Process \{[^]*?stub-notes\.jsonl/mu, 'the rehearsal ends only what its fixture started');
  assert.ok(HELPERS.includes('EndProcess = @@{function:End-Process}'), 'and keeps the real one for those');
});

test('stop ends this root’s own stand-in, and no other process of the machine', { timeout: 180000 }, async (t) => {
  const root = makeRoot('process-safety-stop');
  const mine = workbenchStandIn(root);
  // A node.exe of nobody’s fixture, and a workbench of another root, both named as the real machine names them.
  const elsewhere = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
  const otherRoot = makeRoot('process-safety-other');
  const theirs = workbenchStandIn(otherRoot);
  t.after(() => end(mine, elsewhere, theirs));
  await settled();
  const answer = await runSetup(root, ['-Step', 'stop', '-TaskSuffix', '_installer-test'], { timeout: 180000 });
  assert.equal(answer.result.status, 'ok', answer.stdout);
  assert.equal(alive(mine.pid), false, 'this root’s own workbench was ended');
  assert.equal(alive(elsewhere.pid), true, 'a node.exe of nobody’s fixture is still running');
  assert.equal(alive(theirs.pid), true, 'and so is the workbench of another root');
  const asked = notes(root, 'process').filter((one) => one.kind === 'end');
  assert.deepEqual(asked.map((one) => [one.pid, one.mine]), [[mine.pid, true]], 'and only for it');
});

test('the owner of a port is named even when it is nobody’s fixture: the whole table is asked', { timeout: 180000 }, async (t) => {
  // Not through the rehearsal's book: the real lookup, with the real table, for a listener of this test. A lookup
  // whose list of names is empty must not lose the answer (the pre-check names the program on 17800 this way).
  const { healthOn, freePort } = await import('./stage.js');
  const port = await freePort();
  const health = await healthOn(port);
  t.after(() => health.close());
  const root = makeRoot('process-safety-port', { rehearsal: false });
  const lib = path.join(root, 'installer', 'lib', 'common.ps1');
  const out = path.join(root, 'out.json');
  const code = [
    `$ErrorActionPreference = 'Stop'`,
    `. '${lib}'`,
    `$owners = @(Get-PortOwner -Port ${port})`,
    `[IO.File]::WriteAllText('${out}', (ConvertTo-Json -InputObject $owners -Compress), (New-Object Text.UTF8Encoding($false)))`,
  ].join('\r\n');
  const { spawnSync } = await import('node:child_process');
  const asked = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', code], { encoding: 'utf8', windowsHide: true });
  assert.equal(asked.status, 0, asked.stderr);
  const owners = JSON.parse(readFileSync(out, 'utf8'));
  assert.ok(Array.isArray(owners) && owners.length > 0, 'the listener is named');
  assert.equal(owners[0].Name, 'node.exe');
});
test('a lookup that names more than two processes of a root ends none of them', { timeout: 180000 }, async (t) => {
  const root = makeRoot('process-safety-too-many');
  const all = [workbenchStandIn(root), workbenchStandIn(root), workbenchStandIn(root)];
  t.after(() => end(...all));
  await settled();
  const answer = await runSetup(root, ['-Step', 'stop', '-TaskSuffix', '_installer-test'], { timeout: 180000 });
  assert.equal(answer.result.status, 'fail', answer.stdout);
  assert.match(answer.result.message, /lookup named 3 processes/u);
  for (const one of all) assert.equal(alive(one.pid), true, 'none of the three was ended');
});
