/**
 * What is new in a conversation, for the pages.
 *
 * The sources of the messages have no read state, so the workbench keeps its
 * own: each conversation remembers the arrival number it was read to, and a
 * message is new in it when it arrived after that. Nothing is counted as it
 * comes in; it is counted here, from the rows, every time a page asks: the
 * number can never drift from what is in the database.
 *
 * What counts is the rule of the spec: what others sent, in a single chat;
 * only what mentions the owner, in a group. Notices of applications and the
 * rest count for nothing. The owner's own messages count for nothing.
 *
 * A conversation may also have a floor (`new_since`): a message sent before
 * the moment of it is not new, however late it arrived. A channel whose
 * archive brings in history long after the channel was installed gives its
 * conversations that moment, so that the history does not read as news. A
 * floor of zero, as every conversation of WeCom has, says nothing.
 */

/** As far as one conversation is counted when asked for alone: a page shows the rest as "more". */
export const MOST_NEW = 1000;

/**
 * The rule for a message `m` in the conversation `c` it is in: what makes it
 * new there. The same rule wherever what is new is counted or looked for, so
 * that the count a page shows and the messages a filter finds can never
 * disagree.
 * @param {string} m how the messages are named in the statement
 * @param {string} c how their conversations are
 */
/** A mail of which no copy still on the server was read there: read in one folder is read. */
const MAIL_UNSEEN = (m) => `NOT EXISTS (SELECT 1 FROM mail_meta s WHERE s.message_id = ${m}.id AND s.seen = 1 AND s.vanished_at IS NULL)`;

/**
 * What makes a message new for the owner. For chat channels: not the owner's own, not a system message or a
 * retracted one, sent since the owner last began caring about new ones, and in a single chat (or mentioning the
 * owner in a group). For mail: the rule of the list of mail, because a mail has no "at me" and a group mail is new
 * just the same — not the owner's own, and no copy of it read on the server.
 *
 * The channel is asked of the conversation, never of the message: everything the chat rule needs of a message is in
 * the index of the arrival number, so counting what is new opens no row of a message (a test holds the plan). A
 * message is always in a conversation of its own channel.
 */
export const NEW_RULE = (m = 'm', c = 'c') =>
  `CASE WHEN ${c}.channel = 'mail' THEN ${m}.is_self = 0 AND ${MAIL_UNSEEN(m)} ELSE ${m}.is_self = 0 AND ${m}.type NOT IN ('system', 'revoked') AND ${m}.sent_at >= ${c}.new_since AND (${c}.type = 'single' OR (${c}.type = 'group' AND ${m}.at_me = 1)) END`;

/**
 * For a query over conversations aliased `c`: how many new messages each has.
 * It reads the index alone (`messages_by_arrival`: conv_id, archive_id,
 * sent_at, is_self, type, at_me) and opens no row of the messages. The moment
 * the message was sent is in the index because the floor asks for it: without
 * it, every message after the mark was opened for that one question, and in a
 * conversation nobody had read on the workbench since it began that is every
 * message of it (the migration `006_arrival_floor`; a test holds the plan).
 */
export const NEW_OF = `(SELECT count(*) FROM messages m WHERE m.conv_id = c.id AND m.archive_id > c.read_seq AND ${NEW_RULE()})`;

/** Whether a conversation is of a kind that can have new messages at all. */
/**
 * Whether a conversation is of a kind that can have new messages at all. For chat, a single chat or a group: a notice
 * of an application, and the rest typed `other`, count for nothing. For the mail every conversation can: one typed
 * `other` there is a person's mail to a list, or with the owner only in copy, and the list of mail marks it unread
 * like any other.
 */
const canHaveNew = (conversation) => conversation.channel === 'mail' || conversation.type === 'single' || conversation.type === 'group';
/** The same, as SQL over a conversation aliased `c`. */
export const CAN_HAVE_NEW = "(c.channel = 'mail' OR c.type IN ('single', 'group'))";

/** The rule, for a query over messages aliased `m` joined to their conversation aliased `c`. */
const RULE = NEW_RULE();

/**
 * How many new messages a conversation has, up to a thousand.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ id: number, type: string }} conversation
 * @returns {number}
 */
export function newCount(db, conversation) {
  if (!canHaveNew(conversation)) return 0;
  const { id } = conversation;
  const row = db
    .prepare(
      `SELECT count(*) AS n FROM (
         SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conv_id
         WHERE c.id = ? AND m.archive_id > c.read_seq AND ${RULE} LIMIT ${MOST_NEW}
       )`,
    )
    .get(id);
  return Number(row.n);
}

/**
 * How many new messages each conversation of a channel has, with the whole
 * number: the page cuts where it cuts.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} channel
 * @returns {Map<number, number>} by conversation id, only those with something new
 */
export function newCounts(db, channel) {
  const map = new Map();
  for (const row of db.prepare(`SELECT c.id, ${NEW_OF} AS n FROM conversations c WHERE c.channel = ? AND ${CAN_HAVE_NEW}`).all(channel)) {
    if (row.n > 0) map.set(row.id, Number(row.n));
  }
  return map;
}

/**
 * The first message that is new in a conversation, by when it arrived: where
 * the page puts its "last read here" line. Null when there is none.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ id: number, type: string }} conversation
 * @returns {{ id: number, sentAt: number } | null}
 */
export function firstNew(db, conversation) {
  if (!canHaveNew(conversation)) return null;
  const { id } = conversation;
  const row = db
    .prepare(
      `SELECT m.id, m.sent_at FROM messages m JOIN conversations c ON c.id = m.conv_id
       WHERE c.id = ? AND m.archive_id > c.read_seq AND ${RULE} ORDER BY m.archive_id ASC LIMIT 1`,
    )
    .get(id);
  return row === undefined ? null : { id: Number(row.id), sentAt: Number(row.sent_at) };
}
