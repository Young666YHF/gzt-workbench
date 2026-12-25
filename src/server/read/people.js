import { MOST_NEW, NEW_OF } from './counts.js';
import { conversationById } from './conversations.js';
import { RefusedError } from './errors.js';
import { feedPage } from './messages.js';
import { limitOf, listKeyOf, parseListCursor } from './paging.js';

/**
 * The people for the pages: the list of them, one with the single chat they
 * have with the owner, and what each of them said anywhere.
 *
 * Who is at the other end of a single chat, the sync writes into
 * `conversations.peer_id`. By it a person is joined to their chat, and the
 * list of people is the list of the single chats in the order of the list of
 * conversations (the pinned first, then by the last message), each with the
 * person where the list of conversations has the title. The owner is not
 * among the people.
 *
 * A word finds people by their name among everyone the sync has seen, also
 * those who never had a single chat with the owner. That list is not paged:
 * a page is answered, and how many matched.
 */

const isSet = (value) => value !== undefined && value !== null && value !== '';

/**
 * A person as the list shows them: who they are, and the single chat with
 * them when there is one (what is new in it, when its last message was, and
 * whether the owner pinned or muted it). Without a single chat there is no
 * conversation: its place is null, and the counts are zero.
 * @param {object} row a row of `COLUMNS`
 */
export function personEntry(row) {
  const chat = row.conversation_id === null || row.conversation_id === undefined ? null : Number(row.conversation_id);
  return {
    id: Number(row.id),
    channel: row.channel,
    name: row.name,
    dept: row.dept,
    conversationId: chat,
    // As far as one conversation is shown to have: a page says "more" beyond it.
    newCount: chat === null ? 0 : Math.min(Number(row.new_count), MOST_NEW),
    lastMsgAt: chat === null ? 0 : Number(row.last_msg_at),
    pinned: chat === null ? null : row.pinned,
    muted: chat === null ? null : row.muted,
  };
}

/** What the list reads of a person and of the single chat with them. `p` is the person and `c` the single chat, when there is one. */
const COLUMNS = `p.id, p.channel, p.name, p.dept, c.id AS conversation_id, c.pinned, c.muted, c.last_msg_at, ${NEW_OF} AS new_count`;

/** The single chat of a person, when there is one. */
const THEIR_CHAT = "LEFT JOIN conversations c ON c.type = 'single' AND c.peer_id = p.id";
const WORD_IN_NAME = 'instr (lower (p.name), lower (?)) > 0';

/**
 * A page of the people.
 *
 * Without a word: the people who have a single chat with the owner, the
 * pinned chat first and the rest by the time of the last message in their
 * chat, newest first. `next` is the cursor of the last one on the page, as
 * the list of conversations gives it; `total` is how many there are, and
 * nothing is ever left out (`truncated` is false).
 *
 * With a word (`q`): everyone whose name has it, the Latin letters in any
 * case. Those with a single chat come first, among them as without the word;
 * then the others. Not paged: at most `limit` are answered, `total` is how
 * many matched, and `truncated` says whether any was left out.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ channel?: string, q?: string, limit?: number, cursor?: string }} [asked]
 * @returns {{ items: ReturnType<typeof personEntry>[], next: string | null, total: number, truncated: boolean }}
 * @throws {RangeError} when `cursor` is not one of the list's
 */
export function listPeople(db, { channel, q, limit, cursor } = {}) {
  const size = limitOf(limit);
  const ofChannel = () => {
    if (!isSet(channel)) return { clause: '', values: [] };
    return { clause: ' AND p.channel = ?', values: [channel] };
  };

  if (isSet(q)) {
    const { clause, values } = ofChannel();
    const where = ` WHERE p.is_self = 0${clause} AND ${WORD_IN_NAME}`;
    // The word comes after the channel among the values, as its clause does.
    const params = [...values, String(q)];
    const total = Number(db.prepare(`SELECT count(*) AS n FROM people p ${THEIR_CHAT}${where}`).get(...params).n);
    const found = db
      .prepare(`SELECT ${COLUMNS} FROM people p ${THEIR_CHAT}${where} ORDER BY c.id IS NULL, c.pinned DESC, c.last_msg_at DESC, p.id LIMIT ?`)
      .all(...params, size);
    return { items: found.map(personEntry), next: null, total, truncated: total > found.length };
  }

  // Only people who have a single chat: the inner join leaves the others out.
  const { clause, values } = ofChannel();
  const from = 'FROM conversations c JOIN people p ON p.id = c.peer_id';
  const where = ` WHERE c.type = 'single' AND p.is_self = 0${clause}`;
  const total = Number(db.prepare(`SELECT count(*) AS n ${from}${where}`).get(...values).n);
  const after = isSet(cursor) ? parseListCursor(cursor) : null;
  if (isSet(cursor) && after === null) throw new RefusedError('a cursor');
  const beyond = [];
  const afterValues = [];
  if (after !== null) {
    beyond.push(' AND (c.pinned, c.last_msg_at, c.id) < (?, ?, ?)');
    afterValues.push(after.pinned, after.lastMsgAt, after.id);
  }
  const found = db
    .prepare(`SELECT ${COLUMNS} ${from}${where}${beyond.join('')} ORDER BY c.pinned DESC, c.last_msg_at DESC, c.id DESC LIMIT ?`)
    .all(...values, ...afterValues, size + 1);
  const page = found.slice(0, size);
  const last = page.at(-1);
  return {
    items: page.map(personEntry),
    next: found.length > size ? listKeyOf(last.pinned, last.last_msg_at, last.conversation_id) : null,
    total,
    truncated: false,
  };
}

/** A person as the pages name them. @param {object} row a row of `people` */
const personView = (row) => ({ id: Number(row.id), channel: row.channel, name: row.name, dept: row.dept });

/**
 * A person by their id with the single chat they have with the owner (as the
 * page of a conversation knows it), or null for the chat when there is none.
 * The owner is a person too, by the id: only the list leaves them out.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @returns {{ person: { id: number, channel: string, name: string, dept: string }, conversation: object | null } | null}
 */
export function personDetail(db, id) {
  const person = db.prepare('SELECT id, channel, name, dept FROM people WHERE id = ?').get(id);
  if (person === undefined) return null;
  // Were a person ever to have more than one single chat, the one shown with them is the one the owner pinned, or else the one with the latest message.
  const chat = db.prepare("SELECT id FROM conversations WHERE type = 'single' AND peer_id = ? ORDER BY pinned DESC, last_msg_at DESC, id DESC LIMIT 1").get(id);
  return { person: personView(person), conversation: chat === undefined ? null : conversationById(db, Number(chat.id)) };
}

/**
 * A page of what a person said, in every conversation, newest first, each
 * message with the conversation it is in. The page of the feed, narrowed to
 * the sender.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {{ limit?: number, cursor?: string, hasFile: (file: string) => boolean }} page
 * @returns {ReturnType<typeof feedPage> | null} null when there is no such person
 * @throws {RangeError} when `cursor` is not one of the feed's
 */
export function personMessages(db, id, { limit, cursor, hasFile }) {
  if (db.prepare('SELECT 1 FROM people WHERE id = ?').get(id) === undefined) return null;
  return feedPage(db, { senderId: id, limit, cursor, hasFile });
}
