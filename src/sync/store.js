/**
 * Writes into the workbench's own database what the mapping made of an
 * archive.
 *
 * Nothing here decides where a transaction begins and ends: the sync does,
 * five thousand rows at a time. `inTransaction` is how it runs one. A message
 * is known by its key in its channel, and writing
 * it again replaces all of it, the attachments and the index included, so
 * that a row the archive rewrote in place is here what it is there. An
 * attachment written again takes the place, and the number, of the one it
 * replaces. The file id and the CDN address of an archive are not among the
 * columns and so never reach a row.
 *
 * The same statements write every channel: each row names its own, and a row
 * that names none is refused, not taken for the channel that happened to be
 * made first.
 */

/** The statements for one database, prepared once. */
const prepared = new WeakMap();

/**
 * Runs `work` in one write transaction of the workbench's own database: all
 * of it or none of it.
 *
 * The transaction takes the write at its start, and reads after. A
 * transaction that reads first and writes after is an upgrade of a read
 * transaction, and for an upgrade SQLite does not wait for another
 * connection's write: it answers "database is locked" at once, busy timeout
 * or none, and again when another connection has committed since the read.
 * A sync reads inside its transactions without meaning to. Its statements are
 * made the first time they are wanted, within a transaction already begun,
 * and making the two that write to the full-text table reads the database; a
 * batch reads the contacts it needs before it writes. The thread of the other
 * channel may be writing at that very moment: when the workbench starts, both
 * set about their first run together. With the write taken first, a run finds
 * it taken or free before it has read anything, waits for it as long as its
 * busy timeout says, and from then on nothing else commits in the middle of
 * what it read.
 *
 * @template T
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {() => T} work
 * @returns {T}
 */
export function inTransaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = work();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** The channel a row is written under. @param {{ channel?: unknown }} row @param {string} what the row is */
const channelOf = (row, what) => {
  if (typeof row.channel !== 'string' || row.channel === '') throw new TypeError(`a ${what} written by a sync names its channel`);
  return row.channel;
};

/** @param {import('node:sqlite').DatabaseSync} db */
function statements(db) {
  let made = prepared.get(db);
  if (made !== undefined) return made;
  made = {
    conversation: db.prepare(`
      INSERT INTO conversations (channel, ext_id, type, title, last_msg_at, updated_at, peer_id, new_since)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (channel, ext_id) DO UPDATE SET
        type = excluded.type,
        title = CASE WHEN excluded.title != '' THEN excluded.title ELSE conversations.title END,
        last_msg_at = max (conversations.last_msg_at, excluded.last_msg_at),
        peer_id = COALESCE (excluded.peer_id, conversations.peer_id),
        updated_at = excluded.updated_at
      RETURNING id
    `),
    person: db.prepare(`
      INSERT INTO people (channel, ext_id, name, dept, is_self)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (channel, ext_id) DO UPDATE SET
        name = CASE WHEN excluded.name != '' THEN excluded.name ELSE people.name END,
        dept = CASE WHEN excluded.dept != '' THEN excluded.dept ELSE people.dept END,
        is_self = max (people.is_self, excluded.is_self)
      RETURNING id
    `),
    message: db.prepare(`
      INSERT INTO messages (channel, conv_id, ext_uid, sender_id, sender_name, sent_at, type, text, meta_json, quote_json, mentions_json, at_me, is_self, is_revoked, html_sanitized, archive_id, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)
      ON CONFLICT (channel, ext_uid) DO UPDATE SET
        conv_id = excluded.conv_id,
        sender_id = excluded.sender_id,
        sender_name = excluded.sender_name,
        sent_at = excluded.sent_at,
        type = excluded.type,
        text = excluded.text,
        meta_json = excluded.meta_json,
        quote_json = excluded.quote_json,
        mentions_json = excluded.mentions_json,
        at_me = excluded.at_me,
        is_self = excluded.is_self,
        is_revoked = excluded.is_revoked,
        archive_id = excluded.archive_id,
        synced_at = excluded.synced_at
      RETURNING id
    `),
    clearAttachments: db.prepare('DELETE FROM attachments WHERE message_id = ?'),
    attachmentIds: db.prepare('SELECT id FROM attachments WHERE message_id = ? ORDER BY id'),
    attachment: db.prepare(`
      INSERT INTO attachments (message_id, kind, filename, ext, mime, size, md5, source, local_path, part_ref, cid, width, height)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    attachmentAgain: db.prepare(`
      UPDATE attachments SET kind = ?, filename = ?, ext = ?, mime = ?, size = ?, md5 = ?, source = ?, local_path = ?, part_ref = ?, cid = ?, width = ?, height = ?
      WHERE id = ?
    `),
    attachmentGone: db.prepare('DELETE FROM attachments WHERE id = ?'),
    clearIndex: db.prepare('DELETE FROM messages_fts WHERE rowid = ?'),
    index: db.prepare('INSERT INTO messages_fts (rowid, body, voice, ocr, quote_text, attach, person, conv) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    rekey: db.prepare(`UPDATE messages SET ext_uid = ? WHERE id = ? AND channel = ? AND NOT EXISTS (SELECT 1 FROM messages WHERE channel = ? AND ext_uid = ? AND id != ?)`),
  };
  prepared.set(db, made);
  return made;
}

/**
 * A conversation known by its id in its channel is written once. Whoever is
 * at the other end of a single chat, once known, stays known: a later write
 * that names no one (the refresh of the names from the archive's table) does
 * not take them away. The same for a name: a conversation the archive's table
 * knows without a name of its own keeps the name its messages gave it.
 *
 * `newSince`, when a row has it, is the floor under what is new in the
 * conversation (see `read/counts.js`), written as the conversation is made
 * and never lowered by a later write; zero is no floor.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ channel: string, extId: string, type: string, title: string, lastMsgAt: number, updatedAt: number, peerId?: number | null, newSince?: number }[]} rows
 * @returns {Map<string, number>} the external id of each conversation and the id it has here
 */
export function upsertConversations(db, rows) {
  const { conversation } = statements(db);
  const ids = new Map();
  for (const row of rows) ids.set(row.extId, Number(conversation.get(channelOf(row, 'conversation'), row.extId, row.type, row.title, row.lastMsgAt ?? 0, row.updatedAt, row.peerId ?? null, row.newSince ?? 0).id));
  return ids;
}

/**
 * A name or a department that is empty does not wipe what is there: a
 * message's snapshot may be blank where the table had one, and a contact met
 * in a message before the archive's table has them is given their department
 * by the next reading of the names.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ channel: string, extId: string, name: string, dept?: string, isSelf: 0 | 1 }[]} rows
 * @returns {Map<string, number>}
 */
export function upsertPeople(db, rows) {
  const { person } = statements(db);
  const ids = new Map();
  for (const row of rows) ids.set(row.extId, Number(person.get(channelOf(row, 'contact'), row.extId, row.name, row.dept ?? '', row.isSelf ? 1 : 0).id));
  return ids;
}

/**
 * Gives a message the key its archive keeps for it now. The archive of the
 * second channel does that to the owner's own send: it keeps the row under a
 * provisional key until the real one comes to it, and then the same row
 * carries that. Nothing else of the row moves: its id here, what the owner
 * chose for it, its arrival number. A key that another row has already is not
 * taken, and the row is left as it is.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ id: number | bigint, channel: string, key: string }} what
 */
export function rekeyMessage(db, { id, channel, key }) {
  statements(db).rekey.run(key, Number(id), channel, channel, key, Number(id));
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object[]} messages what a mapping gave for each row, each with its `channel`
 * @param {{ syncedAt: number }} options
 * @returns {number} how many messages were written
 */
export function upsertMessages(db, messages, { syncedAt }) {
  const s = statements(db);
  for (const message of messages) {
    const { id } = s.message.get(
      channelOf(message, 'message'),
      message.convId,
      message.extUid,
      message.senderId,
      message.senderName,
      message.sentAt,
      message.type,
      message.text,
      JSON.stringify(message.meta ?? {}),
      message.quote === null ? '' : JSON.stringify(message.quote),
      JSON.stringify(message.mentions ?? []),
      message.atMe ? 1 : 0,
      message.isSelf ? 1 : 0,
      message.isRevoked ? 1 : 0,
      message.archiveId,
      syncedAt,
    );
    // Written again is replaced whole: an attachment or a term left from before would be a lie about the message.
    // An attachment takes the place, and the number, of the one it replaces: the number is what a page asks a file by,
    // and a page may hold one while the look behind the cursor writes its message again.
    if (message.attachments.length === 0) {
      s.clearAttachments.run(id);
    } else {
      const kept = s.attachmentIds.all(id);
      message.attachments.forEach((a, place) => {
        const values = [a.kind, a.filename, a.ext, a.mime, a.size, a.md5, a.source, a.local_path, a.part_ref, a.cid, a.width, a.height];
        if (place < kept.length) s.attachmentAgain.run(...values, kept[place].id);
        else s.attachment.run(id, ...values);
      });
      for (const leftover of kept.slice(message.attachments.length)) s.attachmentGone.run(leftover.id);
    }
    s.clearIndex.run(id);
    s.index.run(id, message.fts.body, message.fts.voice, message.fts.ocr, message.fts.quote_text, message.fts.attach, message.fts.person, message.fts.conv);
  }
  return messages.length;
}

/** The columns of `sync_state`, by the name the rest of the workbench uses. */
const STATE = {
  cursor: { column: 'cursor', write: (value) => JSON.stringify(value ?? {}) },
  lastRunAt: { column: 'last_run_at' },
  lastOkAt: { column: 'last_ok_at' },
  lastError: { column: 'last_error' },
  status: { column: 'status' },
  progress: { column: 'progress' },
  detail: { column: 'detail', write: (value) => JSON.stringify(value ?? {}) },
};

/**
 * The state of one channel's sync, with the cursor and the detail read back
 * into objects. A channel nothing was written of is idle.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} channel
 * @returns {{ channel: string, cursor: object, lastRunAt: number, lastOkAt: number, lastError: string, status: string, progress: number, detail: object }}
 */
export function readSyncState(db, channel) {
  const row = db.prepare('SELECT cursor, last_run_at, last_ok_at, last_error, status, progress, detail FROM sync_state WHERE channel = ?').get(channel);
  const parse = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  };
  return {
    channel,
    cursor: row ? parse(row.cursor) : {},
    lastRunAt: row ? row.last_run_at : 0,
    lastOkAt: row ? row.last_ok_at : 0,
    lastError: row ? row.last_error : '',
    status: row ? row.status : 'idle',
    progress: row ? row.progress : 0,
    detail: row ? parse(row.detail) : {},
  };
}

/**
 * Writes the columns named, leaving the others as they are.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} channel
 * @param {Record<string, unknown>} patch
 */
export function writeSyncState(db, channel, patch) {
  const keys = Object.keys(patch).filter((key) => key in STATE);
  if (keys.length === 0) return;
  const columns = keys.map((key) => STATE[key].column);
  const values = keys.map((key) => (STATE[key].write ? STATE[key].write(patch[key]) : patch[key]));
  db.prepare(
    `INSERT INTO sync_state (channel, ${columns.join(', ')}) VALUES (?, ${columns.map(() => '?').join(', ')})
     ON CONFLICT (channel) DO UPDATE SET ${columns.map((column) => `${column} = excluded.${column}`).join(', ')}`,
  ).run(channel, ...values);
}
