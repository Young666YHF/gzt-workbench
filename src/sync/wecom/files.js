import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The program files the WeCom thread loads along its imports: its own, the
 * import, and what the import reads — the opening of the database and its
 * migrations included. Each run of the sync is a thread that loads them all
 * anew, and the main thread stamps them when the workbench starts (see
 * `../stamp.js`); a file missing from this list could be changed under a
 * running workbench without the thread noticing. `test/unit/sync-stamp.test.js`
 * walks the imports of the thread and holds this list to them.
 */

/** Where these files are. */
export const FOLDER = path.dirname(fileURLToPath(import.meta.url));

export const FILES = [
  'worker.js',
  'sync.js',
  'map.js',
  'archive.js',
  'files.js',
  '../store.js',
  '../json.js',
  '../stamp.js',
  '../open.js',
  '../../db/index.js',
  '../../db/migrations.js',
  '../../db/fts.js',
  '../../logging/log.js',
];
