import { sanitizeError } from '../logging/log.js';
import { readSyncState, writeSyncState } from './store.js';

/**
 * Keeps one channel of the workbench up to date with its archive.
 *
 * The main thread only starts a thread every minute and writes down how the
 * run went; the reading of the archive and the writing of the messages are
 * done in the thread (see the channel's `worker.js`), so that pages are
 * answered while an import of a quarter of a million rows is going on. A run
 * still going on is not overlapped. One that does not end in ten minutes is
 * ended.
 *
 * A run that fails is written to the audit once and not again while the
 * failure lasts; that it ended is written once. The owner reads the state on
 * the system page; the audit is for looking back.
 *
 * Each run is told to `onEnd` once when it ends, after its state is on
 * record: the page is shown what was written down, never the other way round.
 *
 * Nothing here is of one channel: which archive is read and how is the
 * thread's business, and the channel is only a name here — in the state, in
 * the log, in the audit and in what the thread is told.
 */

const DEFAULT_POLL_MS = 60000;
const DEFAULT_LATE_POLL_MS = 300000;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
/** How long a statement of the thread waits for a lock another program holds on the archive. */
const DEFAULT_BUSY_TIMEOUT_MS = 15000;
/** How many conversations a run may name to the page. */
const NAMED_CONVERSATIONS = 100;

/** How many of the originals the server would not give that one line of the log names. */
const MOST_REFUSED_SAID = 20;

/** Of what a thread says, the whole numbers, each once. How many of them are kept is the caller's to say. */
const wholeNumbers = (said) => (Array.isArray(said) ? [...new Set(said.filter((id) => Number.isSafeInteger(id) && id > 0))] : []);

/** What a thread names of conversations: whole numbers, each once, at most a hundred. */
function namedBy(said) {
  return wholeNumbers(said).slice(0, NAMED_CONVERSATIONS);
}

/**
 * @param {{ channel: string, db: import('node:sqlite').DatabaseSync, dbPath: string, data?: object, stamp: string,
 *           logger?: { info: Function, warn: Function }, audit?: (action: string, detail: string) => void,
 *           onEnd?: (outcome: object) => void,
 *           now?: () => number, pollMs?: number, latePollMs?: number, timeoutMs?: number, busyTimeoutMs?: number,
 *           spawn: (data: object) => import('node:worker_threads').Worker,
 *           setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} options
 *   `data` is what else the thread of this channel is told (where its archive is, for one);
 *   `stamp` is the stamp of the program files the thread will load, taken when the workbench started;
 *   `spawn` starts the thread of one run.
 */
export function createSync({
  channel,
  db,
  dbPath,
  data = {},
  stamp,
  logger = { info() {}, warn() {} },
  audit = () => {},
  onEnd = () => {},
  now = Date.now,
  pollMs = DEFAULT_POLL_MS,
  latePollMs = DEFAULT_LATE_POLL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
  spawn,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  if (typeof channel !== 'string' || channel === '') throw new TypeError('a sync is made in the name of its channel');
  if (typeof spawn !== 'function') throw new TypeError('a sync is given the way to start its thread');
  /** The run going on: its thread, the timer that ends it, the promise it resolves, and the promise of its end once it is being ended. */
  let current = null;
  let stopped = false;
  /**
   * 'ok' or 'error': what was last said in the audit. It begins with what the
   * state says, so that a failure written down before a restart is not said
   * again after it, and that it is over is said once. An error on record is a
   * failure that never ended, whatever the status says: "stopped" when the
   * workbench was stopped while the channel failed, or "running" when it was
   * killed while a run was going on. A run that ends well is the first to
   * wipe the error.
   */
  const stored = readSyncState(db, channel);
  let said = stored.status === 'error' || stored.lastError !== '' ? 'error' : null;
  /** Whether this process has put the failure of the moment into the log. */
  let logged = null;
  const polls = new Set();

  /**
   * Says how a run went, in the log and in the audit.
   *
   * The audit gets a change and only a change: once when a failure begins,
   * not again while it lasts, and once when it is over. Every minute a line
   * would be a flood in which the one that matters is lost. The log gets the
   * reason once for each process, so that whoever reads it after a restart in
   * the middle of a failure finds it there, near the start.
   *
   * A run is marked said before anything is written for it. A listener that
   * throws is not worth a crash, and must not have the same failure said
   * again with every run: found so with the real wiring, where a name that
   * was not imported put one row in the audit table every minute.
   */
  const say = (outcome) => {
    const status = outcome.status;
    const was = said;
    said = status;
    try {
      if (status === 'error') {
        if (logged !== 'error') {
          logged = 'error';
          logger.warn(`${channel} sync failed`, { how: outcome.how, error: outcome.error });
        }
        if (was !== 'error') audit('sync.error', `${channel} ${outcome.error}`.trim());
      } else if (status === 'ok') {
        logged = null;
        if (was === 'error') audit('sync.ok', channel);
      }
    } catch (err) {
      logger.warn(`${channel} sync could not be said in the audit`, { error: sanitizeError(err) });
    }
  };

  /** Writes down how a run went, says it, and tells the listener. A write that fails is said in the log and goes on: the next run writes over it. */
  const settle = (outcome) => {
    try {
      if (outcome.status === 'stopped') {
        writeSyncState(db, channel, { status: 'stopped' });
      } else {
        const ok = outcome.status === 'ok';
        writeSyncState(db, channel, ok ? { status: 'ok', lastOkAt: now(), lastError: '' } : { status: 'error', lastError: outcome.error });
        say(outcome);
      }
    } catch (err) {
      // Said from inside an event of the thread: thrown, it would bring the workbench down.
      logger.warn(`${channel} sync state could not be written`, { error: sanitizeError(err) });
    }
    told(outcome);
  };

  /**
   * Ends a run. When its thread is to be ended (a timeout, a stop), the thread
   * goes first and nothing is written until it is gone: a thread stopped in
   * the middle of a batch keeps the database until its connection goes with
   * it, and a write from the main thread would wait on it, with everything
   * else on that thread waiting with it.
   *
   * While the thread is being ended the run is still the current one: no
   * other run begins, and what the thread says as it goes is not read.
   *
   * A run is ended once. Of a run that is being ended already (its time is
   * up, and the workbench is stopped meanwhile; or the stop is asked for
   * twice) the promise of that end is given, so that whoever asks waits for
   * the thread to be gone and for how the run ended to be on record.
   *
   * Resolves with the outcome, or with null when this run is not the one going on.
   */
  const endRun = (mine, outcome, endTheThread) => {
    if (current !== mine) return Promise.resolve(null);
    if (mine.ending !== null) return mine.ending;
    // On record before anything is done: the thread, ended here, says that it went while it is being ended, and that must not end the run a second time.
    let ended;
    mine.ending = new Promise((resolve) => {
      ended = resolve;
    });
    void (async () => {
      clearTimer(mine.timer);
      const worker = mine.worker;
      if (endTheThread && worker) {
        try {
          await worker.terminate();
        } catch (err) {
          logger.warn(`${channel} sync thread could not be ended`, { error: sanitizeError(err) });
        }
      }
      current = null;
      settle(outcome);
      mine.resolve(outcome);
      ended(outcome);
    })();
    return mine.ending;
  };

  /** Says a run ended to the listener. A listener that throws costs a line in the log, and must not keep the run from ending. */
  const told = (outcome) => {
    try {
      onEnd(outcome);
    } catch (err) {
      logger.warn(`${channel} sync could not be told that a run ended`, { error: sanitizeError(err) });
    }
  };

  /** One run, in a thread. Resolves with null when one is going on or the sync is stopped. Never throws, never rejects. */
  const run = () => {
    if (stopped || current !== null) return Promise.resolve(null);
    try {
      writeSyncState(db, channel, { status: 'running', lastRunAt: now() });
    } catch (err) {
      const outcome = { status: 'error', how: 'not started', conversations: [], error: sanitizeError(err) };
      say(outcome);
      told(outcome);
      return Promise.resolve(outcome);
    }
    return new Promise((resolve) => {
      let worker = null;
      const mine = { get worker() { return worker; }, timer: 0, resolve, ending: null };
      const timer = setTimer(() => {
        // A run that did not end in time: the thread goes first, then its end is written down.
        void endRun(mine, { status: 'error', how: 'timeout', conversations: [], error: `stopped: the run did not end within ${Math.round(timeoutMs / 1000)} seconds` }, true);
      }, timeoutMs);
      mine.timer = timer;
      current = mine;
      // Only what this thread says ends this run. A thread whose run is over
      // still says good-bye, and that may be heard after the next one began.
      const endMine = (outcome) => {
        void endRun(mine, outcome, false);
      };
      try {
        worker = spawn({ ...data, dbPath, latePollMs, busyTimeoutMs, codeStamp: stamp });
      } catch (err) {
        endMine({ status: 'error', how: 'not started', conversations: [], error: sanitizeError(err) });
        return;
      }
      // What the thread says of copies whose read state changed in its round: a whole number that is not below zero, and nothing when the thread says nothing.
      const restatedOf = (said) => (said.restated === undefined ? {} : { restated: Number.isSafeInteger(said.restated) && said.restated > 0 ? said.restated : 0 });
      // An original becoming available is not new mail: it asks only an already-open, wordless row to read itself again.
      const originalsOf = (said) => (said.originals === undefined ? {} : { originals: Number.isSafeInteger(said.originals) && said.originals > 0 ? said.originals : 0 });
      worker.on('message', (message) => {
        // Of what the thread says, only how the run went and the conversations are passed on.
        if (message?.type === 'done') {
          // What only the mail's thread says, and only when it says it: how many copies changed their read state (the pages
          // read their lists again for it), and the originals the server would not give — how many of them, however many
          // there are, and the first twenty named, for one line of the log.
          const refused = wholeNumbers(message.refusedMessages);
          endMine({ status: 'ok', how: 'done', written: message.written, lateScanned: message.lateScanned, caughtUp: message.caughtUp, ...restatedOf(message), ...originalsOf(message), ...(refused.length === 0 ? {} : { refused: refused.length, refusedMessages: refused.slice(0, MOST_REFUSED_SAID) }), conversations: namedBy(message.conversations) });
        } else if (message?.type === 'failed') {
          // A round that failed after it changed what is read says so too: what it changed stands in the database.
          endMine({ status: 'error', how: 'failed', conversations: [], error: String(message.error || 'the sync failed'), ...restatedOf(message) });
        }
      });
      worker.on('error', (err) => endMine({ status: 'error', how: 'crashed', conversations: [], error: sanitizeError(err) }));
      worker.on('exit', (code) => endMine({ status: 'error', how: 'exited', conversations: [], error: `the thread ended with code ${code} before it was done` }));
    });
  };

  const arm = () => {
    if (stopped) return;
    const id = setTimer(() => {
      polls.delete(id);
      run().then(arm);
    }, pollMs);
    polls.add(id);
  };

  return {
    channel,
    /** Runs at once, and a minute after each run ends, until stopped. Resolves with the outcome of the first run. */
    start() {
      stopped = false;
      const first = run();
      first.then(arm);
      return first;
    },
    /** Runs now when no run is going on. Resolves with the outcome, or with null. */
    runNow: run,
    /**
     * No run is started again, and the one going on is ended: its thread first,
     * then the state. The promise is kept once the state says how the run
     * ended, "stopped" or by its time having been up; until then the database
     * must stay open.
     */
    stop() {
      stopped = true;
      for (const id of polls) clearTimer(id);
      polls.clear();
      if (current === null) return Promise.resolve();
      return endRun(current, { status: 'stopped', how: 'stopped', conversations: [] }, true);
    },
    /** What the system page shows of the channel. */
    state: () => readSyncState(db, channel),
  };
}
