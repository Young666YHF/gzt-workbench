import { parentPort, workerData } from 'node:worker_threads';

import { sanitizeError } from '../../logging/log.js';
import { runBackup } from './backup.js';

/**
 * The thread one backup is made in (see `startBackup`): it makes the copy and
 * tells the main thread how it went. It does not write down that the backup
 * was made: the main thread does, from what it is told, so that a thread ended
 * before it is done leaves no word of a backup that does not exist.
 *
 * It opens its own read-only connection to the file, as `runBackup` always
 * did; nothing else of the database is touched from here.
 */
const port = parentPort;
try {
  port.postMessage({ type: 'done', ...runBackup(workerData) });
} catch (err) {
  // The words of the error as the log would keep them: no quoted content, 200 characters.
  port.postMessage({ type: 'failed', error: sanitizeError(err) });
}
