import { existsSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from './migrations.js';

/** Thrown for a database file the workbench must not run on. Nothing has been written to the file. */
export class DatabaseFileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DatabaseFileError';
  }
}

const MEMORY_DATABASE = ':memory:';
const BUSY_TIMEOUT_MS = 15000;
/** What SQLite answers when it gives up on a file: the pages do not add up, or it is no database at all. */
const DAMAGED = new Set([11, 26]);

/**
 * Whether an error code of SQLite means the file is damaged. node:sqlite hands
 * out the extended code, whose upper bits only say where it came from
 * (SQLITE_CORRUPT_VTAB is 11 plus 256): what means "damaged" is the low byte.
 * @param {number} code `errcode` of an error node:sqlite threw
 * @returns {boolean}
 */
export function isDamageCode(code) {
  return DAMAGED.has(code & 0xff);
}

/**
 * Opens a database and applies the connection settings the spec fixes:
 * WAL, foreign keys and a 15 second busy timeout.
 *
 * Before anything is written, the file is looked at through a connection that
 * cannot write, and refused if it is empty or damaged. Run on either, the
 * workbench would start and then lose what the file held, or fail on every
 * call: migrations were applied again on an empty file as if it were a new
 * one, and the weekly backup then copied that emptiness over a good backup.
 *
 * The look is read-only on purpose. A connection that can write puts the
 * write-ahead log into the file and removes it as it closes, even after it has
 * found the file damaged; what the file still held would be gone before anyone
 * could look at it. A read-only connection leaves the file and its log as
 * they were, and removes nothing as it closes. It does read the log's index,
 * and SQLite builds or refreshes that index (-shm) beside the file to do so:
 * a cache of what the log holds, made again from it whenever it is missing.
 *
 * A healthy database is never an empty file: SQLite writes its first page the
 * moment a database takes WAL mode. `PRAGMA quick_check` walks every page once,
 * about a millisecond and a half per megabyte. A database whose pages are still
 * all in its write-ahead log, as a process killed before its first checkpoint
 * leaves it, recovers and passes.
 *
 * A file that is merely locked is not damaged: the look waits for it, as long
 * as the busy timeout says, and if the lock stays, the error says "locked" and
 * is not passed off as damage, which would send the owner to a backup.
 *
 * A rollback-mode file with a hot journal is refused in the words of SQLite
 * (attempt to write a readonly database): rolling such a journal back means
 * writing. The workbench's own database is WAL and never has one.
 *
 * @param {string} path
 * @param {{ busyTimeoutMs?: number }} [options] `busyTimeoutMs`, for a test that cannot wait 15 seconds
 * @returns {DatabaseSync}
 * @throws {DatabaseFileError} for an empty or a damaged file
 */
export function openDatabase(path, { busyTimeoutMs = BUSY_TIMEOUT_MS } = {}) {
  if (path !== MEMORY_DATABASE && existsSync(path)) {
    if (statSync(path).size === 0) {
      throw new DatabaseFileError(
        'database file is empty (0 bytes); if it never held data, move the empty file to the Recycle Bin and start again, otherwise restore a backup (docs/ops.md)',
      );
    }
    lookAt(path, busyTimeoutMs);
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(`pragma busy_timeout = ${busyTimeoutMs}`);
    db.exec('pragma journal_mode = WAL');
    db.exec('pragma foreign_keys = ON');
  } catch (err) {
    try {
      db.close();
    } catch {
      // the connection could not be used anyway
    }
    throw err;
  }
  return db;
}

/**
 * The second connection to the workbench's database: the one the importing
 * thread opens, in the same process, a minute or less after the main thread
 * opened its own.
 *
 * It is the one case where the file is not looked at: the main thread's
 * connection is open on it, so the file cannot be empty, missing or swapped
 * for another under it, and a quick check of every page once a minute would
 * buy nothing. What every connection of the workbench has, this one has.
 * @param {string} path
 * @returns {DatabaseSync}
 */
export function openThreadConnection(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`pragma busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec('pragma foreign_keys = ON');
  } catch (err) {
    try {
      db.close();
    } catch {
      // the connection could not be used anyway
    }
    throw err;
  }
  return db;
}

/** Walks the pages of an existing file through a connection that cannot write. @throws {DatabaseFileError} */
function lookAt(path, busyTimeoutMs) {
  const look = new DatabaseSync(path, { readOnly: true });
  try {
    // A setting of the connection alone; it changes nothing in the file.
    look.exec(`pragma busy_timeout = ${busyTimeoutMs}`);
    let verdicts;
    try {
      verdicts = look.prepare('PRAGMA quick_check').all().map((row) => Object.values(row)[0]);
    } catch (err) {
      // Only a file SQLite declares beyond it is damage. A lock that stayed, a
      // permission, a disk error: each says so itself, for a file that may be well.
      if (!isDamageCode(err.errcode)) throw err;
      throw new DatabaseFileError(`database file is damaged and was left as it is; restore a backup (docs/ops.md): ${err.message}`);
    }
    const faults = verdicts.filter((verdict) => verdict !== 'ok');
    if (faults.length > 0) {
      throw new DatabaseFileError(`database file is damaged and was left as it is; restore a backup (docs/ops.md): ${faults.join('; ')}`);
    }
  } finally {
    look.close();
  }
}

/**
 * Applies every migration that has not been applied yet, one transaction each.
 * @param {DatabaseSync} db
 * @returns {{ applied: string[] }}
 */
export function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const done = new Set(db.prepare('SELECT id FROM schema_migrations').all().map((row) => row.id));
  const record = db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)');
  const applied = [];
  for (const { id, sql } of MIGRATIONS) {
    if (done.has(id)) continue;
    db.exec('BEGIN');
    try {
      db.exec(sql);
      record.run(id, Date.now());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    applied.push(id);
  }
  return { applied };
}
