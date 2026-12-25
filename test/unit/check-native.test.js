import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// The check asks npm which packages are installed at runtime. The copy of Node installed beside the workbench
// (runtime\node) is not on PATH, so `npm` there may belong to another Node or to nobody: npm is started through the
// node that runs the check itself, without a shell.

test('npm is asked through the node that runs the check wherever npm lies beside it; a shell is the exception', () => {
  const source = readFileSync(new URL('../../scripts/check-native.js', import.meta.url), 'utf8');
  assert.match(source, /execFileSync\(process\.execPath, \[npmCli, 'ls'/);
  const beside = source.indexOf('existsSync(npmCli)');
  const shell = source.indexOf('shell: true');
  assert.ok(beside >= 0, 'the check looks whether npm lies beside node');
  assert.ok(shell > beside, 'the shell is taken only when it does not');
});

test('the check runs with no npm and no node on PATH', { timeout: 60000 }, () => {
  const env = { ...process.env, PATH: `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32` };
  const run = spawnSync(process.execPath, ['scripts/check-native.js'], { encoding: 'utf8', env });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});
