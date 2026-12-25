import { mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { migrate } from '../src/db/index.js';

export const TEST_ROOT = path.resolve('data/tmp/test');

/** A fixed-path fixture directory under data/tmp/test. Created if missing, never removed. */
export function fixture(name) {
  const dir = path.join(TEST_ROOT, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Makes `dir` empty, or as good as: every file in it is moved into `<dir>-left`, next to it, over what the run
 * before put there. Nothing is deleted, as no fixture is ever removed. For a test that looks for a file to be
 * absent: the run before it, or the run of a changed program, may have written that very file, and the second run
 * would then read what the first wrote. Folders inside `dir` are left where they are. A folder that does not
 * exist stays as it is.
 */
export function putAside(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // Nothing there yet.
  }
  const left = `${dir}-left`;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    mkdirSync(left, { recursive: true });
    renameSync(path.join(dir, entry.name), path.join(left, entry.name));
  }
}

/**
 * Makes `file` a database with nothing in it, as on a first start. Its
 * sidecars are zeroed and the file is cut to nothing, then a table is made and
 * dropped in it, which leaves it its first page and no table. Nothing is
 * deleted.
 *
 * It is made in place, never copied from an image the test files would share:
 * they start at the same moment, and each would find the image missing and set
 * about building it (released at one instant, 14 of 30 processes failed that
 * way with "database is locked"). The file is not left at zero bytes either:
 * the workbench refuses a database file that exists and is empty, because a
 * healthy one never is.
 */
export function freshDbFile(file) {
  // The folder too: on a fresh checkout nothing has made it yet, and the suite failed there.
  mkdirSync(path.dirname(file), { recursive: true });
  for (const suffix of ['-wal', '-shm']) writeFileSync(file + suffix, Buffer.alloc(0));
  writeFileSync(file, Buffer.alloc(0));
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE seed (x)');
  db.exec('DROP TABLE seed');
  db.close();
  return file;
}

export function migrated() {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  return db;
}

/** What the other thread keeps on the file. */
const HOLDS = {
  // Everything: readers are kept out too.
  exclusive: ['BEGIN EXCLUSIVE'],
  // A write begun and not committed. Readers are still let in.
  write: ['BEGIN IMMEDIATE'],
  // A read left open: only a step that needs the file to itself is kept waiting.
  read: ['BEGIN', 'SELECT count(*) FROM sqlite_master'],
};

/**
 * Holds a rollback-mode database file from another thread for `holdMs` in the
 * way `hold` names, so that a test can see what the workbench does with a file
 * it cannot have for the moment. Resolves once the hold is taken. The thread
 * is stopped with the test.
 * @param {import('node:test').TestContext} t
 * @param {string} file
 * @param {number} holdMs
 * @param {keyof typeof HOLDS} [hold]
 */
export function lockFileFromAnotherThread(t, file, holdMs, hold = 'exclusive') {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      `
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(workerData.file);
      for (const sql of workerData.hold) db.exec(sql);
      parentPort.postMessage('locked');
      setTimeout(() => { db.exec('ROLLBACK'); db.close(); }, workerData.holdMs);
      `,
      { eval: true, workerData: { file, holdMs, hold: HOLDS[hold] } },
    );
    worker.on('message', () => resolve(worker));
    worker.on('error', reject);
    t.after(() => worker.terminate());
  });
}
