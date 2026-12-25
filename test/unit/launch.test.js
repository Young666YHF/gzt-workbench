import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// The spec caps the heap at 192 MB. The cap is a flag on the node command, not
// a setting the workbench reads, so it is written in the two places that start
// node: `npm start` and the watchdog. The two must agree, or the workbench
// would run under a different cap depending on how it was started.

/** Every `--max-old-space-size=<n>` flag in a command line, with its value. */
function heapCaps(command) {
  return [...command.matchAll(/--max-old-space-size=(\d+)/g)].map((match) => Number(match[1]));
}

test('the heap cap is 192 MB however the workbench is started', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.deepEqual(heapCaps(pkg.scripts.start), [192]);
  assert.deepEqual(heapCaps(readFileSync('scripts/ensure.ps1', 'utf8')), [192]);
});

// A start may have to wait for the database: up to the busy timeout at each of
// two steps, the read-only look and the switch to WAL mode. The watchdog waits
// longer after a start than both together, so that when it gives up the
// workbench has answered, or exited with the reason in logs\app.log. With a
// shorter wait it gave up first, said "did not answer", and sent the owner to
// wait instead of to that log.

/** The number named after `setting` in a file, undefined where there is none. */
function numberOf(source, setting) {
  const match = new RegExp(`${setting} = (\\d+);?`).exec(source);
  return match === null ? undefined : Number(match[1]);
}

test('the watchdog waits longer after a start than the workbench can wait for a locked database', () => {
  const busyTimeoutMs = numberOf(readFileSync('src/db/index.js', 'utf8'), 'const BUSY_TIMEOUT_MS');
  const startWaitSeconds = numberOf(readFileSync('scripts/ensure.ps1', 'utf8'), '\\$startWaitSeconds');
  assert.ok(startWaitSeconds * 1000 > 2 * busyTimeoutMs, `the watchdog waits ${startWaitSeconds} s, the workbench up to ${(2 * busyTimeoutMs) / 1000} s`);
});

// A machine that is short of memory answers late. On 2026-12-16 the workbench was stopped twice by one missed
// question (five seconds), once after three days of running, and each time the restart took longer than the watchdog
// waited (65 seconds the second time). So the question is asked more than once before the workbench is called
// unanswered, a workbench that listens but does not answer is stopped only when it does not answer at two checks in a
// row, and a start is given two minutes.

test('the watchdog asks three times before it calls the workbench unanswered, and gives a start two minutes', () => {
  const source = readFileSync('scripts/ensure.ps1', 'utf8');
  assert.equal(numberOf(source, '\\$healthTries'), 3);
  assert.equal(numberOf(source, '\\$healthPauseSeconds'), 3);
  assert.equal(numberOf(source, '\\$startWaitSeconds'), 120);
  // What it remembers between two checks is one file that is overwritten. Nothing is ever removed.
  assert.match(source, /watchdog-state\.json/);
  assert.doesNotMatch(source, /Remove-Item|Clear-Content|\.Delete\(|del /i);
});
