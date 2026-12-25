import { parentPort, workerData } from 'node:worker_threads';
import { sanitizeError } from '../../logging/log.js';
import { changedFile } from '../stamp.js';
import { FOLDER, FILES } from './stamp-files.js';
import { runMailSync } from './sync.js';

// The worker owns one database connection and one IMAP connection through runMailSync, and no status is written here.
try {
  if (workerData.codeStamp !== undefined) {
    const changed = changedFile(workerData.codeStamp, FOLDER, FILES);
    if (changed !== null) throw new Error(`the program files of the import changed under the workbench since it started (${changed}): restart the workbench`);
  }
  const result = await runMailSync({ config: workerData.mail, password: workerData.mail.clientPassword, dbPath: workerData.dbPath });
  parentPort.postMessage({ type: 'done', ...result });
} catch (err) {
  // What crosses the thread is the sentence as the log would keep it, the name of the error, and — of the mail's round —
  // how many copies it had changed of read state before it failed. The sentence of a refused password is written from one
  // constant that the runner holds as well: that is how it is known there.
  parentPort.postMessage({ type: 'failed', error: sanitizeError(err), name: err instanceof Error ? err.name : 'Error', ...(Number.isSafeInteger(err?.restated) && err.restated > 0 ? { restated: err.restated } : {}) });
}
