// The watchdog rehearsed as it is written, against a stand-in on another port: see test/helpers/watchdog.js for
// how, and launch.test.js for the numbers it is pinned to.

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fixture, putAside } from '../helpers.js';
import { onFreePort } from '../helpers/live.js';
import { listening, notedPid, runWatchdog, standIn, systemBook, watchdogFor } from '../helpers/watchdog.js';

test(
  'a workbench that listens but does not answer is left alone at one check and stopped only when it does not answer at the next',
  // Seven to thirty seconds for a start of PowerShell, twice over here, on a machine that is short of memory.
  { timeout: 240000 },
  async () => {
  const root = fixture('watchdog-unanswered');
  putAside(root);
  putAside(path.join(root, 'logs'));
  await onFreePort('watchdog-unanswered', async (config) => {
    const file = watchdogFor(config.port, root);
    const log = path.join(root, 'logs', 'watchdog.log');
    const state = path.join(root, 'logs', 'watchdog-state.json');
    const unfit = standIn(config.port, true);
    const gone = once(unfit, 'exit');
    try {
      await listening(unfit, config.port);
      const book = systemBook(root, unfit.pid);
      // At one check: a failure, written down, and the workbench left running.
      assert.equal(runWatchdog(file, book, root).status, 1);
      assert.equal(unfit.exitCode, null, 'left running after one check');
      assert.match(readFileSync(log, 'utf8'), /listens on \d+ but does not answer.*left alone/);
      assert.equal(notedPid(state), unfit.pid, 'and written down');
      // At the next: stopped, and the note is over.
      assert.equal(runWatchdog(file, book, root).status, 1);
      await gone;
      assert.match(readFileSync(log, 'utf8'), /does not answer.*stopping it/);
      assert.equal(notedPid(state), undefined);
    } finally {
      if (unfit.exitCode === null) unfit.kill();
    }
  });
});
