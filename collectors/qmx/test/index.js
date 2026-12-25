// Entry for running the whole folder in one go:  node --test collectors/qmx/test
// (Node 22 does not expand a folder on its own; it loads this file instead.)
//
// Every test file runs in a process of its own, one after another: the files share nothing, and
// nothing overlaps that listens on a port or measures time. A file counts as passed only when
// it exits cleanly AND reports that it ran at least one test, so the folder can never pass by
// running nothing.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const here = import.meta.dirname;
// The outer runner marks this process as a test child. A child started with that mark would
// refuse to run a file of its own ("run() is being called recursively ... skipping"), so it is
// not handed on.
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith('NODE_TEST')) delete env[key];

const files = fs.readdirSync(here).filter((name) => name.endsWith('.test.js')).sort();
const summary = [];
let failed = 0;
for (const name of files) {
  const run = spawnSync(process.execPath, ['--test', path.join(here, name)], { encoding: 'utf8', env, maxBuffer: 256 * 1024 * 1024 });
  const out = run.stdout || '';
  if (out) process.stdout.write(out);
  if (run.stderr) process.stderr.write(run.stderr);
  const count = (/# tests (\d+)/.exec(out) || [])[1];
  const passing = !run.error && run.status === 0 && Number(count) > 0 && /# fail 0\r?$/m.test(out) && !/# cancelled [1-9]/.test(out);
  summary.push(name + ': ' + (count || 0) + ' tests' + (passing ? '' : ' FAILED'));
  if (!passing) failed++;
}
for (const line of summary) console.log('# qmx tests: ' + line);
console.log('# qmx tests: ' + files.length + ' file(s), ' + failed + ' failed');
if (files.length === 0 || failed) process.exitCode = 1;
