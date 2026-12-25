import { checkArchiveSchema as checkSchema, openArchive as openToRead } from '../open.js';

/**
 * The WeCom archive, read.
 *
 * It belongs to another project, which writes to it every quarter of an hour.
 * How it is opened, and what a downstream reader may not do, is written with
 * the opening every channel uses (`../open.js`): read only, a busy wait, no
 * `immutable=1`, no writing, no VACUUM, and the current Windows user.
 */

/** How this channel is named in what is said of its archive. */
const NAME = 'WeCom';

export { ArchiveSchemaError, ArchiveUnavailableError } from '../open.js';

/** The columns of `messages` as the archive's sync script makes them, in its order. */
export const ARCHIVE_MESSAGE_COLUMNS = [
  'id',
  'account_id',
  'source_table',
  'message_id',
  'server_id',
  'sequence',
  'conversation_id',
  'conversation_name',
  'sender_id',
  'sender_name',
  'send_time',
  'send_time_iso',
  'content_type',
  'msg_type',
  'flag',
  'is_revoked',
  'text',
  'quote_json',
  'mentions_json',
  'media_json',
  'local_path',
  'voice_text',
  'ocr_text',
  'fts_text',
  'synced_at',
];

/** The tables the import reads; one of them gone means the archive was changed under the workbench. */
const ARCHIVE_TABLES = ['accounts', 'users', 'conversations', 'messages'];

/**
 * What is read of a message row. The identifier columns hold 64-bit numbers,
 * some larger than a JavaScript number keeps exact: they come as text. The
 * index text of the archive is not read: the workbench builds its own.
 */
const MESSAGE_SELECT = `
  SELECT id, account_id, source_table, message_id, conversation_id, conversation_name,
         CAST (sender_id AS TEXT) AS sender_id, sender_name, send_time, msg_type, is_revoked,
         text, quote_json, mentions_json, media_json, local_path, voice_text, ocr_text, synced_at
  FROM messages`;

/**
 * Opens the archive to read only.
 * @param {string} file
 * @param {{ busyTimeoutMs?: number }} [options] how long a statement waits for a lock another program holds on the archive: the spec's fifteen seconds, unless a test that cannot wait says otherwise
 * @returns {import('node:sqlite').DatabaseSync}
 * @throws {ArchiveUnavailableError} when there is no file there; anything
 *   else SQLite says about the file (locked, not a database) is thrown as it is
 */
export function openArchive(file, { busyTimeoutMs } = {}) {
  return openToRead(file, { name: NAME, busyTimeoutMs });
}

/**
 * Says whether the archive still has what the import reads. Called before
 * every run: the archive belongs to another project, and a column of it
 * renamed is a reason to stop this channel, not the workbench.
 * @param {import('node:sqlite').DatabaseSync} archive
 * @throws {ArchiveSchemaError} naming what is gone
 */
export function checkArchiveSchema(archive) {
  checkSchema(archive, { name: NAME, tables: ARCHIVE_TABLES, columns: [['messages', ARCHIVE_MESSAGE_COLUMNS]] });
}

/** The largest row id of the archive's messages; 0 when there are none. @returns {number} */
export function maxMessageId(archive) {
  return Number(archive.prepare('SELECT max(id) AS top FROM messages').get().top ?? 0);
}

/** The ids of the accounts the archive holds, and nothing else of them: the other columns are key material. @returns {string[]} */
export function archiveAccounts(archive) {
  return archive.prepare('SELECT account_id FROM accounts ORDER BY account_id').all().map((row) => row.account_id);
}

/** When the archive's own sync last ran, as the archive notes it; null when it never did. @returns {string | null} */
export function lastSyncedAt(archive) {
  return archive.prepare('SELECT max(last_sync_at) AS at FROM accounts').get().at ?? null;
}

/**
 * The messages after the cursor, in the order of their row id. The cursor is
 * the row id alone, without the account: with it the planner scans every row
 * of the account and sorts, for 29 ms; without it, it walks the primary key
 * and takes 6.
 * @param {import('node:sqlite').DatabaseSync} archive
 * @param {number} afterId
 * @param {number} limit
 * @returns {IterableIterator<object>}
 */
export function newRows(archive, afterId, limit) {
  return archive.prepare(`${MESSAGE_SELECT} WHERE id > ? ORDER BY id LIMIT ?`).iterate(afterId, limit);
}

/**
 * The messages at or before the cursor whose `synced_at` is later than the
 * one remembered and not later than the moment the look ends with: rows the
 * archive rewrote in place, a transcript that came late, a message revoked.
 * `afterId` pages through them from the row after it, since they keep their
 * `synced_at` as they are read and the scan must not come round to them again.
 *
 * A look is of what the archive had written when it began (`tillSyncedAt`,
 * the newest moment in the archive then). Where it ends is set to the newest
 * moment it saw, and nothing written under a later moment, to a row the look
 * had already read, may be behind that: such a row is left for the next look.
 *
 * One run of the archive's own sync stamps everything it writes in that run
 * with the same moment, so a row taken back under a stamp the cursor already
 * knows is not "later". `withEqual` takes those rows too; the caller asks
 * for it only while the stamp is young enough for that run to be still going
 * on, or right after new rows came in under it.
 * @param {import('node:sqlite').DatabaseSync} archive
 * @param {number} afterId
 * @param {number} beforeId
 * @param {string} sinceSyncedAt
 * @param {string} tillSyncedAt
 * @param {number} limit
 * @param {boolean} [withEqual]
 * @returns {IterableIterator<object>}
 */
export function updatedRows(archive, afterId, beforeId, sinceSyncedAt, tillSyncedAt, limit, withEqual = false) {
  return archive
    .prepare(`${MESSAGE_SELECT} WHERE id > ? AND id <= ? AND synced_at ${withEqual ? '>=' : '>'} ? AND synced_at <= ? ORDER BY id LIMIT ?`)
    .iterate(afterId, beforeId, sinceSyncedAt, tillSyncedAt, limit);
}

/** The moment the archive last wrote a row with; '' when it holds no row. A whole scan of the table, as long as a look behind the cursor takes over its length: asked when a look begins, not at every run. @returns {string} */
export function lastWrittenAt(archive) {
  return archive.prepare('SELECT max(synced_at) AS at FROM messages').get().at ?? '';
}

/** Every conversation of the archive. @returns {IterableIterator<object>} */
export function allConversations(archive) {
  return archive.prepare('SELECT account_id, conversation_id, conv_type, name, remark, updated_at FROM conversations').iterate();
}

/** Every contact of the archive, the user id as text. @returns {IterableIterator<object>} */
export function allUsers(archive) {
  return archive
    .prepare('SELECT account_id, CAST (user_id AS TEXT) AS user_id, name, real_name, english_name, account, updated_at FROM users')
    .iterate();
}
