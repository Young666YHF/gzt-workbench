import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { main } from '../../src/server/main.js';
import { start } from '../../src/server/start.js';
import { fixture } from '../helpers.js';
import { writeProcessConfig } from '../helpers/live.js';

// The workbench normally runs without a visible console, so whatever stops it
// from starting has to be in logs/app.log, not only on screen.

/** A project root whose log is empty when the test begins, so every line in it afterwards is this run's. */
function freshRoot(name) {
  const root = fixture(name);
  mkdirSync(path.join(root, 'logs'), { recursive: true });
  writeFileSync(path.join(root, 'logs', 'app.log'), '');
  return root;
}

const logLines = (root) => readFileSync(path.join(root, 'logs', 'app.log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const quiet = () => {};

test('a runtime that cannot run the workbench is reported in the log', async () => {
  const root = freshRoot('start-unsupported');
  assert.equal(await start({ rootDir: root, version: 'v18.20.4', report: quiet }), 1);
  const lines = logLines(root);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].msg, 'startup failed');
  assert.equal(lines[0].level, 'error');
  assert.match(lines[0].error, /Node 22\.x/);
});

test('code that fails to load is reported in the log', async () => {
  const root = freshRoot('start-broken');
  const loadMain = async () => {
    throw new SyntaxError('Unexpected token }');
  };
  assert.equal(await start({ rootDir: root, loadMain, report: quiet }), 1);
  const lines = logLines(root);
  assert.equal(lines.at(-1).msg, 'startup failed');
  assert.match(lines.at(-1).error, /Unexpected token/);
});

test('a configuration that cannot be read is reported in the log before the log is even open', async () => {
  const root = freshRoot('start-bad-config');
  mkdirSync(path.join(root, 'config'), { recursive: true });
  writeFileSync(path.join(root, 'config', 'app.json'), '{ not json');
  // The same reason is also said on the console; the test output does not need it.
  const said = console.error;
  console.error = () => {};
  try {
    assert.equal(await main({ rootDir: root }), 1);
  } finally {
    console.error = said;
  }
  const lines = logLines(root);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].msg, 'startup failed');
});

test('a port that is taken makes start-up fail with exit code 1, and the log says why', async (t) => {
  const blocker = createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => blocker.close());
  const root = freshRoot('start-port-taken');
  // Both archives under the fixture, as in every test: though this start cannot get as far as a sync, nothing here points at the owner's.
  writeProcessConfig(root, {}, blocker.address().port);
  assert.equal(await main({ rootDir: root }), 1);
  const lines = logLines(root);
  assert.equal(lines.at(-1).msg, 'startup failed');
  assert.match(lines.at(-1).error, /EADDRINUSE/);
});

test('an empty or damaged database file stops the start with exit code 1, and the log says which it is', async (t) => {
  // A port that is taken, so that a start that wrongly gets past the database never runs.
  const blocker = createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => blocker.close());
  const said = console.error;
  console.error = () => {};
  try {
    const cases = [
      ['start-db-empty', Buffer.alloc(0), /database file is empty/],
      ['start-db-noise', Buffer.from('this is not a sqlite database. '.repeat(300)), /database file is damaged/],
    ];
    for (const [name, content, words] of cases) {
      const root = freshRoot(name);
      writeProcessConfig(root, {}, blocker.address().port);
      mkdirSync(path.join(root, 'data'), { recursive: true });
      writeFileSync(path.join(root, 'data', 'gzt.db'), content);
      assert.equal(await main({ rootDir: root }), 1, name);
      const lines = logLines(root);
      assert.equal(lines.at(-1).msg, 'startup failed', name);
      assert.match(lines.at(-1).error, words);
      // The file is not written to: what it still holds can be looked at or restored.
      assert.deepEqual(readFileSync(path.join(root, 'data', 'gzt.db')), Buffer.from(content), name);
    }
  } finally {
    console.error = said;
  }
});
