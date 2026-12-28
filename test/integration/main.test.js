import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { migrate, openDatabase } from '../../src/db/index.js';
import { REST_BASE_MS } from '../../src/ai/chain.js';
import { MOST_OUTPUT_TOKENS } from '../../src/todo/llm.js';
import { auditMaintenanceMode, main, scheduleUptimeExit, startServer } from '../../src/server/main.js';
import { createSession, hashToken } from '../../src/server/auth/session.js';
import { assertLoopbackBound } from '../../src/server/security.js';
import { listAudit } from '../../src/server/audit.js';
import { makeArchive } from '../helpers/archive.js';
import { makeSeeder } from '../helpers/seed.js';
import { client, PASSPHRASE, setTestPassphrase } from '../helpers/app.js';
import { fixture, freshDbFile, migrated } from '../helpers.js';
import { configFor, freePort, onFreePort, writeProcessConfig } from '../helpers/live.js';
import { frameReader, openEvents } from '../helpers/streams.js';

const silent = { info() {}, warn() {}, error() {} };

/**
 * The process body on a port that was free a moment ago (see `onFreePort` in `helpers/live.js`),
 * begun once more on another port if the first was taken before it listened.
 * Resolves once the workbench answers its health check.
 * @param {string} name
 * @param {object} settings what config/app.json holds beside the port
 * @param {() => Function} makeCreateSync
 * @param {(root: string, port: number) => void | Promise<void>} [prepare] what must be in place before the workbench starts
 * @returns {Promise<{ running: Promise<number>, root: string, port: number }>}
 */
async function mainOnFreePort(name, settings, makeCreateSync, prepare = () => {}) {
  for (let attempt = 0; ; attempt += 1) {
    const root = fixture(name);
    const port = await freePort();
    await prepare(root, port);
    // What config/app.json holds for the process body: the settings, the port, and both archives under the fixture (the QMX channel is left out unless the test names it).
    writeProcessConfig(root, settings, port);
    const running = main({ rootDir: root, createSync: makeCreateSync(port) });
    let over = false;
    running.then(() => { over = true; }, () => { over = true; });
    let up = false;
    for (let i = 0; i < 600 && !up && !over; i += 1) {
      try {
        up = (await fetch(`http://127.0.0.1:${port}/api/health`)).status === 200;
      } catch {
        // not listening yet
      }
      // Asked no longer than the process body takes to give up. A loop left asking after it gave up (the port was taken
      // in between) would keep this file open for its whole length, thirty seconds.
      if (!up && !over) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // Given up because the port was taken in between: begun once more on another port.
    if (over && (await running) === 1 && attempt < 2) continue;
    return { running, root, port };
  }
}

/**
 * A database big enough that its copy takes a good part of a second: `rows`
 * rows of four hundred bytes each, made in place over whatever was there.
 * @param {string} file
 * @param {number} rows
 * @returns {string} the file
 */
function bigDatabase(file, rows) {
  freshDbFile(file);
  const big = openDatabase(file);
  migrate(big);
  big.exec('CREATE TABLE big (n INTEGER, filler BLOB)');
  big.exec('BEGIN');
  const put = big.prepare('INSERT INTO big (n, filler) VALUES (?, randomblob(400))');
  for (let i = 0; i < rows; i += 1) put.run(i);
  big.exec('COMMIT');
  // The workbench keeps its own connection in WAL mode: the copy reads the file as it is, so let the log be merged into it first.
  big.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  big.close();
  return file;
}

/**
 * What was written to a log from a moment on, as the lines the logger
 * writes. Earlier runs of the suite left their lines in the same file (it is
 * never emptied, and it may have been turned over since): they are told by
 * their time.
 * @param {string} logFile
 * @param {number} moment
 * @returns {object[]}
 */
function linesSince(logFile, moment) {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((line) => Date.parse(line.time) >= moment);
}

test('assertLoopbackBound accepts 127.0.0.1 and rejects every other address', () => {
  assert.doesNotThrow(() => assertLoopbackBound({ address: '127.0.0.1' }));
  for (const address of ['0.0.0.0', '::', '::1', '192.0.2.6']) assert.throws(() => assertLoopbackBound({ address }), /127\.0\.0\.1/, address);
});

test('startServer refuses a port that is already taken', async (t) => {
  const blocker = createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => blocker.close());
  await assert.rejects(startServer({ config: configFor('main-busy', blocker.address().port), logger: silent }), (e) => e.code === 'EADDRINUSE');
});

test('when the workbench cannot listen, the sync of every channel is stopped before the start gives up', async (t) => {
  const { calls, createSync } = stubSync();
  const blocker = createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => blocker.close());
  const config = { ...configFor('main-busy-two', blocker.address().port), qmx: { ...configFor('main-busy-two', blocker.address().port).qmx, enabled: true } };
  await assert.rejects(startServer({ config, logger: silent, createSync }), (e) => e.code === 'EADDRINUSE');
  assert.deepEqual([calls.made.length, calls.stopped], [2, 2], 'a sync was made for each channel, and each was stopped before the database it may hold was closed');
});

test('startServer serves health on the loopback address and stop() closes everything', async () => {
  const { result: server, port } = await onFreePort('main-ok', (config) => startServer({ config, logger: silent }));
  assert.equal(server.app.server.address().address, '127.0.0.1');
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200);
  await server.stop();
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`));
});

test('startServer removes the sessions that had expired before it started, and keeps the rest', async () => {
  let current;
  const { result: server } = await onFreePort(
    'main-prune',
    (config) => startServer({ config, logger: silent }),
    (config) => {
      // Two sessions are in the database before the workbench starts: one past, one current.
      const before = openDatabase(config.db.path);
      migrate(before);
      const past = 1_700_000_000_000;
      createSession(before, { ttlMs: 1000, via: 'local', now: past });
      current = createSession(before, { ttlMs: 30 * 86400_000, via: 'access', now: Date.now() });
      before.close();
    },
  );
  try {
    assert.deepEqual(server.db.prepare('SELECT token_hash FROM sessions').all().map((row) => row.token_hash), [hashToken(current.token)]);
  } finally {
    await server.stop();
  }
});

test('scheduleUptimeExit arms one timer of maxDays days and can be cleared', () => {
  const timers = [];
  let fired = 0;
  const handle = scheduleUptimeExit({ maxDays: 7, setTimer: (fn, ms) => { timers.push({ fn, ms }); return 1; }, onExit: () => { fired += 1; } });
  assert.equal(timers[0].ms, 7 * 86400_000);
  timers[0].fn();
  assert.equal(fired, 1);
  handle.clear();
});

test('maintenance mode is audited when it starts and when it expires', () => {
  const db = migrated();
  assert.equal(auditMaintenanceMode(db, { allowLocalUntil: null, now: () => 0 }), null);
  let armed;
  const handle = auditMaintenanceMode(db, { allowLocalUntil: 5_000, now: () => 1_000, setTimer: (fn, ms) => { armed = { fn, ms }; return 7; } });
  assert.deepEqual(listAudit(db, { limit: 10 }).map((e) => e.action), ['maintenance.on']);
  assert.equal(armed.ms, 4_000);
  armed.fn();
  assert.deepEqual(listAudit(db, { limit: 10 }).map((e) => e.action), ['maintenance.off', 'maintenance.on']);
  handle.cancel();
});

/** A sync in the place of the real one: it does nothing but remember what was asked of it. */
function stubSync() {
  const calls = { made: [], started: 0, stopped: 0 };
  const createSync = (options) => {
    const stub = {
      start() {
        calls.started += 1;
        return new Promise(() => {});
      },
      stop() {
        calls.stopped += 1;
      },
      // In the name of the channel it was made for.
      state: () => ({ channel: options.channel, status: 'ok', lastRunAt: 1, lastOkAt: 2, lastError: '', progress: 1, detail: {} }),
    };
    calls.made.push({ options, stub });
    return stub;
  };
  return { calls, createSync };
}

test('startServer hands the sync of the WeCom channel what it needs, shows its state, and stops it with the workbench', async () => {
  const { calls, createSync } = stubSync();
  const { result: server, config } = await onFreePort('main-sync', (config) => startServer({ config, logger: silent, createSync }));
  try {
    assert.equal(calls.made.length, 1);
    const { options } = calls.made[0];
    assert.equal(options.dbPath, config.db.path);
    assert.equal(options.archivePath, config.wecom.archivePath);
    assert.equal(options.pollMs, 60000);
    assert.equal(options.latePollMs, 300000);
    assert.equal(options.channel, 'wecom');
    assert.equal(server.sync.get('wecom'), calls.made[0].stub);
    assert.deepEqual(server.channels, ['wecom'], 'a channel that is off is not made');
    const answer = await server.app.inject({ url: '/api/system/status', headers: { host: `127.0.0.1:${config.port}` } });
    // Asked for without a session, as any call would be.
    assert.equal(answer.statusCode, 401);
  } finally {
    await server.stop();
  }
  assert.equal(calls.stopped, 1);
});

test('the workbench starts the sync once it listens, and stops it when it stops', { timeout: 30000 }, async () => {
  const { calls, createSync } = stubSync();
  const { running, port } = await mainOnFreePort('main-run', {}, () => createSync);
  assert.equal(calls.started, 1);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200);
  process.emit('SIGINT', 'SIGINT');
  assert.equal(await running, 0);
  assert.equal(calls.stopped, 1);
});

test('a channel that cannot be synced is said once in the audit table and once in its file, and no more while it lasts', { timeout: 60000 }, async () => {
  const { result: server, config } = await onFreePort(
    'main-sync-fail',
    (config) => startServer({ config, logger: silent }),
    (config) => {
      config.wecom.archivePath = path.join(config.rootDir, 'nowhere.db');
      config.audit.dir = path.join(config.rootDir, 'audit-out');
      mkdirSync(config.audit.dir, { recursive: true });
    },
  );
  /** The entries about a sync that the audit file of this month holds. */
  const syncLinesOf = () =>
    readdirSync(config.audit.dir)
      .filter((name) => /^audit-\d{4}-\d{2}\.jsonl$/.test(name))
      .flatMap((name) => readFileSync(path.join(config.audit.dir, name), 'utf8').trim().split('\n').filter(Boolean))
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.action.startsWith('sync.'));
  // Earlier runs of the suite left their lines there: the file is never emptied.
  const before = syncLinesOf().length;
  // The real sync, with the real thread: only the archive is missing.
  try {
    const [first] = await server.sync.runNow();
    assert.equal(first.status, 'error');
    assert.equal(first.how, 'failed');
    const [second] = await server.sync.runNow();
    assert.equal(second.status, 'error');
  } finally {
    await server.stop();
  }
  // The connection of the server is closed with it; the file keeps what was written.
  const kept = openDatabase(config.db.path);
  let said;
  try {
    said = listAudit(kept, { limit: 20 }).filter((entry) => entry.action.startsWith('sync.'));
  } finally {
    kept.close();
  }
  assert.deepEqual(said.map((entry) => [entry.actor, entry.action, entry.target]), [['system', 'sync.error', 'wecom']]);
  assert.match(said[0].detail, /^wecom the WeCom archive is not at .*nowhere\.db$/);
  // In the file: one line more than before this run, saying the same as the table.
  const fileLines = syncLinesOf();
  assert.equal(fileLines.length, before + 1);
  assert.equal(fileLines.at(-1).target, 'wecom');
  assert.equal(fileLines.at(-1).actor, 'system');
  assert.match(fileLines.at(-1).detail, /^wecom the WeCom archive is not at .*nowhere\.db$/);
});

test('the sync is stopped and waited for before the database closes: its thread goes before the database goes under it', async () => {
  const order = [];
  const createSync = ({ db }) => ({
    start() {
      return new Promise(() => {});
    },
    async stop() {
      order.push('the sync was asked to stop');
      // Ending a thread takes a moment, longer than closing the server takes.
      await new Promise((resolve) => setTimeout(resolve, 80));
      order.push(`the database is open when the sync has stopped: ${db.prepare('SELECT 1 AS one').get().one === 1}`);
    },
    state: () => ({ channel: 'wecom', status: 'ok' }),
  });
  const { result: server } = await onFreePort('main-stop-order', (config) => startServer({ config, logger: silent, createSync }));
  await server.stop();
  assert.deepEqual(order, ['the sync was asked to stop', 'the database is open when the sync has stopped: true']);
});

test('the system status says how the channel is, asked for with a session, on the real wiring', { timeout: 30000 }, async (t) => {
  const made = makeArchive('main-status');
  t.after(() => made.db.close());
  made.addMessage({ text: '第一条' });
  made.addMessage({ text: '第二条' });
  const { result: server, config } = await onFreePort(
    'main-status',
    (config) => startServer({ config, logger: silent }),
    (config) => {
      config.wecom.archivePath = made.file;
    },
  );
  try {
    const [first] = await server.sync.start();
    assert.equal(first.status, 'ok');
    setTestPassphrase(server.db);
    // Asked from this machine, at the address this workbench answers to.
    const c = client(server.app, { host: `127.0.0.1:${config.port}` });
    const signedIn = await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' });
    assert.equal(signedIn.statusCode, 200);
    const answer = await c.get('/api/system/status');
    assert.equal(answer.statusCode, 200);
    const channel = answer.json().channels[0];
    assert.equal(channel.channel, 'wecom');
    assert.equal(channel.status, 'ok');
    assert.equal(channel.lastError, '');
    assert.equal(channel.progress, 1);
    assert.deepEqual(channel.counts, { messages: 2, conversations: 1 });
    // The test archive notes a sync of its own from a week ago.
    assert.ok(channel.archiveAgeMin > 7 * 24 * 60, String(channel.archiveAgeMin));
  } finally {
    await server.stop();
  }
});

test('a sync that throws when it is started costs a line in the log: the workbench goes on, and can be stopped', { timeout: 30000 }, async () => {
  // The port names this run in the log, where earlier runs left their lines: the file is never emptied.
  const { running, root, port } = await mainOnFreePort('main-throwing', {}, (port) => () => ({
    start() {
      throw new Error(`the log could not be written on port ${port} "private words"`);
    },
    stop() {
      return Promise.resolve();
    },
    state: () => ({ channel: 'wecom', status: 'error' }),
  }));
  // Up and answering, with its handlers in place.
  process.emit('SIGINT', 'SIGINT');
  assert.equal(await running, 0, 'stopped by its handler, not left listening');
  const lines = readFileSync(path.join(root, 'logs', 'app.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const mine = lines.filter((line) => String(line.error ?? '').includes(`on port ${port}`));
  assert.deepEqual(
    mine.map((line) => [line.msg, line.error]),
    [['the sync of the channels could not be started', `the log could not be written on port ${port} ""`]],
    'said once, and without the quoted words',
  );
  assert.equal(lines.at(-1).msg, 'stopped');
});

test('a channel whose sync cannot be started costs one line in the log, in its own name; the channel before it is started all the same', { timeout: 30000 }, async () => {
  // The port names this run in the log, where earlier runs left their lines: the file is never emptied.
  const { calls, createSync: ofTheOthers } = stubSync();
  const { running, root, port } = await mainOnFreePort(
    'main-throwing-second',
    { qmx: { enabled: true } },
    (port) =>
      (options) =>
        options.channel === 'qmx'
          ? {
              start() {
                throw new Error(`the second channel could not start on port ${port}`);
              },
              stop: () => Promise.resolve(),
              state: () => ({ channel: 'qmx', status: 'error' }),
            }
          : ofTheOthers(options),
  );
  assert.equal(calls.started, 1, 'the WeCom channel is started; the one after it throws');
  process.emit('SIGINT', 'SIGINT');
  assert.equal(await running, 0, 'stopped by its handler, not left listening');
  const lines = readFileSync(path.join(root, 'logs', 'app.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const mine = lines.filter((line) => String(line.error ?? '').includes(`on port ${port}`));
  assert.deepEqual(mine.map((line) => [line.msg, line.channel, line.error]), [['the sync of the channels could not be started', 'qmx', `the second channel could not start on port ${port}`]], 'said once, and under the channel it is about');
  assert.equal(lines.at(-1).msg, 'stopped');
});

test('a backup that is due when the workbench starts is made in a thread: the health check is answered while it is being made', { timeout: 90000 }, async () => {
  // Taken from before the workbench began: by the time it listens the copy may be over already.
  const beganAt = Date.now();
  let dbPath;
  const { running, root, port } = await mainOnFreePort(
    'main-backup',
    { db: { path: 'gzt.db' }, backup: { dir: 'backup-out', intervalDays: 7 } },
    () => stubSync().createSync,
    (root) => {
      dbPath = bigDatabase(path.join(root, 'gzt.db'), 90000);
      assert.ok(statSync(dbPath).size > 30 * 1024 * 1024, `the database is ${statSync(dbPath).size} bytes`);
    },
  );
  const lines = () => linesSince(path.join(root, 'logs', 'app.log'), beganAt);
  /** Every answer of the health check: when it came and how long it took. */
  const answers = [];
  let backupWrittenAt = null;
  const waitedFrom = Date.now();
  while (backupWrittenAt === null && Date.now() - waitedFrom < 60000) {
    const askedAt = Date.now();
    try {
      const answer = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (answer.status === 200) answers.push({ askedAt, answeredAt: Date.now() });
    } catch {
      // not listening yet
    }
    if (lines().some((line) => line.msg === 'backup written')) backupWrittenAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  try {
    assert.notEqual(backupWrittenAt, null, 'the backup was made');
    const before = answers.filter((one) => one.answeredAt < backupWrittenAt);
    assert.ok(before.length > 0, 'the health check was answered while the copy was being made');
    for (const one of before) assert.ok(one.answeredAt - one.askedAt < 1000, `${one.answeredAt - one.askedAt} milliseconds for a health check during the backup`);
  } finally {
    process.emit('SIGINT', 'SIGINT');
    assert.equal(await running, 0);
  }
  assert.ok(readdirSync(path.join(root, 'backup-out')).some((name) => /^gzt-backup-\d\.db$/.test(name)), 'a slot holds a backup');
  const kept = openDatabase(dbPath);
  try {
    assert.ok(Number(kept.prepare("SELECT value FROM settings WHERE key = 'backup.last_at'").get().value) > 0, 'the backup is written down as made');
  } finally {
    kept.close();
  }
});

test('stopped while a backup is being made, its thread is ended and waited for: nothing is said of it after the workbench has stopped, and it is not a failed backup', { timeout: 90000 }, async () => {
  const beganAt = Date.now();
  // A folder of its own for this run: the copy that was cut short is left where it was, and an earlier run's must not be mistaken for it.
  const backupDir = path.join('backup-stopped', String(beganAt));
  let root;
  const { running } = await mainOnFreePort(
    'main-backup-stopped',
    { db: { path: 'gzt.db' }, backup: { dir: backupDir, intervalDays: 7 } },
    () => stubSync().createSync,
    (where) => {
      root = where;
      bigDatabase(path.join(root, 'gzt.db'), 150000);
    },
  );
  const inProgress = path.join(root, backupDir, 'gzt-backup.inprogress');
  // The copy is under way when the workbench is stopped.
  const waitedFrom = Date.now();
  while (!existsSync(inProgress) && Date.now() - waitedFrom < 30000) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(existsSync(inProgress), 'the backup was being made');
  process.emit('SIGINT', 'SIGINT');
  assert.equal(await running, 0);
  // And nothing more comes after that: the thread of the backup was waited for, not left to say how it ended later.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const said = linesSince(path.join(root, 'logs', 'app.log'), beganAt);
  assert.equal(said.at(-1).msg, 'stopped', 'the last line of the log is that the workbench stopped');
  assert.deepEqual(
    said.map((line) => line.msg),
    ['started', 'backup stopped', 'stopped'],
  );
  // The copy that was cut short is left where it was, for the next backup to deal with; no slot was taken.
  assert.equal(existsSync(inProgress), true);
  assert.equal(readdirSync(path.join(root, backupDir)).some((name) => /^gzt-backup-\d\.db$/.test(name)), false);
});

test('a backup that cannot be made while the workbench runs is said once as a failure, and the workbench goes on', { timeout: 30000 }, async () => {
  const beganAt = Date.now();
  let root;
  const { running, port } = await mainOnFreePort(
    'main-backup-failed',
    { db: { path: 'gzt.db' }, backup: { dir: 'backup-failed', intervalDays: 7 } },
    () => stubSync().createSync,
    (where) => {
      root = where;
      // Where the copy is to be written first, there is a folder: it cannot be emptied as a file is.
      mkdirSync(path.join(root, 'backup-failed', 'gzt-backup.inprogress'), { recursive: true });
    },
  );
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200);
  // The backup is due at the start, and fails in its thread: waited for, since under a loaded machine a thread takes a moment to begin.
  const lines = () => linesSince(path.join(root, 'logs', 'app.log'), beganAt);
  const waitedFrom = Date.now();
  while (!lines().some((line) => line.msg === 'backup failed') && Date.now() - waitedFrom < 20000) await new Promise((resolve) => setTimeout(resolve, 10));
  process.emit('SIGINT', 'SIGINT');
  assert.equal(await running, 0);
  assert.deepEqual(
    lines().map((line) => [line.level, line.msg]),
    [
      ['info', 'started'],
      ['error', 'backup failed'],
      ['info', 'stopped'],
    ],
  );
});

test('stop() may be asked for again, and at the same time: everything is closed once, nothing twice, and each is kept when the workbench has stopped', async () => {
  // A sync whose stop takes a moment, longer than closing the server takes.
  const order = [];
  const createSync = () => ({
    start() {
      return new Promise(() => {});
    },
    async stop() {
      order.push('asked');
      await new Promise((resolve) => setTimeout(resolve, 60));
      order.push('stopped');
    },
    state: () => ({ channel: 'wecom', status: 'ok' }),
  });
  const { result: server, port } = await onFreePort('main-stop-twice', (config) => startServer({ config, logger: silent, createSync }));
  const first = server.stop();
  const second = server.stop();
  let kept = false;
  second.then(() => {
    kept = true;
  });
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([kept, order], [false, ['asked']], 'a stop asked for while another is going on waits for that one');
  await Promise.all([first, second]);
  assert.deepEqual(order, ['asked', 'stopped'], 'and the sync is stopped once');
  await server.stop();
  assert.deepEqual(order, ['asked', 'stopped']);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`));
});

test('what the sync says when a run ends is told to the streams of events: how the channel is going, and that messages came when any did', { timeout: 30000 }, async () => {
  let onEnd;
  let state = { channel: 'wecom', status: 'ok', lastRunAt: 1, lastOkAt: 2, lastError: '', progress: 1, detail: {} };
  const createSync = (options) => {
    onEnd = options.onEnd;
    return { start: () => new Promise(() => {}), stop() {}, state: () => state };
  };
  const { result: server, port } = await onFreePort('main-events', (config) => startServer({ config, logger: silent, createSync }));
  try {
    assert.equal(typeof onEnd, 'function', 'the sync is told where to say that a run ended');
    setTestPassphrase(server.db);
    const c = client(server.app, { host: `127.0.0.1:${port}` });
    await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' });
    const res = await openEvents(port, c.cookie());
    const stream = frameReader(res);
    // The stream begins with how the channel is going.
    const going = { channel: 'wecom', status: 'ok', lastRunAt: 1, lastOkAt: 2, lastError: '', progress: 1, counts: null, archiveAgeMin: null };
    const [opening] = await stream.take(1);
    assert.deepEqual([opening.event, opening.data], ['sync.status', going]);

    // A run that wrote messages: how the channel is going, and that messages came.
    onEnd({ status: 'ok', how: 'done', written: 3, lateScanned: 0, caughtUp: true, conversations: [7, 8] });
    assert.deepEqual(
      (await stream.take(2)).map((one) => [one.event, one.data]),
      [
        ['sync.status', going],
        ['message.new', { channel: 'wecom', added: 3, conversationIds: [7, 8] }],
      ],
    );

    // A run that fails, and goes on failing: how the channel is going, every time, and never that messages came.
    state = { channel: 'wecom', status: 'error', lastRunAt: 3, lastOkAt: 2, lastError: 'database is locked', progress: 0, detail: {} };
    const failed = { channel: 'wecom', status: 'error', lastRunAt: 3, lastOkAt: 2, lastError: 'database is locked', progress: 0, counts: null, archiveAgeMin: null };
    for (let i = 0; i < 3; i += 1) onEnd({ status: 'error', how: 'failed', conversations: [], error: 'database is locked' });
    assert.deepEqual(
      (await stream.take(3)).map((one) => [one.event, one.data]),
      [
        ['sync.status', failed],
        ['sync.status', failed],
        ['sync.status', failed],
      ],
    );

    // A run that wrote nothing, and one that does not say how much it wrote: that messages came is not said.
    state = { channel: 'wecom', status: 'ok', lastRunAt: 4, lastOkAt: 4, lastError: '', progress: 1, detail: {} };
    const recovered = { channel: 'wecom', status: 'ok', lastRunAt: 4, lastOkAt: 4, lastError: '', progress: 1, counts: null, archiveAgeMin: null };
    onEnd({ status: 'ok', how: 'done', written: 0, lateScanned: 0, caughtUp: true, conversations: [9] });
    onEnd({ status: 'ok', how: 'done', conversations: [9] });
    assert.deepEqual(
      (await stream.take(2)).map((one) => [one.event, one.data]),
      [
        ['sync.status', recovered],
        ['sync.status', recovered],
      ],
    );
    // Of all the runs told, one said that messages came.
    assert.deepEqual(
      stream.soFar.map((one) => one.event),
      ['sync.status', 'sync.status', 'message.new', 'sync.status', 'sync.status', 'sync.status', 'sync.status', 'sync.status'],
    );
    // A sync that cannot run now is not offered as one that can.
    const notThere = await c.post('/api/system/sync-now', {});
    assert.deepEqual([notThere.statusCode, notThere.json()], [503, { error: 'sync unavailable' }]);
    await stream.cancel();
  } finally {
    await server.stop();
  }
});
test('a round of the mail that changed what is read, and wrote nothing, is told to the streams of events as that: not as messages that came', { timeout: 30000 }, async () => {
  // A sync in the place of the real one for each channel that is on, the mail among them: nothing here opens a mailbox or reads an archive.
  const ends = {};
  const createSync = (options) => {
    ends[options.channel] = options.onEnd;
    return { start: () => new Promise(() => {}), stop() {}, state: () => ({ channel: options.channel, status: 'ok', lastRunAt: 1, lastOkAt: 2, lastError: '', progress: 1, detail: {} }) };
  };
  const { result: server, port } = await onFreePort(
    'main-events-mail',
    (config) => startServer({ config, logger: silent, createSync }),
    (config) => {
      config.mail.enabled = true;
    },
  );
  try {
    setTestPassphrase(server.db);
    const c = client(server.app, { host: `127.0.0.1:${port}` });
    await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' });
    const stream = frameReader(await openEvents(port, c.cookie()));
    // The stream begins with how each channel is going; the rest of this is of the mail alone.
    const chat = { channel: 'wecom', status: 'ok', lastRunAt: 1, lastOkAt: 2, lastError: '', progress: 1, counts: null, archiveAgeMin: null };
    const going = { channel: 'mail', status: 'ok', lastRunAt: 1, lastOkAt: 2, lastError: '', progress: 1, counts: null, archiveAgeMin: null, backoffUntil: null, authStopped: false };
    assert.deepEqual(
      (await stream.take(2)).map((one) => [one.event, one.data]),
      [
        ['sync.status', chat],
        ['sync.status', going],
      ],
    );
    const onEnd = ends.mail;

    // The server marked a mail read elsewhere, and nothing came: how the channel is going, and that the mail was restated; not that messages came.
    onEnd({ status: 'ok', how: 'done', written: 0, lateScanned: 0, caughtUp: true, restated: 2, conversations: [] });
    assert.deepEqual(
      (await stream.take(2)).map((one) => [one.event, one.data]),
      [
        ['sync.status', going],
        ['mail.restated', { channel: 'mail', changed: 2 }],
      ],
    );

    // An original arriving changes no words and is not new mail: its own event asks an open subject-only row to read again.
    onEnd({ status: 'ok', how: 'done', written: 0, lateScanned: 0, caughtUp: true, originals: 1, conversations: [7] });
    assert.deepEqual(
      (await stream.take(2)).map((one) => [one.event, one.data]),
      [
        ['sync.status', going],
        ['mail.original', { channel: 'mail', available: 1, conversationIds: [7] }],
      ],
    );
    onEnd({ status: 'ok', how: 'done', written: 0, lateScanned: 0, caughtUp: true, restated: 1, conversations: [] });
    assert.deepEqual(
      (await stream.take(2)).map((one) => [one.event, one.data]),
      [
        ['sync.status', going],
        ['mail.restated', { channel: 'mail', changed: 1 }],
      ],
    );

    // A round that failed after it changed what is read: the change stands in the database, and the pages are told of it with the failure.
    onEnd({ status: 'ok', how: 'done', written: 0, lateScanned: 0, caughtUp: true, restated: 0, conversations: [] });
    onEnd({ status: 'error', how: 'failed', conversations: [], error: 'mailbox connection failed', restated: 1 });
    assert.deepEqual(
      (await stream.take(3)).map((one) => [one.event, one.data]),
      [
        ['sync.status', going],
        ['sync.status', going],
        ['mail.restated', { channel: 'mail', changed: 1 }],
      ],
      'a round that changed nothing says nothing; a failed one says what it had changed before it failed, and not that messages came',
    );

    // New mail, and a change beside it: each is said, each as itself.
    onEnd({ status: 'ok', how: 'done', written: 1, lateScanned: 0, caughtUp: true, restated: 1, conversations: [7] });
    assert.deepEqual(
      (await stream.take(3)).map((one) => [one.event, one.data]),
      [
        ['sync.status', going],
        ['message.new', { channel: 'mail', added: 1, conversationIds: [7] }],
        ['mail.restated', { channel: 'mail', changed: 1 }],
      ],
    );
    await stream.cancel();
  } finally {
    await server.stop();
  }
});
test('the workbench makes a sync for each channel that is on, each in its own name and with where its archive is', async () => {
  const { calls, createSync } = stubSync();
  const { result: server, config } = await onFreePort(
    'main-two-channels',
    (config) => startServer({ config, logger: silent, createSync }),
    (config) => {
      config.qmx.enabled = true;
    },
  );
  try {
    assert.deepEqual(
      calls.made.map((one) => one.options.channel),
      ['wecom', 'qmx'],
      'in the order the pages list the channels',
    );
    const [wecom, qmx] = calls.made.map((one) => one.options);
    assert.equal(wecom.archivePath, config.wecom.archivePath);
    assert.equal(qmx.archivePath, config.qmx.archivePath);
    assert.deepEqual([wecom.pollMs, qmx.pollMs, qmx.latePollMs], [60000, 60000, 300000]);
    // One hand holds both: they are started, stopped and asked together.
    assert.deepEqual(server.channels, ['wecom', 'qmx']);
    assert.deepEqual(server.sync.states().map((one) => one.channel), ['wecom', 'qmx']);
    assert.equal(server.sync.get('qmx'), calls.made[1].stub);
    assert.equal(server.sync.get('mail'), null);
  } finally {
    await server.stop();
  }
  assert.equal(calls.stopped, 2, 'both are stopped with the workbench');
});

test('a channel whose archive is not there is said in its own name, and the other channel goes on', { timeout: 60000 }, async (t) => {
  const made = makeArchive('main-one-fails');
  t.after(() => made.db.close());
  made.addMessage({ text: '第一条' });
  const { result: server, config } = await onFreePort(
    'main-one-fails',
    (config) => startServer({ config, logger: silent }),
    (config) => {
      config.wecom.archivePath = made.file;
      config.qmx.enabled = true;
      config.qmx.archivePath = path.join(config.rootDir, 'nowhere-qmx.db');
      config.audit.dir = path.join(config.rootDir, 'audit-out');
      mkdirSync(config.audit.dir, { recursive: true });
    },
  );
  try {
    const outcomes = await server.sync.start();
    assert.deepEqual(
      outcomes.map((one) => one.status),
      ['ok', 'error'],
    );
    assert.deepEqual(
      server.sync.states().map((one) => [one.channel, one.status]),
      [
        ['wecom', 'ok'],
        ['qmx', 'error'],
      ],
    );
    assert.match(server.sync.get('qmx').state().lastError, /^the QMX archive is not at .*nowhere-qmx\.db$/);
    setTestPassphrase(server.db);
    const c = client(server.app, { host: `127.0.0.1:${config.port}` });
    assert.equal((await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' })).statusCode, 200);
    // The page is shown both: the one that goes on with what it holds, and the one in trouble with its reason.
    const shown = (await c.get('/api/system/status')).json().channels;
    assert.deepEqual(
      shown.map((one) => [one.channel, one.status]),
      [
        ['wecom', 'ok'],
        ['qmx', 'error'],
      ],
    );
    assert.match(shown[1].lastError, /^the QMX archive is not at /);
    assert.deepEqual(shown[0].counts, { messages: 1, conversations: 1 });
  } finally {
    await server.stop();
  }
  const kept = openDatabase(config.db.path);
  let said;
  try {
    said = listAudit(kept, { limit: 20 }).filter((entry) => entry.action.startsWith('sync.'));
  } finally {
    kept.close();
  }
  // Said once, in the audit table, under the channel it is about.
  assert.deepEqual(
    said.map((entry) => [entry.actor, entry.action, entry.target]),
    [['system', 'sync.error', 'qmx']],
  );
  assert.match(said[0].detail, /^qmx the QMX archive is not at .*nowhere-qmx\.db$/);
});

test('"sync now" runs the channel that is free while the other is going on already; with every channel going on it is a conflict', { timeout: 30000 }, async () => {
  const { createSync: ofTheChannel } = stubSync();
  /** What a channel answers when it is asked to run now: an outcome when it runs, null when a run is going on already. */
  const answers = { wecom: 'runs', qmx: 'busy' };
  const createSync = (options) => {
    const stub = ofTheChannel(options);
    stub.runNow = () => Promise.resolve(answers[options.channel] === 'runs' ? { status: 'ok', how: 'done', written: 0, conversations: [] } : null);
    return stub;
  };
  const { result: server, port } = await onFreePort(
    'main-one-busy',
    (config) => startServer({ config, logger: silent, createSync }),
    (config) => {
      config.qmx.enabled = true;
    },
  );
  try {
    setTestPassphrase(server.db);
    const c = client(server.app, { host: `127.0.0.1:${port}` });
    assert.equal((await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' })).statusCode, 200);
    const answer = await c.post('/api/system/sync-now', {});
    assert.equal(answer.statusCode, 200, 'not every channel was going on already: the one that was free is run');
    assert.deepEqual(
      answer.json().channels.map((one) => one.channel),
      ['wecom', 'qmx'],
      'and the answer says how each stands',
    );
    answers.wecom = 'busy';
    const busy = await c.post('/api/system/sync-now', {});
    assert.deepEqual([busy.statusCode, busy.json()], [409, { error: 'sync busy' }], 'every channel going on already is begun again in none');
  } finally {
    await server.stop();
  }
});
test('when the stop of a sync fails, the workbench is closed all the same, the app and then the database, and the failure is heard', async () => {
  const failure = new Error('the thread would not end');
  const createSync = () => ({
    start: () => new Promise(() => {}),
    async stop() {
      throw failure;
    },
    state: () => ({ channel: 'wecom', status: 'ok' }),
  });
  const { result: server, port } = await onFreePort('main-stop-failed', (config) => startServer({ config, logger: silent, createSync }));
  await assert.rejects(server.stop(), (err) => err === failure);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`), 'the workbench no longer answers');
  assert.throws(() => server.db.prepare('SELECT 1'), /database is not open/, 'and its database is closed');
});
test('when the app cannot be closed, the database is closed all the same, and what went wrong is heard', async () => {
  const { result: server } = await onFreePort(
    'main-close-failed',
    (config) => startServer({ config, logger: silent, createSync: () => ({ start: () => new Promise(() => {}), stop() {}, state: () => ({ channel: 'wecom', status: 'ok' }) }) }),
  );
  const failure = new Error('a stream would not end');
  const close = server.app.close.bind(server.app);
  server.app.close = async () => {
    await close();
    throw failure;
  };
  await assert.rejects(server.stop(), (err) => err === failure);
  assert.throws(() => server.db.prepare('SELECT 1'), /database is not open/, 'the database does not stay open behind a failure of the app');
});
test('when the workbench cannot listen and the stop of a sync throws as it is called, the others are stopped and the database is closed all the same', async (t) => {
  const blocker = createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => blocker.close());
  const held = [];
  const stopped = [];
  const createSync = (options) => {
    held.push(options.db);
    return {
      start: () => new Promise(() => {}),
      stop() {
        stopped.push(options.channel);
        if (options.channel === 'wecom') throw new Error('the thread would not end');
      },
      state: () => ({ channel: options.channel, status: 'ok' }),
    };
  };
  const base = configFor('main-busy-throwing', blocker.address().port);
  await assert.rejects(startServer({ config: { ...base, qmx: { ...base.qmx, enabled: true } }, logger: silent, createSync }), (e) => e.code === 'EADDRINUSE');
  assert.deepEqual(stopped, ['wecom', 'qmx'], 'the other sync is stopped all the same');
  assert.throws(() => held[0].prepare('SELECT 1'), /database is not open/, 'and the database is closed');
});

test('the engine and the reminders go with the workbench: started once it listens, stopped before the database closes', { timeout: 30000 }, async () => {
  const { result: server } = await onFreePort('main-todo-life', (config) => startServer({ config, logger: silent }));
  assert.ok(server.engine.state().installedAt > 0, 'the finding of to-dos knows when it began');
  for (let i = 0; i < 100 && server.engine.state().lastRunAt === null; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(server.engine.state().lastRunAt !== null, 'the first round has run');
  const stops = [];
  // The engine's stop stands for a round that is still going on: it ends when the test says so.
  let roundOver;
  const engineStop = server.engine.stop;
  server.engine.stop = () => {
    stops.push('engine');
    return new Promise((resolve) => {
      roundOver = async () => {
        await engineStop();
        resolve();
      };
    });
  };
  const remindersStop = server.reminders.stop;
  server.reminders.stop = () => {
    stops.push('reminders');
    remindersStop();
  };
  let closed = false;
  const stopping = server.stop().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual([closed, stops], [false, ['engine']], 'nothing else is closed while the round goes on');
  await roundOver();
  await stopping;
  assert.deepEqual([closed, stops], [true, ['engine', 'reminders']], 'and then the rest is stopped and the database closes');
  assert.throws(() => server.db.prepare('SELECT 1').get(), /not open|closed/);
});

test('startServer forwards the configured OpenAI style to the to-do model call', { timeout: 30000 }, async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  let server;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    // Answer either protocol so a missing forward fails on the endpoint assertion, not on response parsing.
    const openAi = String(url).endsWith('/v1/chat/completions');
    const body = openAi
      ? {
          id: 'chatcmpl-made-up',
          object: 'chat.completion',
          created: 1765476000,
          model: 'Qwen4-made-up',
          choices: [{ index: 0, message: { role: 'assistant', content: '{"items":[]}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 34, total_tokens: 46 },
        }
      : {
          id: 'msg-made-up',
          type: 'message',
          role: 'assistant',
          model: 'Qwen4-made-up',
          content: [{ type: 'text', text: '{"items":[]}' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 12, output_tokens: 34 },
        };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const started = await onFreePort('main-openai-style', (config) => startServer({
      config: {
        ...config,
        ai: { ...config.ai, baseUrl: 'https://home.example', apiKey: 'made-up-openai-key', model: 'Qwen4-made-up', apiStyle: 'openai' },
      },
      logger: silent,
    }));
    server = started.result;
    // Let the automatic first round finish before the fabricated message arrives.
    await server.engine.run();
    const seed = makeSeeder(server.db);
    const bob = seed.person('Bob');
    const chat = seed.conversation({ title: 'Bob', type: 'single', peer: bob });
    seed.message(chat, { text: '请于明天17:00前提交报表', from: bob, at: Date.now() - 60000 });
    assert.equal((await server.engine.run()).sent, 1);

    assert.equal(calls.length, 1);
    const [{ url, init }] = calls;
    assert.equal(url, 'https://home.example/v1/chat/completions');
    assert.equal(init.method, 'POST');
    assert.deepEqual(init.headers, { 'content-type': 'application/json', authorization: 'Bearer made-up-openai-key' });
    const sent = JSON.parse(init.body);
    assert.equal(sent.model, 'Qwen4-made-up');
    // The configuration says nothing of the size: the workbench limits the output to nothing, and asks for the most (2026-12-28).
    assert.equal(sent.max_tokens, MOST_OUTPUT_TOKENS);
    assert.equal(sent.stream, false);
    assert.equal(Object.hasOwn(sent, 'thinking'), false);
    assert.equal(Object.hasOwn(sent, 'system'), false);
    assert.deepEqual(sent.messages.map((message) => message.role), ['system', 'user']);
    assert.ok(sent.messages.every((message) => typeof message.content === 'string'));
    assert.match(sent.messages[1].content, /请于明天17:00前提交报表/);
  } finally {
    try {
      await server?.stop();
    } finally {
      globalThis.fetch = realFetch;
    }
  }
});

const HOME_FIRST = {
  model: 'Qwen4-made-up',
  baseUrl: 'https://home.example',
  apiStyle: 'openai',
  timeoutMs: 60000,
  maxTokens: 4096,
  apiKey: 'made-up-home-key',
};
const ONE_MODEL = { baseUrl: 'https://bigmodel.example/api/anthropic', model: 'glm-5.4', apiStyle: 'anthropic', apiKey: 'made-up-glm-key', timeoutMs: 60000, maxTokens: 2048 };

/** A fetch that answers the two models in their own ways, each about every item it is asked, and drops the model asked first when told to. */
function twoModels({ homeDown = false } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const openAi = String(url).startsWith('https://home.example/');
    if (openAi && homeDown) throw new TypeError('fetch failed');
    // The batch is where the workbench's own question carries it, in either shape of request.
    const sent = JSON.parse(init.body);
    const items = JSON.parse(openAi ? sent.messages[1].content : sent.messages[0].content[0].text).items;
    const answer = JSON.stringify({ items: items.map((item) => ({ id: item.id, needs: true, kind: '上报', title: 'made up for the test', confidence: 0.95, reason: 'r', basis: '' })) });
    const body = openAi
      ? { model: 'Qwen4-made-up', choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 34 } }
      : { model: 'glm-5.4', content: [{ type: 'text', text: answer }], usage: { input_tokens: 12, output_tokens: 34 } };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetch };
}

/** A server on a free port with the model asked first, a made-up fetch in place of the network, and what it logged. `homeKey` is '' where home has none. */
async function withHomeFirst(t, name, { homeDown = false, homeKey = 'made-up-home-key' } = {}) {
  const two = twoModels({ homeDown });
  const realFetch = globalThis.fetch;
  globalThis.fetch = two.fetch;
  let server = null;
  let lines = [];
  t.after(async () => {
    try {
      await server?.stop();
    } finally {
      globalThis.fetch = realFetch;
    }
  });
  const started = await onFreePort(name, (config) => {
    // A port can be taken between its probe and the listen, and the start is then tried again: what a try that
    // failed logged is not this test's to read.
    lines = [];
    return startServer({
      // The finding's rounds are three minutes apart here: a rest that is one round long would show, and the rest of a passed-over model is ten minutes whatever the rounds are.
      config: { ...config, ai: { ...ONE_MODEL, apiKeys: new Map(homeKey === '' ? [] : [['home.example', homeKey]]), batchTokens: config.ai.batchTokens, batchItems: config.ai.batchItems, intervalMinutes: 3, askedFirst: [HOME_FIRST] } },
      logger: {
        info: (message, data) => lines.push({ level: 'info', message, data }),
        warn: (message, data) => lines.push({ level: 'warn', message, data }),
        error: (message, data) => lines.push({ level: 'error', message, data }),
      },
    });
  });
  server = started.result;
  // Let the automatic first round finish before a fabricated message arrives.
  await server.engine.run();
  const seed = makeSeeder(server.db);
  const bob = seed.person('Bob');
  const chat = seed.conversation({ title: 'Bob', type: 'single', peer: bob });
  // What was said of the model asked first: the rest of what the server logged is not this test's to judge.
  const saidOfHome = () => lines.filter((line) => line.level === 'warn' && line.data?.model === HOME_FIRST.model);
  return { server, calls: two.calls, lines, saidOfHome, say: (text) => seed.message(chat, { text, from: bob, at: Date.now() - 60000 }) };
}

test('the model asked first is asked first, at its own address with its own key and size; a useful answer is heard and the one model is not asked', { timeout: 30000 }, async (t) => {
  const { server, calls, lines, saidOfHome, say } = await withHomeFirst(t, 'main-home-first', {});
  say('请于明天17:00前提交报表');
  const outcome = await server.engine.run();
  assert.deepEqual([outcome.sent, outcome.made], [1, 1], 'the to-do is made of the first model\'s answer');
  assert.equal(calls.length, 1, 'the one model is not asked once the first answered');
  const [{ url, init }] = calls;
  assert.deepEqual([url, init.headers.authorization, init.headers['x-api-key']], ['https://home.example/v1/chat/completions', 'Bearer made-up-home-key', undefined]);
  assert.equal(JSON.parse(init.body).max_tokens, 4096);
  const rows = server.db.prepare('SELECT status, model FROM ai_jobs').all();
  assert.deepEqual(rows.map((row) => ({ ...row })), [{ status: 'ok', model: 'Qwen4-made-up' }], 'the line names the model that answered');
  assert.deepEqual(saidOfHome(), [], 'a model that answered is not spoken of as passed over');
  assert.deepEqual(lines.find((line) => line.message === 'the models are asked in this order')?.data, { models: ['Qwen4-made-up', 'glm-5.4'] }, 'the order is written down at the start, as asked');
});

test('a model asked first that is out of reach is passed over to the one model in the same round, and said in the log without a key', { timeout: 30000 }, async (t) => {
  const { server, calls, lines, saidOfHome, say } = await withHomeFirst(t, 'main-home-first-down', { homeDown: true });
  say('请于明天17:00前提交报表');
  const before = Date.now();
  const outcome = await server.engine.run();
  const after = Date.now();
  assert.deepEqual([outcome.sent, outcome.made], [1, 1]);
  assert.deepEqual(calls.map((call) => call.url), ['https://home.example/v1/chat/completions', 'https://bigmodel.example/api/anthropic/v1/messages']);
  assert.deepEqual([calls[0].init.headers.authorization, calls[0].init.headers['x-api-key'], calls[1].init.headers.authorization, calls[1].init.headers['x-api-key']], ['Bearer made-up-home-key', undefined, undefined, 'made-up-glm-key'], 'each is asked with its own key and no other');
  assert.equal(JSON.parse(calls[0].init.body).messages[1].content, JSON.parse(calls[1].init.body).messages[0].content[0].text, 'and with the same question');
  assert.deepEqual(server.db.prepare('SELECT status, model FROM ai_jobs').all().map((row) => ({ ...row })), [{ status: 'ok', model: 'glm-5.4' }], 'one call of the day, under the model that answered');
  const said = saidOfHome();
  assert.equal(said.length, 1, 'the passed-over model is said once');
  assert.equal(said[0].message, 'a model asked first was of no use; the next one is asked');
  assert.deepEqual([said[0].data.kind, said[0].data.status, said[0].data.tookMs >= 0], ['network', 0, true]);
  // The rest is ten minutes of the clock, not one round (which is three minutes here), counted from somewhere inside the round that failed.
  const rest = said[0].data.restingUntil;
  assert.ok(rest - before >= REST_BASE_MS && rest - after <= REST_BASE_MS, `the rest runs from ${rest - before} to ${rest - after} milliseconds around now; ten minutes is ${REST_BASE_MS}`);
  const written = JSON.stringify(lines);
  assert.equal(written.includes('made-up-home-key') || written.includes('made-up-glm-key'), false, 'no key is ever written down');
  // While it rests, a later batch of the round goes straight to the one model.
  say('请于明天17:00前提交整改报告');
  await server.engine.run();
  assert.deepEqual(calls.slice(2).map((call) => call.url), ['https://bigmodel.example/api/anthropic/v1/messages']);
  // The passed-over try is written down as what it was, and said to the streams of events: it is what the page shows of the model.
  const kept = server.db.prepare('SELECT purpose, model_id AS modelId, model, kind, status FROM ai_passes').all().map((row) => ({ ...row }));
  assert.deepEqual([kept, said[0].data.modelId, server.models.store.list().models[0].id], [[{ purpose: 'extract', modelId: kept[0].modelId, model: 'Qwen4-made-up', kind: 'network', status: 0 }], kept[0].modelId, kept[0].modelId], 'by the id the page knows the model by');
  assert.equal(written.includes('made-up-home-key'), false);
  assert.deepEqual(server.models.chain.state().map((one) => [one.id, one.kind]), [[kept[0].modelId, 'network']]);
});

test('what becomes of the models is told to the streams of events, in the id of the model and nothing else', { timeout: 30000 }, async (t) => {
  const { server, say } = await withHomeFirst(t, 'main-models-events', {});
  const seen = [];
  const original = server.hub.publish;
  server.hub.publish = (event, data) => { seen.push({ event, data }); original(event, data); };
  say('请于明天17:00前提交报表');
  await server.engine.run();
  const home = server.models.store.list().models[0].id;
  assert.deepEqual(seen.filter((one) => one.event === 'ai.models'), [{ event: 'ai.models', data: { what: 'state', id: home } }], 'the model that answered is spoken of, by its id');
  assert.equal(JSON.stringify(seen).includes('made-up'), false);
});

test('a model asked first without a key is not asked, and that is said at the start', { timeout: 30000 }, async (t) => {
  const { server, calls, lines, saidOfHome, say } = await withHomeFirst(t, 'main-home-first-no-key', { homeKey: '' });
  say('请于明天17:00前提交报表');
  const outcome = await server.engine.run();
  assert.deepEqual(calls.map((call) => call.url), ['https://bigmodel.example/api/anthropic/v1/messages']);
  assert.equal(outcome.made, 1, 'the one model answered all the same');
  assert.deepEqual(saidOfHome().map((line) => line.message), ['a model asked first has no key and is not asked']);
  // With the one model left alone there is no order to write down: the log at the start is what it always was.
  assert.equal(lines.some((line) => line.message === 'the models are asked in this order'), false);
});

test('what the engine and the reminders say is told to the streams of events', { timeout: 30000 }, async () => {
  const { result: server } = await onFreePort('main-todo-events', (config) => startServer({ config, logger: silent }));
  const seen = [];
  const original = server.hub.publish;
  server.hub.publish = (event, data) => {
    seen.push({ event, data });
    original(event, data);
  };
  const seed = makeSeeder(server.db);
  const bob = seed.person('Bob');
  seed.person('Me', { self: true });
  const chat = seed.conversation({ title: 'Bob', type: 'single', peer: bob });
  // The round that was started when the workbench began to listen is let finish before a message arrives.
  await server.engine.run();
  seed.message(chat, { text: '请于本周五17:00前提交报表', from: bob, at: Date.now() - 60000 });
  server.db.prepare("INSERT INTO settings (key, value) VALUES ('todo.enabled', 'false')").run();
  await server.engine.run();
  assert.ok(seen.some((one) => one.event === 'todo.new'), 'a new to-do is published');
  // A reminder that came due is spoken of. It is written by hand as one already due, so that the test does not
  // depend on the hour at which it runs (in the quiet hours a new one would wait for half past seven).
  const made = server.db.prepare('SELECT id FROM todos ORDER BY id DESC LIMIT 1').get().id;
  server.db.prepare("INSERT INTO reminders (todo_id, kind, text, notify_at, status, created_at) VALUES (?, 'no_due', '', ?, 'pending', ?)").run(made, Date.now() - 1000, Date.now());
  server.reminders.tick();
  assert.ok(seen.some((one) => one.event === 'todo.due' && one.data.todoId === made), 'what is due is published');
  await server.stop();
});

test('the messages a sync wrote are scored for to-dos at once', { timeout: 30000 }, async () => {
  const { calls, createSync } = stubSync();
  const { result: server } = await onFreePort('main-todo-score', (config) => startServer({ config, logger: silent, createSync }));
  let scored = 0;
  server.engine.score = async () => {
    scored += 1;
    return 0;
  };
  try {
    calls.made[0].options.onEnd({ status: 'ok', written: 2, conversations: [] });
    for (let i = 0; i < 100 && scored === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(scored, 1, 'new messages are scored as soon as they are in');
    calls.made[0].options.onEnd({ status: 'ok', written: 0, conversations: [] });
    calls.made[0].options.onEnd({ status: 'error', written: 4, conversations: [] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(scored, 1, 'nothing new, or a run that failed, scores nothing');
  } finally {
    await server.stop();
  }
});

test('at a start, a turn of the asking page that was not answered when the workbench stopped is written as failed', async () => {
  const { result: server } = await onFreePort(
    'main-ask-settle',
    (config) => startServer({ config, logger: silent }),
    (config) => {
      // Three turns are in the database before the workbench starts: one that was being answered, one that waited, and one that was answered.
      const before = openDatabase(config.db.path);
      migrate(before);
      before.prepare("INSERT INTO ask_threads (kind, title, created_at, updated_at) VALUES ('lookup', '巡检记录', 1, 3)").run();
      const turn = before.prepare("INSERT INTO ask_turns (thread_id, at, question, request, status) VALUES (1, ?, ?, '{}', ?)");
      turn.run(1, '巡检记录几号交', 'working');
      turn.run(2, '带照片吗', 'waiting');
      before.prepare("INSERT INTO ask_turns (thread_id, at, question, request, status, answer) VALUES (1, 3, '几号', '{}', 'done', '答')").run();
      before.close();
    },
  );
  try {
    // Each keeps when it was asked, and asks for nothing of the day's count.
    assert.deepEqual(
      server.db.prepare('SELECT status, error, at FROM ask_turns ORDER BY id').all().map((row) => ({ ...row })),
      [
        { status: 'failed', error: 'restarted', at: 1 },
        { status: 'failed', error: 'restarted', at: 2 },
        { status: 'done', error: '', at: 3 },
      ],
    );
    assert.equal(server.asking.settle(), 0);
  } finally {
    await server.stop();
  }
});

test('the asking page goes with the workbench: made at the start, and asking for nothing once the workbench has stopped', async () => {
  const { result: server } = await onFreePort('main-ask-stop', (config) => startServer({ config, logger: silent }));
  try {
    // Nothing would be asked in this configuration: no model has a key.
    assert.equal(server.asking.ready(), false);
    assert.deepEqual([server.asking.state(), server.asking.today().asks], [{ busy: false, queued: 0 }, 0]);
  } finally {
    await server.stop();
  }
  assert.throws(() => server.asking.ask({ threadId: null, question: '巡检记录', request: { kind: 'lookup', channel: 'all', span: 'all' } }), (err) => err.status === 503 && err.code === 'asking unavailable');
});
