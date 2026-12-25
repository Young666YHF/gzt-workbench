import { searchExpression } from '../../db/fts.js';
import { filterSql } from './filters.js';
import { limitOf } from './paging.js';
import { CONVERSATION_COLUMNS, conversationBrief, loadMessages, MESSAGE_COLUMNS, MESSAGE_FROM } from './view.js';

/**
 * The search of the pages: one box for every channel, as many words as the
 * owner likes, narrowed by the filters of the feed.
 *
 * The words are looked for in the workbench's own index, where every Chinese
 * character is a term of its own and a word is a phrase of its characters
 * (see `db/fts.js`). So the time, the channel, the conversation and the rest
 * can be filters on the rows beside the match, all in one statement.
 *
 * No more than two hundred matches are looked through, in the order asked
 * for: the newest two hundred by default (the spec's 7.3), or the two hundred
 * that match best. They are cut into pages as they stand. A word that is in
 * half the archive would else bring the whole archive into memory.
 *
 * The index leads, however the search is narrowed. Left to choose, the
 * planner went the other way about a search narrowed by a channel and by a
 * time together: through the messages of that channel by the index of
 * channel and time, asking the index about each of them. A word that is in
 * few of them took from twelve to twenty-six seconds on the owner's
 * workbench (found 2026-12-09, as soon as the search could be narrowed by a
 * channel); the index leading, one millisecond. Led by the index, the worst
 * there is, a character that is in half the archive, is a quarter of a
 * second. A `CROSS JOIN` is how SQLite is told which table leads.
 */

/** How many matches are looked through, at the most. */
const CANDIDATES = 200;
/** Where a word can be written, in the order the pages list the places. */
const PLACES = ['text', 'transcript', 'quote', 'sender', 'conversation', 'attachment'];

/**
 * The words of a search as the index reads them: runs of letters and digits, each in small letters.
 * Punctuation is no part of a word, as it is none to the index: "安全!" finds
 * what "安全" finds, and is looked for as "安全" when the page is told where
 * the word is written.
 * @param {unknown} text
 * @returns {string[]}
 */
export function keywordsOf(text) {
  return String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * In which places of a message any of the words is written.
 *
 * The index does not say where a match matched (it keeps no copy of the
 * text), so the words are looked for in what the page is shown of the
 * message: its text and what a link, a card or a picture adds to it; the
 * transcript of a voice message; the text of the message it quotes; the name
 * of the sender as it is now; the title of the conversation; the names of
 * its files, among them a file that is not on this computer by the name the
 * channel keeps of it. Empty when the index matched on something the page
 * does not show, as the name a sender had when the message was written.
 *
 * @param {object} message as `messageView` gives it
 * @param {{ title: string }} conversation
 * @param {string[]} keywords
 * @returns {string[]}
 */
export function hitsOf(message, conversation, keywords) {
  const meta = message.meta ?? {};
  const places = {
    text: [message.text, meta.title, meta.desc, meta.ocr],
    transcript: [message.type === 'voice' ? message.text : ''],
    quote: [message.quote?.text],
    sender: [message.sender?.name],
    conversation: [conversation.title],
    attachment: [...(message.attachments ?? []).map((attachment) => attachment.filename), meta.filename],
  };
  const has = (value) => {
    if (typeof value !== 'string') return false;
    const written = value.toLowerCase();
    return keywords.some((word) => written.includes(word));
  };
  return PLACES.filter((place) => places[place].some(has));
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ q: string, limit?: number, offset?: number, sort?: 'time' | 'rank', hasFile: (file: string) => boolean }} options and any filter of `filterSql`
 * @returns {{ items: { message: object, conversation: { id: number, channel: string, type: string, title: string }, hits: string[] }[], total: number, truncated: boolean }}
 *   `total` is how many matches were looked through (two hundred at the most) and `truncated` says whether there were more
 */
export function searchMessages(db, { q, limit, offset, sort = 'time', hasFile = () => false, ...filters }) {
  const expression = searchExpression(q);
  // Nothing to look for: a word made of punctuation only, or nothing at all.
  if (expression === '') return { items: [], total: 0, truncated: false };
  const { where, params } = filterSql(filters);
  // The two hundred looked through are the newest two hundred matches, as the spec has the default search; or, when
  // asked to be ordered by how well they match, the two hundred that match best. Read in that order from the index.
  const order = sort === 'rank' ? 'rank, m.sent_at DESC, m.id DESC' : 'm.sent_at DESC, m.id DESC';
  const found = db
    .prepare(
      `SELECT m.id, m.sent_at FROM messages_fts CROSS JOIN messages m ON m.id = messages_fts.rowid JOIN conversations c ON c.id = m.conv_id
       WHERE messages_fts MATCH ?${where === '' ? '' : ` AND ${where}`}
       ORDER BY ${order} LIMIT ?`,
    )
    .all(expression, ...params, CANDIDATES + 1);
  const truncated = found.length > CANDIDATES;
  // As they were read: the best first, or the newest first.
  const lookedThrough = found.slice(0, CANDIDATES);
  const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
  const chosen = lookedThrough.slice(start, start + limitOf(limit));
  if (chosen.length === 0) return { items: [], total: lookedThrough.length, truncated };

  const marks = chosen.map(() => '?').join(', ');
  const rows = db.prepare(`SELECT ${MESSAGE_COLUMNS}, ${CONVERSATION_COLUMNS} ${MESSAGE_FROM} JOIN conversations c ON c.id = m.conv_id WHERE m.id IN (${marks})`).all(...chosen.map((one) => one.id));
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  const inOrder = chosen.map((one) => byId.get(one.id)).filter((row) => row !== undefined);
  const messages = loadMessages(db, inOrder, { hasFile });
  const keywords = keywordsOf(q);
  return {
    items: inOrder.map((row, at) => {
      const conversation = conversationBrief(row);
      return { message: messages[at], conversation, hits: hitsOf(messages[at], conversation, keywords) };
    }),
    total: lookedThrough.length,
    truncated,
  };
}
