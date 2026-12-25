import { parentPort, workerData } from 'node:worker_threads';

import { openThreadConnection } from '../../db/index.js';
import { sanitizeError } from '../../logging/log.js';
import { changedFile } from '../stamp.js';
import { openQmxArchive } from './archive.js';
import { FOLDER, FILES } from './files.js';
import { runQmxSync } from './sync.js';

/**
 * The thread that imports from the archive of Quantum Secret Message.
 *
 * It opens a second connection to the workbench's database, the one the main
 * thread already looked at and found well, runs one sync, and tells the main
 * thread how it went. It does not write the status of the channel: the main
 * thread does, from what it is told, so that a thread that is ended before it
 * can say anything is a failure on record all the same.
 *
 * It loads the program files anew at every run, and first of all makes sure
 * they are the ones the main thread started with (see `../stamp.js`): files
 * changed under a running workbench are not run against its database.
 *
 * Ended in the middle of a batch, as the watchdog or the memory limit may end
 * it, it loses the connection with the thread: the transaction is rolled back
 * by SQLite and the next connection can write at once.
 */
const port = parentPort;
let db = null;
try {
  if (workerData.codeStamp !== undefined) {
    const changed = changedFile(workerData.codeStamp, FOLDER, FILES);
    if (changed !== null) throw new Error(`the program files of the import changed under the workbench since it started (${changed}): restart the workbench`);
  }
  db = openThreadConnection(workerData.dbPath);
  const archive = openQmxArchive(workerData.archivePath, { busyTimeoutMs: workerData.busyTimeoutMs });
  try {
    const result = await runQmxSync({
      db,
      archive,
      latePollMs: workerData.latePollMs,
      onProgress: (progress) => port.postMessage({ type: 'progress', ...progress }),
    });
    port.postMessage({ type: 'done', ...result });
  } finally {
    archive.close();
  }
} catch (err) {
  // The words of the error as the log would keep them: no quoted content, 200 characters.
  port.postMessage({ type: 'failed', error: sanitizeError(err), name: err instanceof Error ? err.name : 'Error' });
} finally {
  if (db !== null) db.close();
}
