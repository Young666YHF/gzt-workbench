import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createRemoteJWKSet } from 'jose';

import { openDatabase, migrate } from '../db/index.js';
import { appendStartupFailure, createLogger, sanitizeError } from '../logging/log.js';
import pkg from '../../package.json' with { type: 'json' };
import { appendAuditFile, recordAudit } from './audit.js';
import { createAccessVerifier } from './auth/access-jwt.js';
import { createLoginGate } from './auth/login.js';
import { pruneExpiredSessions } from './auth/session.js';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createEventHub } from './events.js';
import { createMemWatch } from './memwatch.js';
import { channelSettings, createChannelSync } from '../sync/channels.js';
import { groupSyncs } from '../sync/group.js';
import { startBackup } from './jobs/backup.js';
import { channelView } from './routes/system.js';
import { assertLoopbackBound } from './security.js';
import { createTodoEngine } from '../todo/engine.js';
import { wireModels } from '../ai/wire.js';
import { createAskEngine } from '../ask/engine.js';
import { createAskStore } from '../ask/store.js';
import { createReminders } from '../todo/reminders.js';

const MS_PER_DAY = 86_400_000;
const BYTES_PER_MB = 1_048_576;
const SIGNALS = ['SIGINT', 'SIGTERM'];
const BACKUP_SETTING = 'backup.last_at';

const now = () => Date.now();

function readSetting(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

function writeSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

/**
 * Maintenance mode is audited when it starts and once more when it expires.
 * Returns null when maintenance mode is not on; otherwise a handle with `cancel()`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ allowLocalUntil: number | null, now?: () => number, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} options
 */
export function auditMaintenanceMode(db, { allowLocalUntil, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  if (allowLocalUntil === null) return null;
  const write = (action) => {
    try {
      recordAudit(db, { at: now(), actor: 'system', action, detail: `until ${allowLocalUntil}` });
    } catch {
      // the database was already closed while shutting down
    }
  };
  write('maintenance.on');
  const timer = setTimer(() => write('maintenance.off'), Math.max(0, allowLocalUntil - now()));
  return { cancel: () => clearTimer(timer) };
}

/**
 * Opens the database, builds the app and listens on the configured address.
 * Refuses to keep running on any other address, and on a port that is taken.
 *
 * A sync is made for each channel that is on in the configuration, and the
 * channels are held in one hand (`../sync/group.js`): started together once
 * the workbench listens (see `main`), stopped together before the database
 * closes, and asked together by "sync now". `createSync` makes one channel's
 * sync from `{ channel, dbPath, archivePath, pollMs, latePollMs, logger,
 * audit, now, onEnd }`; the default is each channel's own.
 *
 * What the pages are told as it happens goes through one hub of events,
 * made here and returned as `hub`: each time a run of a channel's sync ends
 * the hub is told how that channel is going then, and that messages came in
 * it when any did. The streams that listen are ended before the server closes.
 *
 * @param {{ config: object, logger: { warn: Function, error: Function }, now?: () => number,
 *           onMemoryExit?: () => void, createSync?: Function }} options
 * @returns {Promise<{ app: import('fastify').FastifyInstance, db: import('node:sqlite').DatabaseSync,
 *   watch: object, sync: object, channels: string[], hub: object, models: object, asking: object, stop(): Promise<void> }>}
 *   `sync` is the hand that holds every channel's sync; `channels` their names, in the order the pages list them
 */
export async function startServer({ config, logger, now = Date.now, onMemoryExit = () => {}, createSync = createChannelSync }) {
  const db = openDatabase(config.db.path);
  const hub = createEventHub();
  /** The sync of each channel that is on. */
  const syncs = [];
  // Made once the database is migrated, and stopped on every way out, including a start that fails.
  let engine = null;
  let reminders = null;
  let asking = null;
  try {
    migrate(db);
    pruneExpiredSessions(db, now());

    // What goes wrong with a channel is audited as the system's doing, under that channel's name,
    // and lands in the monthly file like everything else that is audited.
    const audit = (action, detail, channel) => {
      const entry = { at: now(), actor: 'system', action, target: channel, ip: '', detail: String(detail).slice(0, 200) };
      recordAudit(db, entry);
      appendAuditFile(config.audit.dir, entry);
    };
    for (const { channel, archivePath, pollMs, latePollMs, mail } of channelSettings(config)) {
      // The sync of this channel, once it is made: the listener below asks it how the channel stands.
      let own = null;
      const onEnd = (outcome) => {
        hub.publish('sync.status', channelView(own.state(), now));
        if (outcome.status === 'ok' && outcome.written > 0) {
          hub.publish('message.new', { channel, added: outcome.written, conversationIds: outcome.conversations });
          // New messages are scored for to-dos as they come in; the round that asks the model runs on its own clock.
          void engine.score().catch((err) => logger.error('the scoring of new messages failed', { error: sanitizeError(err) }));
        }
        // Mail alone can change what the pages show without anything coming in: the server marked a mail read or
        // unread elsewhere, or dropped one. The lists that show read state are told, and nothing is scored for it.
        // A round that failed after it changed some is believed for that: what it changed stands in the database.
        if (outcome.restated > 0) hub.publish('mail.restated', { channel, changed: outcome.restated });
        // The original of a subject-only mail may arrive without any shown field changing. It is not new mail and is
        // not scored: only an open row that could not offer 下载原件 before reads itself again.
        if (outcome.originals > 0) hub.publish('mail.original', { channel, available: outcome.originals, conversationIds: outcome.conversations });
      };
      own = createSync({ channel, db, dbPath: config.db.path, archivePath, mail, logger, audit: (action, detail) => audit(action, detail, channel), now, pollMs, latePollMs, onEnd });
      syncs.push(own);
    }
    const sync = groupSyncs(syncs);

    // The finding of to-dos and what is said when one is due. They live in this thread, publish to the same hub of
    // events as the syncs, and are stopped before anything else when the workbench closes.
    //
    // The models are asked in the owner's order (the list is the page's, read again at every call): those that are on, have a key of their own and serve the purpose, and the last
    // of them whatever it answers. A model enabled without a key is not asked, and that is said. One that is of no use
    // is passed over at once, rests for longer each time, is written down and said too; the engine hears only the model
    // that answered. Where one model alone is asked, not one line of the log differs from before.
    const models = wireModels({ db, config, logger, hub, now });
    const { store } = models;
    const asked = store.list().models.filter((entry) => entry.enabled);
    for (const one of asked.slice(0, -1)) {
      if (!store.hasKey(one)) logger.warn('a model asked first has no key and is not asked', { model: one.model });
    }
    const usable = store.steps('extract');
    if (usable.length > 1) logger.info('the models are asked in this order', { models: usable.map((one) => one.model) });
    engine = createTodoEngine({
      db,
      config,
      llm: models.chain,
      now,
      publish: (event, data) => hub.publish(event, data),
      logger,
    });
    reminders = createReminders({ db, now, publish: (event, data) => hub.publish(event, data) });

    // The asking page (2026-12-22): a turn is kept first and answered in the background, one at a time, through the
    // same chain of models, for the purpose `ask`. What was left unanswered when the workbench last stopped is written
    // failed here, between the migration and the listening, and asks nothing of the day's allowance. It holds no timer:
    // it is stopped after the finding of to-dos, by giving up the call being made, and writes nothing after that.
    asking = createAskEngine({
      db,
      chain: models.chain,
      store: createAskStore(db),
      logger,
      hub,
      now,
      // The name a model of the list goes by on the page.
      labelOf: (id) => store.list().models.find((one) => one.id === id)?.label ?? '',
    });
    asking.settle();

    const watch = createMemWatch({
      ...config.memwatch,
      onWarn: (mb) => logger.warn('memory above the warning level', { rssMb: mb, warnMb: config.memwatch.warnMb }),
      onExit: () => {
        logger.warn('memory above the exit level: exiting so the watchdog starts a fresh process', { exitMb: config.memwatch.exitMb });
        onMemoryExit();
      },
      readRssMb: () => process.memoryUsage().rss / BYTES_PER_MB,
    });

    const entrance = config.publicEntrance;
    const access = createAccessVerifier({
      enabled: entrance.enabled,
      teamDomain: entrance.teamDomain,
      aud: entrance.aud,
      email: entrance.email,
      jwks: entrance.enabled ? createRemoteJWKSet(new URL(`${entrance.teamDomain}/cdn-cgi/access/certs`)) : { keys: [] },
    });

    const app = await buildApp({
      config,
      db,
      logger,
      access,
      loginGate: createLoginGate({ now }),
      now,
      runtime: { version: pkg.version, startedAt: now(), memwatch: () => watch.state() },
      staticDir: config.web.distDir,
      channels: () => sync.states(),
      hub,
      engine,
      reminders,
      // The list of the models and the chain that asks them: the system page keeps the one and watches the other.
      models,
      // The engine of the asking page: its addresses keep a turn and answer it in the background.
      asking,
      // "Sync now" is there to ask for when a channel can run now. Every channel is asked, and the answer is one of three words:
      // the runs were made ('done'), every channel was going on already ('busy'), or no channel can run on request ('unavailable').
      runSync: async () => {
        if (!syncs.some((one) => typeof one.runNow === 'function')) return 'unavailable';
        const outcomes = await sync.runNow();
        return outcomes.some((one) => one !== null) ? 'done' : 'busy';
      },
    });
    try {
      await app.listen({ host: config.host, port: config.port });
      assertLoopbackBound(app.server.address());
    } catch (err) {
      await app.close();
      throw err;
    }
    engine.start();
    reminders.start();

    // Asked for again, or twice at once: everything is closed once. The second time the database would be found closed, and that would be an error.
    let closing = null;
    return {
      app,
      db,
      watch,
      sync,
      // The names of the channels that have a sync, in the order the pages list them.
      channels: syncs.map((one) => one.state().channel),
      hub,
      engine,
      reminders,
      // The list of the models the page keeps, and the chain that asks them.
      models,
      asking,
      /**
       * Closes the workbench: the syncs, the app, and the database, in that order. Resolves with the same promise however many times it is asked for.
       * @rejects with the failure of a sync's stop, once the app and the database are closed all the same
       */
      stop() {
        closing ??= (async () => {
          // The thread of a run that is going on is ended first, and waited for, before its database closes under it.
          // When its stop fails, the workbench is closed all the same: left open it would keep its port and its file.
          // The failure is heard after everything is closed.
          // The asking page does not wait for the call it is making: it is given up, and what it was answering is written
          // failed at the next start.
          await engine.stop();
          asking.stop();
          reminders.stop();
          const failure = await sync.stop().then(
            () => null,
            (err) => err,
          );
          try {
            // The streams of events are ended by the app as it closes, before it waits for anything else.
            await app.close();
          } finally {
            db.close();
          }
          if (failure !== null) throw failure;
        })();
        return closing;
      },
    };
  } catch (err) {
    // What was made is stopped, each in its own time, before the database it may hold closes; a stop that throws, as it is called or
    // after a moment, does not keep the others from being stopped, nor the hub and the database from being closed.
    await engine?.stop();
    asking?.stop();
    reminders?.stop();
    await Promise.all(syncs.map((one) => Promise.resolve().then(() => one.stop?.()).catch(() => {})));
    hub.close();
    db.close();
    throw err;
  }
}

/** Arms one timer of `maxDays` days that calls `onExit` once. */
export function scheduleUptimeExit({ maxDays, setTimer = setTimeout, clearTimer = clearTimeout, onExit }) {
  const timer = setTimer(onExit, maxDays * MS_PER_DAY);
  return { clear: () => clearTimer(timer) };
}

/**
 * Process body: start the server, keep it healthy, stop it cleanly.
 * Resolves with the exit code: 0 after a normal stop, 1 when start-up failed.
 * @param {{ rootDir?: string, argv?: string[], createSync?: Function }} [options]
 * @returns {Promise<number>}
 */
export async function main({ rootDir = process.cwd(), argv = process.argv.slice(2), createSync } = {}) {
  let logger = { info() {}, warn() {}, error(msg, fields) { console.error(msg, fields ?? ''); }, close() {} };
  const timers = [];
  const signalHandlers = [];
  let server = null;
  let uptime = null;
  let maintenance = null;
  /** The backup going on, if any: ended before the workbench is. */
  let backupGoing = null;
  /** The writing down and the saying of that backup, once its thread is gone: waited for with it when the workbench stops. */
  let backupTask = null;
  let stopping = false;
  let finish = () => {};
  const stopped = new Promise((resolve) => { finish = resolve; });

  const stop = async (reason) => {
    if (stopping) return;
    stopping = true;
    for (const timer of timers) clearInterval(timer);
    for (const { signal, handler } of signalHandlers) process.removeListener(signal, handler);
    uptime?.clear();
    maintenance?.cancel();
    // The thread of a backup that is being made is ended first, and waited for with what is said of it. It reads the
    // database that is about to close; and how it ended is not to be written to the log after the workbench has stopped.
    if (backupGoing !== null) {
      await backupGoing.stop();
      await backupTask;
    }
    if (server) {
      try {
        await server.stop();
      } catch (err) {
        logger.error('stop failed', { error: sanitizeError(err) });
      }
    }
    logger.info('stopped', { reason });
    finish();
  };

  let config;
  let logOpen = false;
  try {
    config = loadConfig(rootDir, { argv });
    for (const dir of [path.dirname(config.db.path), config.logs.dir, config.audit.dir, config.backup.dir]) {
      mkdirSync(dir, { recursive: true });
    }
    logger = createLogger({ dir: config.logs.dir, maxBytes: config.logs.maxBytes, slots: config.logs.slots });
    logOpen = true;
    server = await startServer({ config, logger, now, onMemoryExit: () => stop('memory'), createSync });
  } catch (err) {
    const fields = { error: sanitizeError(err) };
    logger.error('startup failed', fields);
    // Until the log is open the reason exists only on the hidden console. It is
    // written to the log's default place as well, where the watchdog's note points.
    if (!logOpen) appendStartupFailure(path.join(rootDir, 'logs'), 'startup failed', fields);
    return 1;
  }
  logger.info('started', { version: pkg.version, host: config.host, port: config.port, pid: process.pid });

  // The channels are set going once the workbench listens: the first import
  // takes minutes, and the pages must answer meanwhile. A sync that cannot
  // even be started is one channel's loss: it is said here, and the workbench
  // goes on, with its handlers in place and able to stop.
  try {
    const started = server.sync.start(
      // A channel whose sync could not be started is said at once, once, in its own name: the others go on, and their first runs may take minutes.
      (outcome, place) => logger.error('the sync of the channels could not be started', { channel: server.channels[place], error: outcome.error }),
    );
    if (started && typeof started.catch === 'function') started.catch((err) => logger.error('the sync of the channels did not start', { error: sanitizeError(err) }));
  } catch (err) {
    logger.error('the sync of the channels could not be started', { error: sanitizeError(err) });
  }

  maintenance = auditMaintenanceMode(server.db, { allowLocalUntil: config.allowLocalUntil, now });
  timers.push(setInterval(() => server.watch.check(), config.memwatch.intervalMs));

  const backupIntervalMs = config.backup.intervalDays * MS_PER_DAY;
  // The copy is made in a thread of its own: on the main thread it would hold back every answer, the watchdog's health check included, for about five seconds at 150 MB.
  const backup = () => {
    if (backupGoing !== null) return;
    const week = Math.floor(now() / (7 * MS_PER_DAY));
    const running = startBackup({ dbPath: config.db.path, backupDir: config.backup.dir, slots: config.backup.slots, slotIndex: week });
    backupGoing = running;
    backupTask = (async () => {
      try {
        const result = await running.done;
        logger.info('backup written', { slot: result.slot, bytes: result.bytes });
        try {
          writeSetting(server.db, BACKUP_SETTING, now());
        } catch (err) {
          // Said and gone on with: with nothing written down, the next start makes the backup again, and that costs a copy.
          logger.warn('the backup was written but could not be written down', { error: sanitizeError(err) });
        }
      } catch (err) {
        // Ended by the stop, the thread did not fail: the next backup, when it is due, begins again.
        if (err.byStop === true) logger.info('backup stopped', { reason: sanitizeError(err) });
        else logger.error('backup failed', { error: sanitizeError(err) });
      } finally {
        backupGoing = null;
      }
    })();
  };
  if (now() - Number(readSetting(server.db, BACKUP_SETTING)) >= backupIntervalMs) backup();
  timers.push(setInterval(backup, backupIntervalMs));

  uptime = scheduleUptimeExit({ maxDays: config.uptime.maxDays, onExit: () => stop('uptime') });

  for (const signal of SIGNALS) {
    const handler = () => { void stop(signal); };
    process.once(signal, handler);
    signalHandlers.push({ signal, handler });
  }

  await stopped;
  logger.close();
  return 0;
}
