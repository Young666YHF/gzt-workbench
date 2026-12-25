import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { createSync } from '../runner.js';
import { codeStamp } from '../stamp.js';
import { MAIL_AUTH_FAILED } from './client.js';
import { FOLDER, FILES } from './stamp-files.js';

/** The mail channel uses the common runner, but never spawns another worker after an authentication failure. */
export function createMailSync({ db, dbPath, mail, logger, audit, now, onEnd, setTimer, clearTimer, spawn }) {
  let authStopped = false;
  // Whether the log has been told that the server refuses an original: once while it lasts, and again when it begins again.
  let refusing = false;
  const make = spawn ?? ((data) => new Worker(path.join(FOLDER, 'worker.js'), { workerData: data }));
  const sync = createSync({
    channel: 'mail',
    db,
    dbPath,
    data: { mail },
    stamp: codeStamp(FOLDER, FILES),
    logger,
    audit,
    now,
    pollMs: mail.inboxPollMs,
    latePollMs: mail.otherPollMs,
    setTimer,
    clearTimer,
    spawn: (data) => {
      if (authStopped) throw new Error(MAIL_AUTH_FAILED);
      return make(data);
    },
    onEnd: (outcome) => {
      // A refused password is known by the sentence the client writes it from — one constant, on both sides of the
      // thread: the worker sends it, and the spawn above says it when no worker may be made any more.
      if (outcome.status === 'error' && outcome.error === MAIL_AUTH_FAILED) authStopped = true;
      if (outcome.status === 'ok' && outcome.refused > 0) {
        if (!refusing) logger?.warn('the server would not give the original of some mail', { refused: outcome.refused, messages: outcome.refusedMessages });
        refusing = true;
      } else {
        refusing = false;
      }
      onEnd?.(outcome);
    },
  });
  // What the system page shows of the channel, with what only this runner knows: that it stopped for good.
  const state = sync.state;
  return { ...sync, state: () => ({ ...state(), authStopped }) };
}
