import { ArchiveSchemaError, checkArchiveSchema as checkSchema, openArchive as openToRead, ArchiveUnavailableError } from '../open.js';

/**
 * The archive of Quantum Secret Message, read.
 *
 * It belongs to the collector beside the workbench (collectors/qmx), which
 * writes to it every minute from what it receives, and may fill it with
 * history a few pages at a time. How it is opened, and what a
 * downstream reader may not do, is written with the opening every channel
 * uses (`../open.js`): read only, a busy wait, no `immutable=1`, no writing,
 * no VACUUM, and the current Windows user.
 *
 * What is read of it, and nothing more, follows the rules that project wrote
 * for what reads it (the fifth section of its README): the row id is the
 * cursor and is never a time — history brought in today gets a larger id
 * than a message of this morning — and a row may be written again in place
 * (an encrypted message first comes with no words and is filled in from the
 * application's side; a row cut short by a log is replaced whole), which is
 * what `updated_at` is for.
 */

/** How this channel is named in what is said of its archive. */
const NAME = 'QMX';

export { ArchiveSchemaError, ArchiveUnavailableError };

/** The tables the import reads; one of them gone means the archive was changed under the workbench. */
export const QMX_TABLES = ['me', 'people', 'conversations', 'messages'];

/** The columns of `messages` the import reads. */
export const QMX_MESSAGE_COLUMNS = ['id', 'message_uid', 'conversation_id', 'conversation_type', 'sender_id', 'sender_name', 'sent_time_ms', 'is_self', 'object_name', 'msg_type', 'text', 'at_me', 'extra_json', 'updated_at'];

/** The columns of the other tables the import reads, by table. */
const OTHER_COLUMNS = {
  me: ['user_id'],
  people: ['user_id', 'name', 'dept_name', 'position', 'updated_at'],
  conversations: ['conversation_id', 'conversation_type', 'name', 'updated_at'],
};

/** What is read of a message row. The index text of the archive is not read: the workbench builds its own. */
const MESSAGE_SELECT = `
  SELECT m.id, m.message_uid, m.conversation_id, m.conversation_type, m.sender_id, m.sender_name, m.sent_time_ms, m.is_self,
         m.object_name, m.msg_type, m.text, m.at_me, m.extra_json, m.updated_at
  FROM messages m`;

/**
 * Opens the archive to read only.
 * @param {string} file
 * @param {{ busyTimeoutMs?: number }} [options]
 * @returns {import('node:sqlite').DatabaseSync}
 * @throws {ArchiveUnavailableError} when there is no file there
 */
export function openQmxArchive(file, { busyTimeoutMs } = {}) {
  return openToRead(file, { name: NAME, busyTimeoutMs });
}

/**
 * Says whether the archive still has what the import reads. Called before
 * every run: the archive belongs to another project, and a column of it
 * renamed is a reason to stop this channel, not the workbench.
 * @param {import('node:sqlite').DatabaseSync} archive
 * @throws {ArchiveSchemaError} naming what is gone
 */
export function checkQmxSchema(archive) {
  checkSchema(archive, { name: NAME, tables: QMX_TABLES, columns: [['messages', QMX_MESSAGE_COLUMNS], ...Object.entries(OTHER_COLUMNS)] });
}

/** The largest row id of the archive's messages; 0 when there are none. @returns {number} */
export function maxMessageId(archive) {
  return Number(archive.prepare('SELECT max(id) AS top FROM messages').get().top ?? 0);
}

/** The newest moment any row says it was written, as the archive writes such a moment; '' when it holds no row. @returns {string} */
export function lastWrittenAt(archive) {
  return archive.prepare('SELECT max(updated_at) AS at FROM messages').get().at ?? '';
}

/**
 * The moment the name tables of the archive were last written to, as one
 * string: when it is not what the cursor remembers, they are read again.
 * @returns {string}
 */
export function namesStamp(archive) {
  const people = archive.prepare('SELECT max(updated_at) AS at FROM people').get().at ?? '';
  const conversations = archive.prepare('SELECT max(updated_at) AS at FROM conversations').get().at ?? '';
  return `${people}|${conversations}`;
}

/** The owner, by the id the archive knows them by; an empty id when the archive has not learned it. @returns {{ userId: string }} */
export function meOf(archive) {
  let userId = '';
  try {
    userId = archive.prepare('SELECT user_id FROM me LIMIT 1').get()?.user_id ?? '';
  } catch {
    // No table of the owner yet: the rows' own word of who sent them stands.
  }
  return { userId: typeof userId === 'string' ? userId : '' };
}

/**
 * The messages after the cursor, in the order of their row id.
 * @param {import('node:sqlite').DatabaseSync} archive
 * @param {number} afterId
 * @param {number} limit
 * @returns {IterableIterator<object>}
 */
export function newRows(archive, afterId, limit) {
  return archive.prepare(`${MESSAGE_SELECT} WHERE m.id > ? ORDER BY m.id LIMIT ?`).iterate(afterId, limit);
}

/**
 * The messages at or before the cursor that were written again: their
 * `updated_at` is at or after the moment remembered and at or before the
 * end of the look. Both ends are closed on purpose. The archive writes its
 * moments to the second, and one second can hold thousands of rows (a whole
 * history brought in at once); a look that got to the middle of such a
 * second, and was cut short there, must find the rest of it next time, and
 * so must a row written under the very second the last look ended on, but
 * after it had gone past. `afterId` is where a look got to; `beforeId` the
 * cursor, so that nothing new is read twice.
 * @param {import('node:sqlite').DatabaseSync} archive
 * @param {number} afterId
 * @param {number} beforeId
 * @param {string} sinceUpdatedAt
 * @param {string} tillUpdatedAt
 * @param {number} limit
 * @returns {IterableIterator<object>}
 */
export function updatedRows(archive, afterId, beforeId, sinceUpdatedAt, tillUpdatedAt, limit) {
  return archive
    .prepare(`${MESSAGE_SELECT} WHERE m.id > ? AND m.id <= ? AND m.updated_at >= ? AND m.updated_at <= ? ORDER BY m.id LIMIT ?`)
    .iterate(afterId, beforeId, sinceUpdatedAt, tillUpdatedAt, limit);
}

/** Every contact of the archive, as its table keeps them: a name and a department, never a phone number. @returns {IterableIterator<object>} */
export function allPeople(archive) {
  return archive.prepare('SELECT user_id, name, dept_name, position, updated_at FROM people').iterate();
}

/** Every conversation of the archive. @returns {IterableIterator<object>} */
export function allConversations(archive) {
  return archive.prepare('SELECT conversation_id, conversation_type, name, updated_at FROM conversations').iterate();
}

/**
 * When the small assistant last said it was handing messages over, as the
 * archive's health table notes it; null when there is none. Past ten minutes
 * the collecting has stopped (the spec's 6.3).
 * @returns {string | null}
 */
export function tapHeartbeat(archive) {
  try {
    return archive.prepare("SELECT last_heartbeat_at AS at FROM health WHERE component = 'tap'").get()?.at ?? null;
  } catch {
    return null;
  }
}
