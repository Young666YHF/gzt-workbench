import { conversationById } from './conversations.js';
import { NEW_RULE } from './counts.js';
import { RefusedError } from './errors.js';
import { filterSql } from './filters.js';
import { DEFAULT_LIMIT, limitOf } from './paging.js';
import { CONVERSATION_COLUMNS, conversationBrief, loadMessages, MESSAGE_COLUMNS, MESSAGE_FROM, MESSAGE_SELECT } from './view.js';

/**
 * Reading messages for the pages: a conversation's messages page by page, the
 * feed of everything, and one message.
 *
 * Messages are ordered by the time they were sent, and by their id only where
 * two were sent in the same second. A page is cut by a key of those two, which
 * is what the page hands back as the place to begin the next one: nothing is
 * skipped and nothing comes twice, whatever is added meanwhile, because a
 * message that arrives later with an older time simply belongs to an earlier
 * page.
 */

const isGiven = (value) => value !== undefined && value !== null && value !== '';

/** A key as the pages hand it back: the time in milliseconds, a dot, the id. */
const KEY = /^(\d{1,15})\.(\d{1,9})$/;

/** The key of a message: where a page is cut. @param {{ sent_at: number, id: number }} row */
export const keyOf = (row) => `${row.sent_at}.${row.id}`;

/**
 * @param {unknown} text
 * @returns {{ sentAt: number, id: number } | null} null for anything that is not a key
 */
export function parseKey(text) {
  if (typeof text !== 'string') return null;
  const match = KEY.exec(text);
  return match === null ? null : { sentAt: Number(match[1]), id: Number(match[2]) };
}

const keyOrRefuse = (text) => {
  const key = parseKey(text);
  if (key === null) throw new RefusedError('a cursor');
  return key;
};

/** The messages of one conversation with a key below or above another, in the order of their key, at most `count`. */
const olderThan = (db) => db.prepare('SELECT id, sent_at FROM messages WHERE conv_id = ? AND (sent_at, id) < (?, ?) ORDER BY sent_at DESC, id DESC LIMIT ?');
const newerThan = (db) => db.prepare('SELECT id, sent_at FROM messages WHERE conv_id = ? AND (sent_at, id) > (?, ?) ORDER BY sent_at ASC, id ASC LIMIT ?');
const newestOf = (db) => db.prepare('SELECT id, sent_at FROM messages WHERE conv_id = ? ORDER BY sent_at DESC, id DESC LIMIT ?');

/** The whole rows of the messages of these keys, in the order of the keys. */
function rowsOf(db, keys) {
  if (keys.length === 0) return [];
  const marks = keys.map(() => '?').join(', ');
  const byId = new Map(db.prepare(`${MESSAGE_SELECT} WHERE m.id IN (${marks})`).all(...keys.map((key) => key.id)).map((row) => [Number(row.id), row]));
  return keys.map((key) => byId.get(key.id)).filter((row) => row !== undefined);
}

/**
 * One page of a conversation's messages, from old to new.
 *
 * Without a key, the page is the newest `limit` messages. With `before`, the
 * messages older than that key. With `after`, the messages newer than that
 * key: the page that follows the one whose end it names. With `around`, the
 * message of that id with as many before it as after; a side that is short,
 * because the message is near an end of the conversation, leaves its room to
 * the other, so that the page is whole wherever the message is. `more` says
 * where the page before begins and where the page after begins, or that
 * there is none; of a page asked for after a key, nothing is said of the page
 * before: that is the one it came from.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ conversationId: number, before?: string, around?: number, after?: string, limit?: number, hasFile: (file: string) => boolean }} options
 * @returns {{ conversation: object, items: object[], more: { before: string | null, after: string | null } } | null}
 *   null when there is no such conversation, or when `around` names a message that is not in it
 * @throws {RangeError} when `before` or `after` is not a key
 */
export function messagesPage(db, { conversationId, before, around, after, limit, hasFile }) {
  const size = limitOf(limit);
  const conversation = conversationById(db, conversationId);
  if (conversation === null) return null;

  if (isGiven(around)) {
    const centre = db.prepare('SELECT id, sent_at FROM messages WHERE id = ? AND conv_id = ?').get(around, conversationId);
    if (centre === undefined) return null;
    const beforeCount = Math.floor((size - 1) / 2);
    // One more than wanted on a side tells whether there is more on that side.
    let older = olderThan(db).all(conversationId, centre.sent_at, centre.id, beforeCount + 1);
    // The newer side is short, because the message is near one end: its room goes to the other.
    const afterCount = size - 1 - Math.min(older.length, beforeCount);
    const newer = newerThan(db).all(conversationId, centre.sent_at, centre.id, afterCount + 1);
    // The newer side is short too, because the message is near the newest end: its room goes back to the older side.
    const taken = beforeCount + (newer.length <= afterCount ? afterCount - newer.length : 0);
    if (taken > beforeCount) older = olderThan(db).all(conversationId, centre.sent_at, centre.id, taken + 1);
    // From old to new: the older ones were read newest first.
    const keys = [...older.slice(0, taken)].reverse().concat([centre], newer.slice(0, afterCount));
    return {
      conversation,
      items: loadMessages(db, rowsOf(db, keys), { hasFile }),
      more: {
        before: older.length > taken ? keyOf(keys[0]) : null,
        after: newer.length > afterCount ? keyOf(keys.at(-1)) : null,
      },
    };
  }

  if (isGiven(after)) {
    const key = keyOrRefuse(after);
    // From the key on, the oldest first; the page shows them as they come.
    const found = newerThan(db).all(conversationId, key.sentAt, key.id, size + 1);
    const keys = found.slice(0, size);
    return {
      conversation,
      items: loadMessages(db, rowsOf(db, keys), { hasFile }),
      more: { before: null, after: found.length > size ? keyOf(keys.at(-1)) : null },
    };
  }

  const key = isGiven(before) ? keyOrRefuse(before) : null;
  const found = key === null ? newestOf(db).all(conversationId, size + 1) : olderThan(db).all(conversationId, key.sentAt, key.id, size + 1);
  // Newest first as they were read; the page shows them from old to new.
  const keys = found.slice(0, size).reverse();
  return {
    conversation,
    items: loadMessages(db, rowsOf(db, keys), { hasFile }),
    more: { before: found.length > size ? keyOf(keys[0]) : null, after: null },
  };
}

const isOn = (value) => value === 1 || value === true;

/** The messages with the name of whoever sent each: where a page of the feed starts when it is about everything. */
const EVERYTHING = `FROM messages m LEFT JOIN people p ON p.id = m.sender_id`;
/**
 * Where a page of what is new starts: with the new messages themselves. They
 * are few and scattered through everything, so reading everything from the
 * newest on would go through all of it to find them. Each is found by the
 * index of arrivals, where its conversation was read to. `CROSS JOIN` keeps
 * the few on the outside, and the messages on the inside, looked up by id.
 */
const NEW_ONES = `FROM (SELECT m2.id AS id FROM conversations c2 CROSS JOIN messages m2 WHERE m2.conv_id = c2.id AND m2.archive_id > c2.read_seq AND ${NEW_RULE('m2', 'c2')}) n CROSS JOIN messages m ON m.id = n.id LEFT JOIN people p ON p.id = m.sender_id`;
/** Where a page of what is starred starts: with the stars, which are few. */
const STARRED = 'FROM (SELECT message_id AS id FROM stars) n CROSS JOIN messages m ON m.id = n.id LEFT JOIN people p ON p.id = m.sender_id';
/**
 * Where a page of one category starts when the category has few conversations: with the conversations of the
 * category, each read by its own messages, of which the newest page and one are kept. Such a category has, as a
 * rule, few messages of late: reading everything from the newest on would go through much of the archive to find
 * them. A category with many a conversation has messages of late, and is read from the newest on; taking all the
 * messages of its conversations would sort as many as there are.
 */
const OF_CATEGORY = `FROM (SELECT m.id AS id, ROW_NUMBER() OVER (PARTITION BY m.conv_id ORDER BY m.sent_at DESC, m.id DESC) AS place FROM conversations c CROSS JOIN messages m ON m.conv_id = c.id`;
/** The end of the statement of a page of such a category: the kept ones, newest first. */
const KEPT_NEWEST = `) newest CROSS JOIN messages m ON m.id = newest.id LEFT JOIN people p ON p.id = m.sender_id JOIN conversations c ON c.id = m.conv_id WHERE newest.place <= ?`;
/** Up to this many conversations a category is read by its own; beyond it from the newest on. */
export const MOST_KEPT_CONVERSATIONS = 40;

/** How many conversations are in a category. @param {import('node:sqlite').DatabaseSync} db */
export const conversationsIn = (db, categoryId) => Number(db.prepare('SELECT count(*) AS n FROM conversations WHERE category_id = ?').get(categoryId).n);

/**
 * The statement of one page of the feed, with its values apart: the messages
 * that pass the filters, newest first. `after` is the key of the last message
 * of the page before, or null.
 *
 * Where the page starts is chosen by what it is about:
 *
 * - everything: read from the newest message on, by the index of their time,
 *   and stopped at the end of the page; nothing is sorted;
 * - what is new, or what is starred: with those few messages, which are then
 *   the only ones sorted;
 * - one category with few conversations (`categoryCount` says how many, see
 *   `MOST_KEPT_CONVERSATIONS`): with the conversations of the category, each
 *   by its newest messages, of which only a page and one can be of the page.
 *
 * Where the page starts from already says what is new, or what is starred,
 * that filter is not asked again: said twice, it is a second way to read the
 * page, from the newest of everything on.
 *
 * @param {object} filters any filter of `filterSql`
 * @param {{ sentAt: number, id: number } | null} after
 * @param {number} [size] how many the page holds; of a category it says how many of each conversation are kept
 * @param {number} [categoryCount] how many conversations the category has
 * @returns {{ sql: string, params: unknown[] }} with one value missing at the end: how many to read
 */
export function feedStatement(filters, after, size = DEFAULT_LIMIT, categoryCount = undefined) {
  const { where, params } = filterSql(isOn(filters.newOnly) ? { ...filters, newOnly: 0 } : isOn(filters.starred) ? { ...filters, starred: 0 } : filters);
  const clauses = [];
  if (where !== '') clauses.push(where);
  if (after !== null) clauses.push('(m.sent_at, m.id) < (?, ?)');
  const scoped = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
  const values = [...params, ...(after === null ? [] : [after.sentAt, after.id])];
  const from = isOn(filters.newOnly) ? NEW_ONES : isOn(filters.starred) ? STARRED : null;
  // Of a category with few conversations, the filters and the place of the page cut inside, where they narrow before anything is kept.
  const byItsOwn = from === null && Number.isSafeInteger(categoryCount) && categoryCount <= MOST_KEPT_CONVERSATIONS;
  const start = byItsOwn ? `${OF_CATEGORY}${scoped}${KEPT_NEWEST}` : `${from ?? EVERYTHING} JOIN conversations c ON c.id = m.conv_id${scoped}`;
  return {
    sql: `SELECT ${MESSAGE_COLUMNS}, ${CONVERSATION_COLUMNS} ${start} ORDER BY m.sent_at DESC, m.id DESC LIMIT ?`,
    params: byItsOwn ? [...values, limitOf(size) + 1] : values,
  };
}

/**
 * A page of the feed: the messages of everything that passes the filters, newest first,
 * each with the conversation it is in. `next` is the key of its last message, or null at the end.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ limit?: number, cursor?: string, hasFile: (file: string) => boolean }} options and any filter of `filterSql`
 * @returns {{ items: { message: object, conversation: { id: number, channel: string, type: string, title: string } }[], next: string | null }}
 * @throws {RangeError} when `cursor` is not a key
 */
export function feedPage(db, { limit, cursor, hasFile, ...filters }) {
  const size = limitOf(limit);
  const after = isGiven(cursor) ? keyOrRefuse(cursor) : null;
  // How many conversations the category has, when the page is of one that starts by its own: it says where the page starts.
  const ofOne = isGiven(filters.categoryId) && !isOn(filters.newOnly) && !isOn(filters.starred) ? conversationsIn(db, filters.categoryId) : undefined;
  const statement = feedStatement(filters, after, size, ofOne);
  const found = db.prepare(statement.sql).all(...statement.params, size + 1);
  const page = found.slice(0, size);
  const messages = loadMessages(db, page, { hasFile });
  return {
    items: messages.map((message, at) => ({ message, conversation: conversationBrief(page[at]) })),
    next: found.length > size ? keyOf(page.at(-1)) : null,
  };
}

/**
 * One message with the conversation it is in, or null when there is none.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {{ hasFile: (file: string) => boolean }} options
 */
export function getMessage(db, id, { hasFile }) {
  const row = db.prepare(`SELECT ${MESSAGE_COLUMNS}, ${CONVERSATION_COLUMNS} ${MESSAGE_FROM} JOIN conversations c ON c.id = m.conv_id WHERE m.id = ?`).get(id);
  if (row === undefined) return null;
  return { message: loadMessages(db, [row], { hasFile })[0], conversation: conversationBrief(row) };
}
