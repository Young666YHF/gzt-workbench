import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { openDatabase, migrate } from '../../src/db/index.js';
import { createWecomSync, spawnWecomWorker } from '../../src/sync/wecom/runner.js';
import { createQmxSync } from '../../src/sync/qmx/runner.js';
import { readSyncState, writeSyncState } from '../../src/sync/store.js';
import { fixture, freshDbFile, migrated } from '../helpers.js';

const PATHS = { dbPath: 'D:/somewhere/data/gzt.db', archivePath: 'D:/somewhere/archive/wxwork_chat_archive.db' };
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Timers a test fires by hand. */
function manualTimers() {
  let next = 0;
  const armed = new Map();
  return {
    setTimer(fn, ms) {
      next += 1;
      armed.set(next, { fn, ms });
      return next;
    },
    clearTimer(id) {
      armed.delete(id);
    },
    /** The one timer that is armed: its id and its milliseconds. */
    only() {
      if (armed.size !== 1) throw new Error(`${armed.size} timers are armed where one was expected`);
      const [id, timer] = [...armed][0];
      return { id, ms: timer.ms, fire: () => { armed.delete(id); timer.fn(); } };
    },
    count: () => armed.size,
  };
}

/** Threads a test commands by hand, in the place of real ones. */
function fakeThreads() {
  const spawned = [];
  /** Set to an error to make the next start of a thread throw it. */
  const threads = { failNext: null };
  const spawn = (data) => {
    if (threads.failNext !== null) {
      const err = threads.failNext;
      threads.failNext = null;
      throw err;
    }
    const handlers = new Map();
    const thread = {
      data,
      terminated: false,
      on(event, fn) {
        handlers.set(event, [...(handlers.get(event) ?? []), fn]);
        return thread;
      },
      say(message) {
        for (const fn of handlers.get('message') ?? []) fn(message);
      },
      crash(err) {
        for (const fn of handlers.get('error') ?? []) fn(err);
      },
      exit(code) {
        for (const fn of handlers.get('exit') ?? []) fn(code);
      },
      terminate() {
        thread.terminated = true;
        thread.exit(1);
      },
    };
    spawned.push(thread);
    return thread;
  };
  return Object.assign(threads, { spawned, spawn });
}

/** A sync on a database of its own, or on one given. */
function make(t, extra = {}, given) {
  const db = given ?? migrated();
  if (given === undefined) t.after(() => db.close());
  const timers = manualTimers();
  const threads = fakeThreads();
  const audits = [];
  const warnings = [];
  const sync = createWecomSync({
    db,
    ...PATHS,
    now: () => 1796300000000,
    audit: (action, detail) => audits.push([action, detail]),
    logger: { info() {}, warn: (msg, fields) => warnings.push({ msg, ...fields }), error() {} },
    spawn: threads.spawn,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    ...extra,
  });
  return { sync, db, timers, threads, audits, warnings, state: () => readSyncState(db, 'wecom') };
}

test('each run is told to the listener once when it ends, with the conversations it wrote to', async (t) => {
  const told = [];
  // With the state on record at the moment of the telling.
  const w = make(t, { onEnd: (outcome) => told.push({ outcome, stateWhenTold: w.state().status }) });
  const first = w.sync.start();
  assert.equal(told.length, 0, 'not before it ends');
  w.threads.spawned[0].say({ type: 'done', written: 3, lateScanned: 0, caughtUp: true, conversations: [7, 8] });
  assert.equal((await first).status, 'ok');
  // Told after the state is on record: what the page is shown follows what is written down.
  assert.deepEqual(told, [{ outcome: { status: 'ok', how: 'done', written: 3, lateScanned: 0, caughtUp: true, conversations: [7, 8] }, stateWhenTold: 'ok' }]);

  // What the thread says of the conversations is passed on only as it is usable.
  const many = Array.from({ length: 101 }, (_, i) => i + 1);
  w.timers.only().fire();
  w.threads.spawned[1].say({ type: 'done', written: 2, conversations: [5, 'seven', -1, 1.5, null, {}, NaN, 5, ...many] });
  await tick();
  // Said first, the 5 is kept first; said again it is dropped; the cut falls after a hundred, so the list ends at 100.
  assert.deepEqual(
    told[1].outcome.conversations,
    [5, 1, 2, 3, 4, ...Array.from({ length: 95 }, (_, i) => i + 6)],
    'whole numbers, each once, at most a hundred',
  );

  w.timers.only().fire();
  w.threads.spawned[2].say({ type: 'failed', conversations: [9], error: 'database is locked' });
  await tick();
  // A run that failed wrote to nothing as far as anyone knows.
  assert.deepEqual(told[2], { outcome: { status: 'error', how: 'failed', conversations: [], error: 'database is locked' }, stateWhenTold: 'error' });

  w.timers.only().fire();
  w.threads.spawned[3].exit(1);
  await tick();
  assert.equal(told[3].outcome.how, 'exited');
  assert.deepEqual(told[3].outcome.conversations, []);

  w.timers.only().fire();
  await w.sync.stop();
  assert.equal(told.length, 5);
  assert.equal(told[4].outcome.status, 'stopped');
  assert.deepEqual(told[4].outcome.conversations, []);
  // And no more: stopped means stopped.
  await tick();
  assert.equal(told.length, 5);
});

test('a listener that throws costs a line in the log and nothing else', async (t) => {
  const w = make(t, {
    onEnd: () => {
      throw new Error('the hub is gone "private words"');
    },
  });
  const first = w.sync.start();
  w.threads.spawned[0].say({ type: 'done' });
  assert.equal((await first).status, 'ok');
  assert.equal(w.state().status, 'ok', 'the state is written down all the same');
  assert.deepEqual(
    w.warnings.map((entry) => entry.msg),
    ['wecom sync could not be told that a run ended'],
  );
  assert.equal(w.warnings[0].error, 'the hub is gone ""', 'what the log would keep of it');
  // The next run is none the worse for it.
  w.timers.only().fire();
  w.threads.spawned[1].say({ type: 'done' });
  await tick();
  assert.equal(w.state().status, 'ok');
  w.sync.stop();
});

test('a run that cannot be written down as begun is told too, and audited as a failure', async (t) => {
  const real = migrated();
  t.after(() => real.close());
  // The database answers, until it does not: closed under the workbench between one run and the next.
  let gone = false;
  const db = new Proxy(real, {
    get(target, prop) {
      if (prop === 'prepare') return (sql) => {
        if (gone) throw new Error('database is not open "private words"');
        return target.prepare(sql);
      };
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const told = [];
  const audits = [];
  const threads = fakeThreads();
  const sync = createWecomSync({
    db,
    ...PATHS,
    onEnd: (outcome) => told.push(outcome),
    audit: (action, detail) => audits.push([action, detail]),
    logger: { info() {}, warn() {}, error() {} },
    spawn: threads.spawn,
    setTimer: () => 0,
    clearTimer: () => {},
  });
  gone = true;
  const outcome = await sync.start();
  assert.equal(outcome.how, 'not started');
  assert.equal(outcome.error, 'database is not open ""', 'what the log would keep of it');
  assert.deepEqual(told, [outcome], 'told once');
  assert.equal(threads.spawned.length, 0, 'no thread is started for it');
  assert.deepEqual(audits, [['sync.error', 'wecom database is not open ""']]);
});

test('started, it runs at once; a run that ends well leaves the state ok, and the next run is set a minute later', async (t) => {
  const w = make(t);
  const first = w.sync.start();
  assert.equal(w.threads.spawned.length, 1);
  assert.deepEqual(w.threads.spawned[0].data, { ...PATHS, latePollMs: 300000, busyTimeoutMs: 15000, codeStamp: w.threads.spawned[0].data.codeStamp });
  // The stamp of the program files the main thread started with.
  assert.match(w.threads.spawned[0].data.codeStamp, /store\.js=\d+:\d+/);
  assert.equal(w.state().status, 'running');
  // While the thread works, the only timer is the one that ends a run that does not finish.
  assert.equal(w.timers.only().ms, 600000);
  w.threads.spawned[0].say({ type: 'done', written: 227379, lateScanned: 0, caughtUp: true });
  assert.equal((await first).status, 'ok');
  assert.equal(w.state().status, 'ok');
  assert.ok(w.state().lastOkAt > 0 && w.state().lastRunAt === w.state().lastOkAt);
  assert.equal(w.state().lastError, '');
  assert.deepEqual(w.audits, [], 'a run that ends well is not audited until one ended badly');
  const poll = w.timers.only();
  assert.equal(poll.ms, 60000);
  poll.fire();
  assert.equal(w.threads.spawned.length, 2);
  w.threads.spawned[1].say({ type: 'done' });
  await tick();
  assert.equal(w.state().status, 'ok');
  assert.equal(w.timers.count(), 1);
  w.sync.stop();
});

test('a run that fails is said once in the audit and in the state, and not again while it lasts; its end is said once too', async (t) => {
  const w = make(t);
  const first = w.sync.start();
  w.threads.spawned[0].say({ type: 'failed', error: 'database is locked' });
  assert.equal((await first).status, 'error');
  assert.equal(w.state().status, 'error');
  assert.equal(w.state().lastError, 'database is locked');
  assert.deepEqual(w.audits, [['sync.error', 'wecom database is locked']]);
  assert.equal(w.warnings.length, 1);
  // The next run fails the same way: nothing is written again.
  w.timers.only().fire();
  w.threads.spawned[1].say({ type: 'failed', error: 'database is locked' });
  await tick();
  assert.equal(w.audits.length, 1);
  assert.equal(w.warnings.length, 1);
  // And then it ends well: that is said once.
  w.timers.only().fire();
  w.threads.spawned[2].say({ type: 'done' });
  await tick();
  assert.equal(w.state().status, 'ok');
  assert.equal(w.state().lastError, '');
  assert.deepEqual(w.audits, [
    ['sync.error', 'wecom database is locked'],
    ['sync.ok', 'wecom'],
  ]);
  w.sync.stop();
});

test('a run that does not end in time is ended, and said so', async (t) => {
  const w = make(t);
  const first = w.sync.start();
  w.timers.only().fire();
  assert.equal((await first).how, 'timeout');
  assert.equal(w.threads.spawned[0].terminated, true);
  assert.equal(w.state().status, 'error');
  assert.match(w.state().lastError, /did not end within 600 seconds/);
  assert.deepEqual(w.audits, [['sync.error', 'wecom stopped: the run did not end within 600 seconds']]);
  w.sync.stop();
});

test('a thread that dies without a word, or ends before it is done, is a failure', async (t) => {
  const crashed = make(t);
  const first = crashed.sync.start();
  crashed.threads.spawned[0].crash(new Error('boom "private words"'));
  assert.equal((await first).how, 'crashed');
  // What is kept of the error is what the log would keep.
  assert.equal(crashed.state().lastError, 'boom ""');
  crashed.sync.stop();

  const gone = make(t);
  const second = gone.sync.start();
  gone.threads.spawned[0].exit(1);
  assert.equal((await second).how, 'exited');
  assert.equal(gone.state().status, 'error');
  assert.match(gone.state().lastError, /code 1/);
  gone.sync.stop();

  // A thread that ends as it should, after it said it was done, is no failure.
  const quiet = make(t);
  const third = quiet.sync.start();
  quiet.threads.spawned[0].say({ type: 'done' });
  quiet.threads.spawned[0].exit(0);
  assert.equal((await third).status, 'ok');
  assert.equal(quiet.state().status, 'ok');
  quiet.sync.stop();
});

test('a thread that cannot be started is a failure, not a crash', async (t) => {
  const w = make(t);
  w.threads.failNext = new Error('no threads today');
  const outcome = await w.sync.start();
  assert.equal(outcome.how, 'not started');
  assert.equal(w.state().status, 'error');
  assert.equal(w.state().lastError, 'no threads today');
  assert.deepEqual(w.audits, [['sync.error', 'wecom no threads today']]);
});

test('stopped, nothing runs again, and the thread at work is ended', async (t) => {
  const w = make(t);
  const first = w.sync.start();
  const stopped = w.sync.stop();
  assert.equal((await stopped).status, 'stopped');
  assert.equal(w.threads.spawned[0].terminated, true);
  assert.equal((await first).status, 'stopped');
  assert.equal(w.state().status, 'stopped');
  assert.deepEqual(w.audits, [], 'stopping is not a failure');
  assert.equal(w.timers.count(), 0);
  w.sync.stop();
  assert.equal(await w.sync.runNow(), null);
});

test('runNow runs a sync when asked, and does nothing while one is going on', async (t) => {
  const w = make(t);
  const first = w.sync.start();
  assert.equal(await w.sync.runNow(), null);
  assert.equal(w.threads.spawned.length, 1);
  w.threads.spawned[0].say({ type: 'done' });
  await first;
  const again = w.sync.runNow();
  assert.equal(w.threads.spawned.length, 2);
  w.threads.spawned[1].say({ type: 'done' });
  assert.equal((await again).status, 'ok');
  w.sync.stop();
});

test('the good-bye of a thread whose run is over does not end the next run', async (t) => {
  const w = make(t);
  const first = w.sync.start();
  w.threads.spawned[0].say({ type: 'done' });
  await first;
  w.timers.only().fire();
  assert.equal(w.threads.spawned.length, 2);
  // Heard after the next thread began: it is the first one going away, not the second one.
  w.threads.spawned[0].exit(0);
  assert.equal(w.state().status, 'running');
  assert.equal(w.threads.spawned[1].terminated, false);
  assert.deepEqual(w.audits, []);
  w.threads.spawned[1].say({ type: 'done' });
  await tick();
  assert.equal(w.state().status, 'ok');
  w.sync.stop();
});

test('an audit that throws does not have the failure said again with every run', async (t) => {
  const db = migrated();
  t.after(() => db.close());
  let triedToSay = 0;
  const threads = fakeThreads();
  const timers = manualTimers();
  const sync = createWecomSync({
    db,
    ...PATHS,
    audit: () => {
      triedToSay += 1;
      throw new Error('the audit folder is gone');
    },
    logger: { info() {}, warn() {}, error() {} },
    spawn: threads.spawn,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  const first = sync.start();
  threads.spawned[0].say({ type: 'failed', error: 'database is locked' });
  assert.equal((await first).status, 'error');
  assert.equal(readSyncState(db, 'wecom').status, 'error', 'the state is written down all the same');
  timers.only().fire();
  threads.spawned[1].say({ type: 'failed', error: 'database is locked' });
  await tick();
  assert.equal(triedToSay, 1);
  // And that it is over is tried once.
  timers.only().fire();
  threads.spawned[2].say({ type: 'done' });
  await tick();
  assert.equal(triedToSay, 2);
  assert.equal(readSyncState(db, 'wecom').status, 'ok');
  sync.stop();
});

test('after a restart, the end of a failure that was written down before is said once', async (t) => {
  const db = migrated();
  t.after(() => db.close());
  // The workbench was stopped while the channel failed; the state it left says so.
  writeSyncState(db, 'wecom', { status: 'error', lastError: 'database is locked' });
  const threads = fakeThreads();
  const timers = manualTimers();
  const audits = [];
  const sync = createWecomSync({ db, ...PATHS, audit: (action, detail) => audits.push([action, detail]), logger: { info() {}, warn() {}, error() {} }, spawn: threads.spawn, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  const first = sync.start();
  threads.spawned[0].say({ type: 'done' });
  await first;
  assert.deepEqual(audits, [['sync.ok', 'wecom']]);
  // And a failure that is still there after the restart is not said a second time in the audit. In the log it is said
  // once for this process, so that whoever reads the log finds the reason near the start: not one a minute.
  const lasting = migrated();
  t.after(() => lasting.close());
  writeSyncState(lasting, 'wecom', { status: 'error', lastError: 'database is locked' });
  const others = fakeThreads();
  const otherTimers = manualTimers();
  const saidAgain = [];
  const warnings = [];
  const second = createWecomSync({ db: lasting, ...PATHS, audit: (action, detail) => saidAgain.push(action), logger: { info() {}, warn: (msg, fields) => warnings.push({ msg, ...fields }), error() {} }, spawn: others.spawn, setTimer: otherTimers.setTimer, clearTimer: otherTimers.clearTimer });
  const run = second.start();
  others.spawned[0].say({ type: 'failed', error: 'database is locked' });
  await run;
  assert.deepEqual(saidAgain, []);
  assert.equal(readSyncState(lasting, 'wecom').status, 'error');
  assert.deepEqual(warnings, [{ msg: 'wecom sync failed', how: 'failed', error: 'database is locked' }]);
  otherTimers.only().fire();
  others.spawned[1].say({ type: 'failed', error: 'database is locked' });
  await tick();
  assert.equal(warnings.length, 1);
  second.stop();
  sync.stop();
});

/**
 * A database that notes, for every write of the sync's state, whether the
 * current thread had been ended by then: a run's thread must be gone before
 * anything is written for the run.
 */
function watchingWrites(real, threads) {
  const threadEndedAt = [];
  const db = new Proxy(real, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql) => {
          const statement = target.prepare(sql);
          if (!/INSERT INTO sync_state/.test(sql)) return statement;
          return {
            run: (...args) => {
              threadEndedAt.push(threads.spawned.at(-1)?.terminated === true);
              return statement.run(...args);
            },
          };
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { db, threadEndedAt };
}

const quiet = { info() {}, warn() {}, error() {} };

test('a run that does not end in time has its thread ended first; only then is its end written down', async (t) => {
  const real = migrated();
  t.after(() => real.close());
  const threads = fakeThreads();
  const timers = manualTimers();
  const watched = watchingWrites(real, threads);
  const sync = createWecomSync({ db: watched.db, ...PATHS, logger: quiet, spawn: threads.spawn, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  const first = sync.start();
  timers.only().fire();
  // While the thread is being ended, the run is still the current one: no other begins.
  assert.equal(await sync.runNow(), null, 'no other run begins while the thread is being ended');
  assert.equal((await first).how, 'timeout');
  assert.equal(threads.spawned[0].terminated, true);
  assert.equal(readSyncState(real, 'wecom').status, 'error');
  assert.ok(watched.threadEndedAt.length >= 1, 'the end of the run was written down');
  // The first write is the "running" of the run itself, made while its thread was not there yet.
  assert.deepEqual(watched.threadEndedAt.slice(1), [true], 'written once the thread was ended, and not before');
  sync.stop();
});

test('stopped, the thread is ended first: the state says so once the promise of stop is kept', async (t) => {
  const real = migrated();
  t.after(() => real.close());
  const threads = fakeThreads();
  const timers = manualTimers();
  const watched = watchingWrites(real, threads);
  const sync = createWecomSync({ db: watched.db, ...PATHS, logger: quiet, spawn: threads.spawn, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  const first = sync.start();
  const stopped = sync.stop();
  assert.equal(readSyncState(real, 'wecom').status, 'running', 'not before the thread is gone');
  assert.equal(await sync.runNow(), null, 'and no other run begins meanwhile');
  await stopped;
  assert.equal(threads.spawned[0].terminated, true);
  assert.equal(readSyncState(real, 'wecom').status, 'stopped');
  assert.equal((await first).status, 'stopped');
  assert.deepEqual(watched.threadEndedAt.slice(1), [true]);
  // Stopped is stopped.
  assert.equal(await sync.stop(), undefined);
});

test('stopped while the channel fails, the failure stays on record, and the next process does not audit it a second time', async (t) => {
  const db = migrated();
  t.after(() => db.close());
  const first = make(t, {}, db);
  const run = first.sync.start();
  first.threads.spawned[0].say({ type: 'failed', error: 'database is locked' });
  await run;
  assert.equal(readSyncState(db, 'wecom').status, 'error');
  // The workbench is stopped while the next run is going on: the status says stopped then, and the error stays.
  first.timers.only().fire();
  await first.sync.stop();
  assert.equal(readSyncState(db, 'wecom').status, 'stopped');
  assert.equal(readSyncState(db, 'wecom').lastError, 'database is locked');

  // A new process on the same database, and the failure is still there.
  const second = make(t, {}, db);
  const again = second.sync.start();
  second.threads.spawned[0].say({ type: 'failed', error: 'database is locked' });
  await again;
  assert.deepEqual(second.audits, [], 'a failure that never ended is not said again');
  // And that it is over is said once.
  second.timers.only().fire();
  second.threads.spawned[1].say({ type: 'done' });
  await tick();
  assert.deepEqual(second.audits, [['sync.ok', 'wecom']]);
  await second.sync.stop();
});

test('a thread that keeps the database to itself is ended before the stop writes anything, so the stop does not wait on it', { timeout: 30000 }, async (t) => {
  const dir = fixture('sync-runner-hold');
  const file = freshDbFile(path.join(dir, 'gzt.db'));
  const db = openDatabase(file);
  migrate(db);
  // A thread of the workbench's own that takes the database and keeps it, as a run stuck in a long transaction would.
  const holder = path.join(dir, 'hold.js');
  writeFileSync(
    holder,
    [
      "import { DatabaseSync } from 'node:sqlite';",
      "import { parentPort, workerData } from 'node:worker_threads';",
      'const db = new DatabaseSync(workerData.dbPath);',
      "db.exec('BEGIN IMMEDIATE');",
      "db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('hold', '1');",
      "parentPort.postMessage({ type: 'holding' });",
      'setInterval(() => {}, 1000);',
    ].join('\n'),
  );
  let thread = null;
  const sync = createWecomSync({
    db,
    dbPath: file,
    archivePath: path.join(dir, 'nowhere.db'),
    logger: quiet,
    spawn: (data) => {
      thread = new Worker(new URL(`file:///${holder.replace(/\\/g, '/')}`), { workerData: data });
      return thread;
    },
    setTimer: () => 0,
    clearTimer: () => {},
  });
  const first = sync.start();
  await new Promise((resolve, reject) => {
    thread.once('message', resolve);
    thread.once('exit', () => reject(new Error('the thread ended before it took the database')));
  });
  const beganAt = Date.now();
  await sync.stop();
  // Not the fifteen seconds of the busy timeout, after which the write would have failed and left the run "running" for ever.
  assert.ok(Date.now() - beganAt < 5000, `the stop took ${Date.now() - beganAt} milliseconds`);
  assert.equal(sync.state().status, 'stopped');
  assert.equal((await first).status, 'stopped');
  db.close();
});

test('stopped while the thread of a run is already being ended, the stop waits for that end: nothing is written under the thread, and how the run ended is said', async (t) => {
  const real = migrated();
  t.after(() => real.close());
  const threads = fakeThreads();
  const timers = manualTimers();
  const audits = [];
  const warnings = [];
  /** What is to bring the thread back: asked for its end, it goes when the test says so. */
  const waiting = [];
  const sync = createWecomSync({
    db: real,
    ...PATHS,
    audit: (action, detail) => audits.push([action, detail]),
    logger: { ...quiet, warn: (msg, fields) => warnings.push({ msg, ...fields }) },
    // A thread that takes a moment to go, as a real one does.
    spawn: (data) => {
      const thread = threads.spawn(data);
      thread.terminate = () =>
        new Promise((resolve) => {
          thread.terminated = true;
          waiting.push(() => {
            thread.exit(1);
            resolve();
          });
        });
      return thread;
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  const first = sync.start();
  // The run's time is up: its thread is being ended. And before it is gone the workbench is stopped, and stopped again.
  timers.only().fire();
  let kept = false;
  const stopped = sync.stop().then((outcome) => {
    kept = true;
    return outcome;
  });
  const again = sync.stop();
  await tick();
  await tick();
  assert.equal(kept, false, 'the promise of the stop is not kept while the thread is still going');
  assert.equal(readSyncState(real, 'wecom').status, 'running', 'and nothing is written for the run before the thread is gone');
  assert.equal(await sync.runNow(), null, 'nor does another run begin');
  for (const letItGo of waiting.splice(0)) letItGo();
  const outcome = await stopped;
  assert.equal(await again, outcome, 'both stops are kept by the one end');
  assert.equal(outcome.how, 'timeout');
  assert.equal((await first).how, 'timeout');
  // The run had already ended by its time: that is what is written down and said, once.
  assert.equal(readSyncState(real, 'wecom').status, 'error');
  assert.equal(readSyncState(real, 'wecom').lastError, 'stopped: the run did not end within 600 seconds');
  assert.deepEqual(audits, [['sync.error', 'wecom stopped: the run did not end within 600 seconds']]);
  assert.deepEqual(warnings, [{ msg: 'wecom sync failed', how: 'timeout', error: 'stopped: the run did not end within 600 seconds' }]);
});

test('killed while a run was going on under a failure on record, the next process does not say that failure a second time, and says once that it is over', async (t) => {
  const db = migrated();
  t.after(() => db.close());
  // The channel failed, and the workbench was killed while the next run was going on: the state it left says running, with the failure still under it.
  writeSyncState(db, 'wecom', { status: 'running', lastError: 'database is locked' });
  const w = make(t, {}, db);
  const run = w.sync.start();
  w.threads.spawned[0].say({ type: 'failed', error: 'database is locked' });
  await run;
  assert.deepEqual(w.audits, [], 'a failure that never ended is not said again');
  // And that it is over is said once.
  w.timers.only().fire();
  w.threads.spawned[1].say({ type: 'done' });
  await tick();
  assert.deepEqual(w.audits, [['sync.ok', 'wecom']]);
  await w.sync.stop();
});

test('the thread of a run is given a heap of its own, of 96 MB beside the 192 MB of the main thread', { timeout: 30000 }, async () => {
  const worker = spawnWecomWorker({ dbPath: path.join(fixture('sync-runner-heap'), 'nowhere.db'), archivePath: path.join(fixture('sync-runner-heap'), 'nowhere-archive.db') });
  // What the thread is told before it starts, not what it does with it.
  const limits = worker.resourceLimits;
  await worker.terminate();
  assert.deepEqual({ ...limits }, { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: -1, codeRangeSizeMb: -1, stackSizeMb: 4 });
});

test('the sync of QMX hands its thread the archive, the database, the intervals and the stamp, and speaks and audits in its own name', async (t) => {
  const db = migrated();
  t.after(() => db.close());
  const timers = manualTimers();
  const threads = fakeThreads();
  const audits = [];
  const warnings = [];
  const paths = { dbPath: 'D:/somewhere/data/gzt.db', archivePath: 'D:/somewhere/archive/zdxlz_chat_archive.db' };
  const sync = createQmxSync({
    db,
    ...paths,
    latePollMs: 120000,
    now: () => 1796300000000,
    audit: (action, detail) => audits.push([action, detail]),
    logger: { info() {}, warn: (msg, fields) => warnings.push({ msg, ...fields }), error() {} },
    spawn: threads.spawn,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  const first = sync.start();
  const data = threads.spawned[0].data;
  assert.deepEqual({ ...data, codeStamp: 'a stamp' }, { ...paths, latePollMs: 120000, busyTimeoutMs: 15000, codeStamp: 'a stamp' });
  // The stamp is of the files of this channel's thread, taken from its own folder.
  assert.match(data.codeStamp, /^worker\.js=\d+:\d+\|sync\.js=/);
  assert.match(data.codeStamp, /\.\.\/store\.js=\d+:\d+/);
  assert.equal(sync.state().channel, 'qmx');
  assert.equal(sync.state().status, 'running');
  assert.equal(readSyncState(db, 'wecom').status, 'idle', 'nothing is written of the other channel');
  threads.spawned[0].say({ type: 'failed', error: 'the QMX archive is not at D:/somewhere/archive/zdxlz_chat_archive.db' });
  assert.equal((await first).status, 'error');
  assert.deepEqual(audits, [['sync.error', 'qmx the QMX archive is not at D:/somewhere/archive/zdxlz_chat_archive.db']]);
  assert.deepEqual(warnings.map((one) => [one.msg, one.how]), [['qmx sync failed', 'failed']]);
  // The run is asked for again a minute after it ended.
  assert.equal(timers.only().ms, 60000);
  timers.only().fire();
  threads.spawned[1].say({ type: 'done', written: 3, lateScanned: 0, caughtUp: true, conversations: [9] });
  await tick();
  assert.equal(sync.state().status, 'ok');
  assert.deepEqual(audits.at(-1), ['sync.ok', 'qmx'], 'that it is over is said once, in its own name');
});

test('what only the mail\'s thread says of its round is passed on only when it says it: the copies whose read state changed, and the originals the server would not give', async (t) => {
  const told = [];
  const w = make(t, { onEnd: (outcome) => told.push(outcome) });
  const first = w.sync.start();
  w.threads.spawned[0].say({ type: 'done', written: 0, lateScanned: 0, caughtUp: true, conversations: [] });
  assert.equal((await first).status, 'ok');
  // Said nothing of either: nothing is passed on, and no "none" is made up for it.
  assert.deepEqual(told[0], { status: 'ok', how: 'done', written: 0, lateScanned: 0, caughtUp: true, conversations: [] });

  w.timers.only().fire();
  w.threads.spawned[1].say({ type: 'done', written: 0, lateScanned: 0, caughtUp: true, restated: 0, originals: 0, conversations: [] });
  await tick();
  assert.deepEqual([told[1].restated, told[1].originals, 'refused' in told[1]], [0, 0, false], 'a round that changed nothing says so, and says nothing of originals it was not refused');

  w.timers.only().fire();
  w.threads.spawned[2].say({ type: 'done', written: 1, lateScanned: 0, caughtUp: true, restated: 3, originals: 1, refusedMessages: [412, 415, 'seven', 0, -1, 1.5, null, 412], conversations: [7] });
  await tick();
  // Whole numbers, each once; how many, and which (at most twenty, for one line of the log).
  assert.deepEqual([told[2].restated, told[2].originals, told[2].refused, told[2].refusedMessages], [3, 1, 2, [412, 415]], 'an original becoming available crosses the runner too');

  // And more than a line of the log names, more too than the hundred a list of conversations is cut to: the count is of all, the names of the first twenty.
  const many = Array.from({ length: 150 }, (_, i) => 500 + i);
  w.timers.only().fire();
  w.threads.spawned[3].say({ type: 'done', written: 0, conversations: [], refusedMessages: many });
  await tick();
  assert.deepEqual([told[3].refused, told[3].refusedMessages.length, told[3].refusedMessages[0], told[3].refusedMessages.at(-1)], [150, 20, 500, 519], 'a server that refuses every original is not said to have refused a hundred');

  // What is not a number is none, and what is not said is not made up.
  w.timers.only().fire();
  w.threads.spawned[4].say({ type: 'done', conversations: [], restated: 'many', refusedMessages: 'none' });
  await tick();
  assert.deepEqual([told[4].restated, 'refused' in told[4]], [0, false]);

  // A round that failed after it changed what is read: the failure carries the change, for the pages to be told of it all the same.
  w.timers.only().fire();
  w.threads.spawned[5].say({ type: 'failed', conversations: [], error: 'mailbox connection failed', restated: 2 });
  await tick();
  assert.deepEqual(told[5], { status: 'error', how: 'failed', conversations: [], error: 'mailbox connection failed', restated: 2 });
  w.timers.only().fire();
  w.threads.spawned[6].say({ type: 'failed', conversations: [], error: 'mailbox connection failed' });
  await tick();
  assert.deepEqual(told[6], { status: 'error', how: 'failed', conversations: [], error: 'mailbox connection failed' });

  w.timers.only().fire();
  await w.sync.stop();
});
