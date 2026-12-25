// The watchdog rehearsed as it is written, against a stand-in on another port: what keeps a workbench from being
// stopped. See test/helpers/watchdog.js for how, and launch.test.js for the numbers it is pinned to.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fixture, putAside } from '../helpers.js';
import { freePort, onFreePort } from '../helpers/live.js';
import { listening, notedPid, runWatchdog, standIn, systemBook, watchdogFor } from '../helpers/watchdog.js';

test('a healthy answer ends the note of a workbench that did not answer, and it is not stopped at the next check', { timeout: 120000 }, async () => {
  const root = fixture('watchdog-recovered');
  putAside(root);
  putAside(path.join(root, 'logs'));
  await onFreePort('watchdog-recovered', async (config) => {
    mkdirSync(path.join(root, 'logs'), { recursive: true });
    const state = path.join(root, 'logs', 'watchdog-state.json');
    writeFileSync(state, JSON.stringify({ unansweredPid: 4242 }));
    const file = watchdogFor(config.port, root);
    const sound = standIn(config.port, false);
    try {
      await listening(sound, config.port);
      assert.equal(runWatchdog(file, systemBook(root, sound.pid), root).status, 0);
      assert.equal(sound.exitCode, null, 'a workbench that answers is never stopped');
      assert.equal(notedPid(state), undefined, 'and the note of it is over');
    } finally {
      sound.kill();
    }
  });
});

test('a workbench that answers late is not called unanswered: the question is asked three times', { timeout: 120000 }, async () => {
  const root = fixture('watchdog-late');
  putAside(root);
  putAside(path.join(root, 'logs'));
  await onFreePort('watchdog-late', async (config) => {
    const file = watchdogFor(config.port, root);
    const late = standIn(config.port, false, 2);
    try {
      await listening(late, config.port);
      assert.equal(runWatchdog(file, systemBook(root, late.pid), root).status, 0, 'the third ask is answered, and that is enough');
      assert.equal(late.exitCode, null);
      assert.equal(existsSync(path.join(root, 'logs', 'watchdog.log')), false, 'nothing is written about a workbench that answered');
    } finally {
      late.kill();
    }
  });
});

test('another program that owns the port is left alone and said', { timeout: 120000 }, async () => {
  const root = fixture('watchdog-foreign');
  putAside(root);
  putAside(path.join(root, 'logs'));
  await onFreePort('watchdog-foreign', async (config) => {
    const file = watchdogFor(config.port, root);
    const foreign = standIn(config.port, true);
    try {
      await listening(foreign, config.port);
      assert.equal(runWatchdog(file, systemBook(root, foreign.pid, { name: 'chrome.exe' }), root).status, 1);
      assert.equal(foreign.exitCode, null, 'not this project\'s process: never stopped');
      assert.match(readFileSync(path.join(root, 'logs', 'watchdog.log'), 'utf8'), /owned by 'chrome\.exe'.*not by gzt: leaving it alone/);
    } finally {
      foreign.kill();
    }
  });
});

// The port is the workbench's own setting (config\app.json, "port"), read where src\server\config.js reads it: the
// installer can put a workbench on another port (17800 taken, or a second root beside the first), and the watchdog has
// to ask wherever the workbench listens. 17800 is never asked here: the copy's own default is a port of the test's.
test('the watchdog asks on the port that config\\app.json names, and keeps its own default where the file says nothing usable', { timeout: 240000 }, async () => {
  const root = fixture('watchdog-config-port');
  putAside(root);
  putAside(path.join(root, 'logs'));
  putAside(path.join(root, 'config'));
  await onFreePort('watchdog-config-port', async (config) => {
    const log = path.join(root, 'logs', 'watchdog.log');
    // The copy's default is a port nothing listens on. A stand-in on the configured port answers wrongly, and the note
    // the watchdog then writes names the port it asked on: that port can only have come from the file.
    const asked = watchdogFor(await freePort(), root);
    const unfit = standIn(config.port, true);
    try {
      await listening(unfit, config.port);
      assert.equal(runWatchdog(asked, systemBook(root, unfit.pid), root).status, 1);
      assert.match(readFileSync(log, 'utf8'), new RegExp(`gzt \\(pid ${unfit.pid}\\) listens on ${config.port} but does not answer`, 'u'));
    } finally {
      unfit.kill();
    }
    // Whatever is the matter with the file, the default stands. Here it is the port of the stand-in (the copy was made
    // with it), and each file names another port or none at all: the stand-in is answered all the same.
    const defaulted = watchdogFor(config.port, root);
    const sound = standIn(config.port, false);
    try {
      await listening(sound, config.port);
      for (const text of ['{"port": 70000}', '{"port": "17800"}', '{"port": 0}', '{"port": -1}', '{"port": 17800.5}', '{"port": true}', '{ "port": ', '[]', '']) {
        writeFileSync(path.join(root, 'config', 'app.json'), text);
        assert.equal(runWatchdog(defaulted, systemBook(root, sound.pid), root).status, 0, `with a file that says ${JSON.stringify(text)}`);
      }
    } finally {
      sound.kill();
    }
  });
});
