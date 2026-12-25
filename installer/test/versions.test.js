// Test-VersionAfter, asked through PowerShell: it is what lets -Step update say "already the newest" and what stops it
// from taking an older version for a newer one.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { HERE, INSTALLER, powerShell, put, stage } from './helpers.js';

test('one version is after another number by number, and the same numbers with a dash after them come before those without', { timeout: 120000 }, () => {
  // first|second|whether the first is after the second
  const cases = [
    ['0.2.0', '0.1.0', true],
    ['0.1.0', '0.2.0', false],
    ['0.1.0', '0.1.0', false],
    ['0.10.0', '0.9.0', true],
    ['0.9.0', '0.10.0', false],
    ['1.0.0', '0.9.9', true],
    ['0.1.10', '0.1.9', true],
    ['0.1.0', '0.1.0-beta', true],
    ['0.1.0-beta', '0.1.0', false],
    ['0.2.0-rc.1', '0.1.9', true],
    ['0.1.0', '0.1.0-1', true],
    ['0.1.0-1', '0.1.0-2', false],
    ['0.1.0-2', '0.1.0-1', true],
    ['1.2.3', '1.2.3-4', true],
  ];
  const file = path.join(stage('versions'), 'pairs.txt');
  put(file, cases.map(([first, second]) => `${first}|${second}`).join('\n') + '\n');
  const run = powerShell(['-File', path.join(HERE, 'drivers', 'versions.ps1'), '-Lib', path.join(INSTALLER, 'lib'), '-Pairs', file]);
  assert.equal(run.stderr, '');
  const answered = run.stdout.split(/\r?\n/u).filter((line) => line !== '').map((line) => {
    const [first, second, after] = line.split('|');
    return [first, second, after === 'True'];
  });
  assert.deepEqual(answered, cases);
});
