import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Every local file the mail worker loads through imports; sync-stamp.test.js walks the graph and checks this list. */
export const FOLDER = path.dirname(fileURLToPath(import.meta.url));
export const FILES = [
  'worker.js',
  'sync.js',
  'client.js',
  'store.js',
  'files.js',
  'stamp-files.js',
  'parse.js',
  'html.js',
  '../store.js',
  '../stamp.js',
  '../../db/index.js',
  '../../db/migrations.js',
  '../../db/fts.js',
  '../../logging/log.js',
];
