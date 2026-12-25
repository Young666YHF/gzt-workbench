import { readSyncState } from '../../sync/store.js';
import { firstNew, MOST_NEW, NEW_OF } from './counts.js';
import { RefusedError } from './errors.js';
import { limitOf, listKeyOf, parseListCursor } from './paging.js';

/**
 * Conversations for the pages: what a page shows of one (the list, the head
 * of its messages), the list of them, what the owner chooses for one (pinned,
 * muted, its category), and where it was read to.
 *
 * The summary is read in one statement: the conversation's own columns, how
 * many messages are new in it (counted by `counts.js`), and its last message.
 */

/**
 * The name of the file the message `m` is: of its first attachment that is a
 * file; or, for a file that is not on this computer (Quantum Secret Message
 * keeps nothing of its files), the name the channel keeps of it in `meta`.
 */
const FILE_OF =
  "COALESCE ((SELECT a.filename FROM attachments a WHERE a.message_id = m.id AND a.kind = 'file' ORDER BY a.id LIMIT 1), CASE WHEN json_valid (m.meta_json) THEN json_extract (m.meta_json, '$.filename') END, '')";

/**
 * The conversation's last message, whatever its type: what a list shows under
 * its title. With the name of its file when it is one, so that a list can
 * name it. `c` is the conversation.
 */
const LAST_OF = `(SELECT json_object ('id', m.id, 'type', m.type, 'text', substr (m.text, 1, 120), 'senderName', COALESCE (NULLIF (p.name, ''), m.sender_name), 'sentAt', m.sent_at, 'isSelf', m.is_self, 'isRevoked', m.is_revoked, 'filename', ${FILE_OF}) FROM messages m LEFT JOIN people p ON p.id = m.sender_id WHERE m.conv_id = c.id ORDER BY m.sent_at DESC, m.id DESC LIMIT 1)`;

/** The columns of the summary: the conversation's own, its count of what is new, and its last message. `c` is the conversation. */
const SUMMARY_COLUMNS = `c.id, c.channel, c.type, c.title, c.pinned, c.muted, c.category_id, c.last_read_at, c.last_msg_at, ${NEW_OF} AS new_count, ${LAST_OF} AS last`;

/** One conversation by its id. */
const SUMMARY_SELECT = `SELECT ${SUMMARY_COLUMNS} FROM conversations c`;

/**
 * The last message as the statement gives it: a JSON object, or null when there is none.
 * @param {unknown} text
 * @returns {{ id: number, type: string, text: string, senderName: string, sentAt: number, isSelf: number, isRevoked: number, filename: string } | null}
 *   `filename` is the name of its file when it is one and the name is known; '' otherwise
 */
function lastMessageOf(text) {
  if (typeof text !== 'string' || text === '') return null;
  try {
    const last = JSON.parse(text);
    if (last === null || typeof last !== 'object') return null;
    return {
      id: Number(last.id),
      type: String(last.type),
      // Cut to a hundred and twenty characters; a list shows the beginning of it.
      text: String(last.text).slice(0, 120),
      senderName: String(last.senderName ?? ''),
      sentAt: Number(last.sentAt),
      isSelf: last.isSelf,
      isRevoked: last.isRevoked,
      filename: String(last.filename ?? ''),
    };
  } catch {
    return null;
  }
}

/**
 * @param {object} row a row of `SUMMARY_SELECT`
 * @returns {{ id: number, channel: string, type: string, title: string, pinned: number, muted: number, categoryId: number | null,
 *            lastMsgAt: number, lastReadAt: number, newCount: number,
 *            lastMessage: { id: number, type: string, text: string, senderName: string, sentAt: number, isSelf: number, isRevoked: number, filename: string } | null }}
 */
export function conversationSummary(row) {
  return {
    id: Number(row.id),
    channel: row.channel,
    type: row.type,
    title: row.title,
    pinned: row.pinned,
    muted: row.muted,
    categoryId: row.category_id ?? null,
    lastMsgAt: Number(row.last_msg_at),
    lastReadAt: Number(row.last_read_at),
    // As far as one conversation is shown to have: a page says "more" beyond it.
    newCount: Math.min(Number(row.new_count), MOST_NEW),
    lastMessage: lastMessageOf(row.last),
  };
}

/**
 * One conversation by its id, or null when there is none.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 */
export function conversationById(db, id) {
  const row = db.prepare(`${SUMMARY_SELECT} WHERE c.id = ?`).get(id);
  return row === undefined ? null : conversationSummary(row);
}

const isSet = (value) => value !== undefined && value !== null && value !== '';
/** What a state of the list means for a row of the summary. */
const STATES = { unread: 'new_count > 0', unmuted: 'muted = 0', pinned: 'pinned = 1' };

/**
 * A page of the list of conversations: the pinned ones first, the rest by
 * the time of their last message, newest first, and by id where two share
 * that time. `next` is the cursor of the last one on the page, or null at
 * the end of the list.
 *
 * Narrowed by channel, by type, by category, by a word in the title (the
 * Latin letters in any case) and by state: `unread` (something new in it),
 * `unmuted`, `pinned`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ channel?: string, type?: string, categoryId?: number, q?: string, state?: string, limit?: number, cursor?: string }} [filters]
 * @returns {{ items: ReturnType<typeof conversationSummary>[], next: string | null }}
 * @throws {RangeError} when `cursor` is not one of the list's
 */
export function listConversations(db, { channel, type, categoryId, q, state = 'all', limit, cursor } = {}) {
  const pieces = [];
  const params = [];
  const equal = (piece, value) => {
    pieces.push(piece);
    params.push(value);
  };
  if (isSet(channel)) equal('c.channel = ?', channel);
  if (isSet(type)) equal('c.type = ?', type);
  if (isSet(categoryId)) equal('c.category_id = ?', categoryId);
  if (isSet(q)) equal('instr (lower (c.title), lower (?)) > 0', String(q));
  const where = pieces.map((piece) => `(${piece})`).join(' AND ');

  const after = isSet(cursor) ? parseListCursor(cursor) : null;
  if (isSet(cursor) && after === null) throw new RefusedError('a cursor');
  // The state is a condition on the count of what is new, which is a column of the summary: it is asked of the summary.
  const outer = [];
  if (Object.hasOwn(STATES, state)) outer.push(STATES[state]);
  if (after !== null) outer.push('(pinned, last_msg_at, id) < (?, ?, ?)');
  const sql = `SELECT * FROM (SELECT ${SUMMARY_COLUMNS} FROM conversations c${where === '' ? '' : ` WHERE ${where}`})${
    outer.length === 0 ? '' : ` WHERE ${outer.join(' AND ')}`
  } ORDER BY pinned DESC, last_msg_at DESC, id DESC LIMIT ?`;
  const size = limitOf(limit);
  const found = db.prepare(sql).all(...params, ...(after === null ? [] : [after.pinned, after.lastMsgAt, after.id]), size + 1);
  const page = found.slice(0, size);
  const last = page.at(-1);
  return { items: page.map((row) => conversationSummary(row)), next: found.length > size ? listKeyOf(last.pinned, last.last_msg_at, last.id) : null };
}

/**
 * What the page of a conversation says of it beside its messages: how many
 * messages and files it holds, and the first of the messages that are new in
 * it (where "last read here" is drawn). Null when there is no such conversation.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 */
export function conversationDetail(db, id) {
  const conversation = conversationById(db, id);
  if (conversation === null) return null;
  const messageCount = Number(db.prepare('SELECT count(*) AS n FROM messages WHERE conv_id = ?').get(id).n);
  const attachmentCount = Number(db.prepare('SELECT count(*) AS n FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.conv_id = ?').get(id).n);
  return { conversation, messageCount, attachmentCount, firstNew: firstNew(db, conversation) };
}

/**
 * Changes what the owner chose for a conversation: whether it is pinned,
 * whether it is muted, and its category (null for none). Only what is named
 * is changed. A category that does not exist is refused by the database.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {{ pinned?: 0 | 1, muted?: 0 | 1, categoryId?: number | null }} [changes] at least one
 * @returns {ReturnType<typeof conversationSummary> | null} null when there is no such conversation
 */
export function patchConversation(db, id, { pinned, muted, categoryId } = {}) {
  const sets = [];
  const values = [];
  if (pinned !== undefined) {
    sets.push('pinned = ?');
    values.push(pinned);
  }
  if (muted !== undefined) {
    sets.push('muted = ?');
    values.push(muted);
  }
  if (categoryId !== undefined) {
    sets.push('category_id = ?');
    values.push(categoryId);
  }
  if (sets.length === 0) return conversationById(db, id);
  const changed = db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  return Number(changed.changes) === 0 ? null : conversationById(db, id);
}

/**
 * How far the sync of a channel has got: what a conversation is read to when
 * the owner opens it. 0 for a channel that was never synced.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} channel
 */
export function topSeq(db, channel) {
  const lastId = readSyncState(db, channel).cursor.lastId;
  return Number.isSafeInteger(lastId) && lastId > 0 ? lastId : 0;
}

/**
 * Notes that the owner has read the conversation up to `seq`, at `at`, and
 * at least to the newest message that is in it: the sync's own place can be
 * behind what is there, as while the archive is read again. Both only move
 * forward: read again from an earlier place, or at an earlier time, changes
 * nothing. Null when there is no such conversation.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {{ seq: number, at: number }} where
 * @returns {{ readSeq: number, lastReadAt: number } | null}
 */
export function markRead(db, id, { seq, at }) {
  const changed = db
    .prepare(
      `UPDATE conversations SET read_seq = max (read_seq, max (?, (SELECT COALESCE (max (archive_id), 0) FROM messages WHERE conv_id = conversations.id))),
         last_read_at = max (last_read_at, ?) WHERE id = ?`,
    )
    .run(seq, at, id);
  if (Number(changed.changes) === 0) return null;
  const row = db.prepare('SELECT read_seq, last_read_at FROM conversations WHERE id = ?').get(id);
  return { readSeq: Number(row.read_seq), lastReadAt: Number(row.last_read_at) };
}
