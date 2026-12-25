import { NEW_RULE } from './counts.js';

/**
 * The filters a list of messages can be narrowed by, as SQL.
 *
 * Every filter names something a page lets the owner choose (the spec's 7.1):
 * the channel, the type of the conversation, its category, the conversation
 * itself, the sender, the type of the message, what it carries, whether it
 * mentions the owner, whether it is starred, whether it goes to the owner
 * only, whether it is new, whether the notices of the system are left out, and when it was sent. They can be put together.
 *
 * The SQL is made of fixed pieces with the values apart: nothing of what a
 * page sends is ever part of the SQL text. A filter that is not one of these,
 * or that is not set, is no filter.
 */

/** What a message carries, by the word the pages use. */
const CARRIES = {
  attach: 'EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id)',
  image: "m.type IN ('image', 'mixed')",
  link: "m.type = 'link'",
  card: "m.type = 'card'",
  transcript: "m.type = 'voice' AND m.text != ''",
};

/** What is not a message anyone sent or read: a notice of the system, or of a message taken back. The one exclusion of the calendar of the board (2026-12-22), which takes it from here. */
export const NOT_A_MESSAGE = "m.type NOT IN ('system', 'revoked')";

/** Whether a message is starred. */
const STARRED = 'EXISTS (SELECT 1 FROM stars s WHERE s.message_id = m.id)';

const isSet = (value) => value !== undefined && value !== null && value !== '';
const isOn = (value) => value === 1 || value === true;
const isMoment = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * @param {{ channel?: string, convType?: string, categoryId?: number, conversationId?: number, senderId?: number, type?: string,
 *           with?: string, atMe?: 0 | 1, starred?: 0 | 1, toMe?: 0 | 1, newOnly?: 0 | 1, noNotices?: 0 | 1, since?: number, until?: number }} [filters]
 * @returns {{ where: string, params: unknown[] }} `where` is empty, or pieces joined by ` AND `, each in its own brackets.
 *   The pieces name the messages `m` and their conversation `c`.
 */
export function filterSql(filters = {}) {
  const pieces = [];
  const params = [];
  const equal = (piece, value) => {
    pieces.push(piece);
    params.push(value);
  };
  if (isSet(filters.channel)) equal('m.channel = ?', filters.channel);
  if (isSet(filters.convType)) equal('c.type = ?', filters.convType);
  if (isSet(filters.categoryId)) equal('c.category_id = ?', filters.categoryId);
  if (isSet(filters.conversationId)) equal('m.conv_id = ?', filters.conversationId);
  if (isSet(filters.senderId)) equal('m.sender_id = ?', filters.senderId);
  if (isSet(filters.type)) equal('m.type = ?', filters.type);
  if (typeof filters.with === 'string' && Object.hasOwn(CARRIES, filters.with)) pieces.push(CARRIES[filters.with]);
  if (isOn(filters.atMe)) pieces.push('m.at_me = 1');
  if (isOn(filters.starred)) pieces.push(STARRED);
  // Straight to the owner: a single chat, or a mention.
  if (isOn(filters.toMe)) pieces.push("(c.type = 'single' OR m.at_me = 1)");
  // New in its conversation by the rule of `counts.js`, the rule the count of a conversation is counted by.
  if (isOn(filters.newOnly)) pieces.push(`(m.archive_id > c.read_seq AND ${NEW_RULE()})`);
  // Without the notices of the system and the placeholders of messages taken back, so that a day seen from the calendar
  // lists what its figure counts. Not the rule of what is new.
  if (isOn(filters.noNotices)) pieces.push(`(${NOT_A_MESSAGE})`);
  if (isMoment(filters.since)) equal('m.sent_at >= ?', filters.since);
  if (isMoment(filters.until)) equal('m.sent_at <= ?', filters.until);
  return { where: pieces.map((piece) => `(${piece})`).join(' AND '), params };
}

/**
 * What the workbench may send to a model besides what it shows (2026-12-22, the asking page): the same scope the
 * finding of to-dos reads in. A message nobody took back and that is no notice, in a conversation that is not muted,
 * that is not the notice box of an application, and that the owner did not leave out of the finding on the system page
 * (`excluded`: the numbers of those conversations). The blacklist of "not a to-do" is about making to-dos only, and
 * is not asked here. Names the messages `m` and their conversation `c`.
 * @param {number[]} [excluded]
 * @returns {{ where: string, params: number[] }}
 */
export function askingScope(excluded = []) {
  const leftOut = excluded.filter((id) => Number.isSafeInteger(id) && id > 0);
  const pieces = [`(${NOT_A_MESSAGE})`, 'c.muted = 0', "c.type != 'app'"];
  if (leftOut.length > 0) pieces.push(`c.id NOT IN (${leftOut.map(() => '?').join(', ')})`);
  return { where: pieces.join(' AND '), params: leftOut };
}
