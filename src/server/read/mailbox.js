import { RefusedError } from './errors.js';
import { keyOf, parseKey } from './messages.js';
import { limitOf } from './paging.js';

/**
 * The list of mail, as the "邮件" view of the inbox shows it: one line per mail, newest first.
 *
 * A mail is one line however many folders hold a copy of it (one row of `messages` per Message-ID: see
 * `sync/mail/store.js`). What a line carries is its subject, who sent it, who it was sent to, when, whether it has
 * a page of its own, and a short beginning of what it says — never more of its words: the body is read where a
 * mail is opened.
 *
 * Unread is decided by the server and by the workbench together. A mail is unread when no copy of it still on the
 * server is marked as seen there, when it is not the owner's own, and when it came to the workbench after the owner
 * last read its conversation here.
 *
 * The list is cut by a key of the time and the id, as the feed is (see `messages.js`).
 */

const isOn = (value) => value === 1 || value === true;
const isMoment = (value) => Number.isSafeInteger(value) && value >= 0;

/** A mail no copy still on the server was read there: read in one folder is read. */
const UNSEEN = "NOT EXISTS (SELECT 1 FROM mail_meta s WHERE s.message_id = m.id AND s.seen = 1 AND s.vanished_at IS NULL)";
/** What makes a mail unread. */
const UNREAD = `m.is_self = 0 AND m.archive_id > c.read_seq AND ${UNSEEN}`;
/** A mail of which the owner asked for a copy to be kept. */
const STARRED = 'EXISTS (SELECT 1 FROM stars s WHERE s.message_id = m.id)';
const CARRIES = { attach: 'EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id)' };

// The recipients come from one copy of the mail: the oldest, so that the same one is read every time. The subject
// is read from what the message keeps; a mail without a body keeps its subject there as its text, and then has no
// beginning to show.
const FROM = `FROM messages m JOIN conversations c ON c.id = m.conv_id LEFT JOIN people p ON p.id = m.sender_id
  JOIN mail_meta mm ON mm.id = (SELECT min(s.id) FROM mail_meta s WHERE s.message_id = m.id)`;
const LINE = `SELECT m.id, m.conv_id, m.sent_at, m.is_self, m.type, m.sender_id, COALESCE (NULLIF (p.name, ''), m.sender_name) AS sender_name,
  c.title AS conversation_title, c.type AS conversation_type, (${UNREAD}) AS unread, ${STARRED} AS starred,
  json_extract (m.meta_json, '$.subject') AS subject,
  CASE WHEN m.text = json_extract (m.meta_json, '$.subject') THEN '' ELSE substr (m.text, 1, 120) END AS preview,
  mm.to_json AS to_json, mm.cc_json AS cc_json,
  (SELECT count(*) FROM attachments a WHERE a.message_id = m.id) AS attachments
  ${FROM}`;

/**
 * The statements that find the keys of a page: first the newest, then those before a key.
 * @param {{ where: string, withKey: boolean }} what `conditions` gives, and whether a key is asked for
 */
const keysSql = ({ where }, withKey) =>
  `SELECT m.id, m.sent_at FROM messages m JOIN conversations c ON c.id = m.conv_id WHERE ${where}${withKey ? ' AND (m.sent_at, m.id) < (?, ?)' : ''} ORDER BY m.sent_at DESC, m.id DESC LIMIT ?`;

/**
 * What narrows the list, as SQL: fixed pieces with the values apart. A filter that is not one of these, or that is
 * not set, is no filter.
 * @param {{ unread?: 0 | 1, starred?: 0 | 1, with?: string, since?: number, until?: number }} [filters]
 * @returns {{ where: string, params: unknown[] }}
 */
function conditions(filters = {}) {
  const pieces = ["m.channel = 'mail'"];
  const params = [];
  if (isOn(filters.unread)) pieces.push(`(${UNREAD})`);
  if (isOn(filters.starred)) pieces.push(STARRED);
  if (typeof filters.with === 'string' && Object.hasOwn(CARRIES, filters.with)) pieces.push(CARRIES[filters.with]);
  if (isMoment(filters.since)) {
    pieces.push('m.sent_at >= ?');
    params.push(filters.since);
  }
  if (isMoment(filters.until)) {
    pieces.push('m.sent_at <= ?');
    params.push(filters.until);
  }
  return { where: pieces.map((piece) => `(${piece})`).join(' AND '), params };
}

/** The addresses a mail was sent to, as the page shows them: a name (often none) and the address. @param {unknown} text */
function addresses(text) {
  try {
    const kept = JSON.parse(text);
    if (!Array.isArray(kept)) return [];
    return kept
      .filter((one) => one !== null && typeof one === 'object' && typeof one.address === 'string' && one.address !== '')
      .map((one) => ({ name: typeof one.name === 'string' ? one.name : '', address: one.address }));
  } catch {
    return [];
  }
}

/** What the page shows of one mail. @param {object} row a row of `LINE` */
function lineOf(row) {
  return {
    id: Number(row.id),
    conversationId: Number(row.conv_id),
    conversationTitle: row.conversation_title ?? '',
    conversationType: row.conversation_type,
    sentAt: Number(row.sent_at),
    isSelf: row.is_self,
    sender: { id: row.sender_id === null || row.sender_id === undefined ? null : Number(row.sender_id), name: row.sender_name ?? '', isSelf: row.is_self },
    starred: row.starred ? 1 : 0,
    subject: typeof row.subject === 'string' ? row.subject : '',
    preview: row.preview ?? '',
    to: addresses(row.to_json),
    cc: addresses(row.cc_json),
    // Unread for the owner, by the rule above: the server and the workbench together.
    unread: row.unread ? 1 : 0,
    attachments: Number(row.attachments),
    // It has a page of its own, which the conversation offers to show.
    html: row.type === 'rich' ? 1 : 0,
  };
}

/** The whole lines of the mails of these keys, in the order of the keys. */
function linesOf(db, keys) {
  if (keys.length === 0) return [];
  const marks = keys.map(() => '?').join(', ');
  const byId = new Map(db.prepare(`${LINE} WHERE m.id IN (${marks})`).all(...keys.map((key) => key.id)).map((row) => [Number(row.id), lineOf(row)]));
  return keys.map((key) => byId.get(key.id)).filter((line) => line !== undefined);
}

/**
 * One page of the list of mail, newest first, and how many mails are unread in the whole mailbox.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ unread?: 0 | 1, starred?: 0 | 1, with?: string, since?: number, until?: number, limit?: number, cursor?: string | null }} [filters]
 * @returns {{ items: object[], next: string | null, unread: number }} `unread` is how many mails the whole mailbox holds as unread
 * @throws {RangeError} when `cursor` is not a key
 */
export function mailboxPage(db, { limit, cursor, ...filters } = {}) {
  const size = limitOf(limit);
  const given = cursor !== undefined && cursor !== null && cursor !== '';
  const key = given ? parseKey(cursor) : null;
  if (given && key === null) throw new RefusedError('a cursor');
  const { where, params } = conditions(filters);
  // One more than wanted tells whether there is more.
  const found = key === null ? db.prepare(keysSql({ where }, false)).all(...params, size + 1) : db.prepare(keysSql({ where }, true)).all(...params, key.sentAt, key.id, size + 1);
  const keys = found.slice(0, size);
  return {
    items: linesOf(db, keys),
    next: found.length > size ? keyOf(keys.at(-1)) : null,
    // Of the whole mailbox, whatever narrows the list.
    unread: db.prepare(`SELECT count(*) AS n FROM messages m JOIN conversations c ON c.id = m.conv_id WHERE m.channel = 'mail' AND (${UNREAD})`).get().n,
  };
}

/**
 * How the database goes about finding the keys of a page: the plan, as `EXPLAIN QUERY PLAN` gives it. For a test
 * that the list is read through the index of channel and time, and not sorted as a whole.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ unread?: 0 | 1, starred?: 0 | 1, with?: string, since?: number, until?: number, cursor?: string | null }} [filters]
 * @returns {{ detail: string }[]}
 */
export function mailboxPlan(db, filters = {}) {
  const { cursor, ...rest } = filters;
  const { where, params } = conditions(rest);
  const key = parseKey(cursor);
  return key === null ? db.prepare(`EXPLAIN QUERY PLAN ${keysSql({ where }, false)}`).all(...params, 50) : db.prepare(`EXPLAIN QUERY PLAN ${keysSql({ where }, true)}`).all(...params, key.sentAt, key.id, 50);
}
