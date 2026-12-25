import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/**
 * An archive of another project, opened to read.
 *
 * Every channel of the workbench reads an archive that belongs to somebody
 * else and is written to while the workbench runs. Each is opened to read
 * only and never told to do anything else; no file of it is moved, written or
 * removed. The owner's rules for a downstream reader are these: a busy wait,
 * no `immutable=1` (which would hide the newest commits in the write-ahead
 * log), no writing, no VACUUM, and the current Windows user, since only that
 * account may read the folder.
 */

/** How long a read waits for another program's lock, as everywhere else. */
const BUSY_TIMEOUT_MS = 15000;

/** The archive is not where the configuration says. */
export class ArchiveUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ArchiveUnavailableError';
  }
}

/** The archive no longer has a table or a column the import reads. */
export class ArchiveSchemaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ArchiveSchemaError';
  }
}

/**
 * Opens an archive to read only.
 * @param {string} file
 * @param {{ name: string, busyTimeoutMs?: number }} options `name` is how the
 *   channel is spoken of in an error (WeCom, QMX); `busyTimeoutMs` is how long
 *   a statement waits for a lock another program holds on the archive: fifteen
 *   seconds, unless a test that cannot wait says otherwise
 * @returns {import('node:sqlite').DatabaseSync}
 * @throws {ArchiveUnavailableError} when there is no file there; anything
 *   else SQLite says about the file (locked, not a database) is thrown as it is
 */
export function openArchive(file, { name, busyTimeoutMs = BUSY_TIMEOUT_MS } = {}) {
  if (typeof name !== 'string' || name === '') throw new TypeError('an archive is opened in the name of its channel');
  if (!existsSync(file)) throw new ArchiveUnavailableError(`the ${name} archive is not at ${file}`);
  const wait = Number.isSafeInteger(busyTimeoutMs) && busyTimeoutMs >= 0 ? busyTimeoutMs : BUSY_TIMEOUT_MS;
  const archive = new DatabaseSync(file, { readOnly: true });
  try {
    // Settings of this connection alone; none of them writes to the file.
    archive.exec(`pragma busy_timeout = ${wait}`);
    archive.exec('pragma query_only = ON');
    archive.exec('pragma temp_store = MEMORY');
  } catch (err) {
    archive.close();
    throw err;
  }
  return archive;
}

/**
 * Says whether the archive still has what the import reads. Called before
 * every run: the archive belongs to another project, and a column of it
 * renamed is a reason to stop this channel, not the workbench.
 * @param {import('node:sqlite').DatabaseSync} archive
 * @param {{ name: string, tables: string[], columns: [string, string[]][] }} options
 *   `tables` are read somewhere; `columns` names, for each table read by its
 *   columns, the ones the import reads
 * @throws {ArchiveSchemaError} naming what is gone
 */
export function checkArchiveSchema(archive, { name, tables, columns }) {
  const present = new Set(archive.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
  const goneTables = tables.filter((table) => !present.has(table));
  if (goneTables.length > 0) throw new ArchiveSchemaError(`the ${name} archive has lost its ${goneTables.join(', ')} table; this channel is off until the import is taught the new archive`);
  for (const [table, names] of columns) {
    const there = new Set(archive.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
    const goneColumns = names.filter((column) => !there.has(column));
    if (goneColumns.length > 0) throw new ArchiveSchemaError(`the ${name} archive has lost the column ${goneColumns.join(', ')} of ${table}; this channel is off until the import is taught the new archive`);
  }
}
