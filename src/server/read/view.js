/**
 * What the pages are told of a message, and the statements that read messages.
 *
 * A message row holds more than a page may know: where the file of an
 * attachment is on this computer, its checksum, the key it is known by in its
 * channel. None of that leaves this module. What leaves is listed in
 * `messageView` and in `attachmentView`, field by field.
 */

/** The columns of a message as the pages read it. `m` is the message and `p` its sender. */
export const MESSAGE_COLUMNS =
  "m.id, m.channel, m.conv_id, m.sent_at, m.type, m.text, m.meta_json, m.quote_json, m.at_me, m.is_self, m.is_revoked, m.sender_id, m.sender_name, COALESCE (NULLIF (p.name, ''), m.sender_name) AS sender_now";

/** Where the columns come from: the message with the name its sender has now. */
export const MESSAGE_FROM = 'FROM messages m LEFT JOIN people p ON p.id = m.sender_id';

/** One message by its columns. `m` is the message and `p` its sender. */
export const MESSAGE_SELECT = `SELECT ${MESSAGE_COLUMNS} ${MESSAGE_FROM}`;

/** A JSON column that holds an object: the object, or an empty one for anything else. @param {unknown} text */
function objectOf(text) {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/**
 * What a message quotes, as the mapping kept it: who said it, when, and the words.
 * @param {unknown} text the column
 * @returns {{ senderName: string, sentAt: number, text: string } | null}
 */
export function quoteView(text) {
  let kept;
  try {
    kept = JSON.parse(text);
  } catch {
    return null;
  }
  if (kept === null || typeof kept !== 'object' || typeof kept.text !== 'string') return null;
  return { senderName: String(kept.sender_name ?? ''), sentAt: Number(kept.sent_at) || 0, text: kept.text };
}

/**
 * @param {object} row a row of `MESSAGE_SELECT`
 * @param {{ attachments?: object[], starred?: boolean, original?: boolean }} [what] the message's attachments as `attachmentView` gives them, whether it is starred, and — of a mail — whether its original is on this computer
 */
export function messageView(row, { attachments = [], starred = false, original = false } = {}) {
  return {
    id: Number(row.id),
    channel: row.channel,
    conversationId: Number(row.conv_id),
    sentAt: Number(row.sent_at),
    type: row.type,
    text: row.text,
    // The name the sender has now, and the one on the message only where there is none.
    sender: { id: row.sender_id === null || row.sender_id === undefined ? null : Number(row.sender_id), name: row.sender_now ?? row.sender_name ?? '', isSelf: row.is_self },
    atMe: row.at_me,
    isSelf: row.is_self,
    isRevoked: row.is_revoked,
    starred: starred ? 1 : 0,
    // Of a mail: its original can be downloaded (the page offers it), as far as the database knows. Of the rest: never.
    original: original ? 1 : 0,
    // Only what the mapping put there, for the page.
    meta: objectOf(row.meta_json),
    quote: quoteView(row.quote_json),
    attachments,
  };
}

/**
 * What the page shows of an attachment. Not where the file is: only whether it is there.
 * @param {object} row an attachments row
 * @param {(file: string) => boolean} hasFile
 * @param {(messageId: number) => boolean} [hasMailFile] for an attachment of a mail, whose file is a part of its original
 */
export function attachmentView(row, hasFile, hasMailFile = () => false) {
  return {
    id: Number(row.id),
    kind: row.kind,
    filename: row.filename,
    ext: row.ext,
    size: Number(row.size),
    width: Number(row.width),
    height: Number(row.height),
    /** A picture a mail put in its page: one with a content id, which only the mail gives its attachments. Shown there when the page is shown, and as a picture of its own otherwise. */
    inline: typeof row.cid === 'string' && row.cid !== '' ? 1 : 0,
    hasFile: row.source === 'mail' ? hasMailFile(Number(row.message_id)) === true : row.local_path !== '' && hasFile(row.local_path) === true,
  };
}

/**
 * Whether the files of a mail's attachments can be had, as far as the database knows: the message has a copy
 * with its original on this computer. Whether the original really is there is decided when a file is asked for.
 * A copy the server has dropped counts: the original is kept on purpose.
 * @param {import('node:sqlite').DatabaseSync} db
 */
const mailOriginalListed = (db) => {
  const statement = db.prepare("SELECT 1 FROM mail_meta WHERE message_id = ? AND eml_path != '' LIMIT 1");
  return (messageId) => statement.get(messageId) !== undefined;
};

/**
 * The messages of the rows, in the order of the rows, each with its
 * attachments and whether it is starred: two more statements for the lot.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object[]} rows rows of `MESSAGE_SELECT`
 * @param {{ hasFile: (file: string) => boolean, hasMailFile?: (messageId: number) => boolean }} options
 */
export function loadMessages(db, rows, { hasFile, hasMailFile = mailOriginalListed(db) }) {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => Number(row.id));
  const marks = ids.map(() => '?').join(', ');
  const attachments = new Map();
  for (const row of db.prepare(`SELECT * FROM attachments WHERE message_id IN (${marks}) ORDER BY id`).all(...ids)) {
    const list = attachments.get(row.message_id);
    if (list === undefined) attachments.set(row.message_id, [attachmentView(row, hasFile, hasMailFile)]);
    else list.push(attachmentView(row, hasFile, hasMailFile));
  }
  const starred = new Set(db.prepare(`SELECT message_id FROM stars WHERE message_id IN (${marks})`).all(...ids).map((row) => row.message_id));
  return rows.map((row) => messageView(row, { attachments: attachments.get(row.id) ?? [], starred: starred.has(row.id), original: row.channel === 'mail' && hasMailFile(Number(row.id)) === true }));
}

/**
 * What a message's conversation is called in a list of messages: its id, its channel, its type and its title.
 * Takes a row that carries them under the names of `CONVERSATION_COLUMNS`.
 */
export function conversationBrief(row) {
  return { id: Number(row.conversation_id), channel: row.conversation_channel, type: row.conversation_type, title: row.conversation_title };
}

/** The conversation of each message, for a query over `MESSAGE_FROM`: added after the message's columns. */
export const CONVERSATION_COLUMNS = 'm.conv_id AS conversation_id, c.channel AS conversation_channel, c.type AS conversation_type, c.title AS conversation_title';
