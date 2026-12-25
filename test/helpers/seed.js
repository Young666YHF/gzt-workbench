import { messageOf } from '../../src/sync/wecom/map.js';
import { upsertConversations, upsertMessages, upsertPeople } from '../../src/sync/store.js';

/**
 * Puts into a workbench database what the sync would have written, for the
 * tests of what reads it: contacts, conversations and messages, made by the
 * same mapping and written by the same statements as a real import. It needs
 * the third migration (where a conversation was read to, and who is at the
 * other end of it).
 *
 * @example
 *   const s = makeSeeder(db);
 *   const bob = s.person('Bob');
 *   const chat = s.conversation({ title: 'Bob', type: 'single', peer: bob });
 *   const first = s.message(chat, { text: 'good morning', from: bob, at: BASE });
 *   s.state({ lastId: 3 });   // the sync's cursor, as a run would have left it
 */

const ACCOUNT = '1680000000000001';
const PREFIX = { group: 'R:', single: 'S:', app: 'Y:', other: 'E:' };

/** @param {import('node:sqlite').DatabaseSync} db */
export function makeSeeder(db) {
  /** Message numbers, one for each message. */
  let taken = 0;
  /** The last arrival number given, so that the next one is after it. */
  let arrived = 0;
  /** What is known of each contact and each conversation made here, by id. */
  const people = new Map();
  const conversations = new Map();

  /** A contact; `self` marks the owner of the account. @returns {number} the contact's id */
  const person = (name, { self = false, dept = '' } = {}) => {
    // The owner's user id is the account id; the others begin a hundred past it, never colliding with it.
    const userId = self ? ACCOUNT : String(Number(ACCOUNT) + 100 + people.size + 1);
    const [id] = upsertPeople(db, [{ channel: 'wecom', extId: `${ACCOUNT}:${userId}`, name, dept, isSelf: self ? 1 : 0 }]).values();
    people.set(id, { name, self, userId });
    return id;
  };

  /**
   * A conversation. `peer` is the contact at the other end of a single chat.
   * `readSeq` is where it was read to; the rest is what the owner chose.
   * @returns {number} the conversation's id
   */
  const conversation = ({ title, type = 'group', readSeq = 0, pinned = 0, muted = 0, categoryId = null, lastMsgAt = 0, peer = null } = {}) => {
    const other = type === 'single' && peer !== null ? `${ACCOUNT}_${people.get(peer).userId}` : String(conversations.size + 1);
    const [id] = upsertConversations(db, [{ channel: 'wecom', extId: `${ACCOUNT}:${PREFIX[type]}${other}`, type, title, lastMsgAt, updatedAt: lastMsgAt }]).values();
    // The sync leaves these alone once the conversation is here.
    db.prepare('UPDATE conversations SET read_seq = ?, pinned = ?, muted = ?, category_id = ?, peer_id = ? WHERE id = ?').run(readSeq, pinned, muted, categoryId, peer, id);
    conversations.set(id, { title, type });
    return id;
  };

  /**
   * One message, made from a row like the archive's. `from` is a contact's
   * id; left out, it is a notice without a sender. `at` is the time sent, in
   * milliseconds. `seq` is the arrival number, one more than the last by
   * default. `attachments` are media items as the archive keeps them
   * (`kind`, `name`, `size`, `local_path`, `width`, `height`).
   * @returns {number} the message's id
   */
  const message = (convId, { text = '', from = null, at = 0, seq, type = 'text', attachments = [], ocr = '', voice = '', quote = null, atMe = false, revoked = false, senderName } = {}) => {
    const number = (taken += 1);
    const arrival = seq ?? arrived + 1;
    arrived = Math.max(arrived, arrival);
    const conversation = conversations.get(convId);
    if (conversation === undefined) throw new Error(`no conversation number ${convId} was made`);
    const who = from === null ? null : people.get(from) ?? null;
    const row = {
      id: arrival,
      account_id: ACCOUNT,
      source_table: 'message',
      message_id: String(number),
      conversation_id: '',
      conversation_name: conversation.title,
      sender_id: who === null ? '0' : who.userId,
      sender_name: senderName ?? who?.name ?? '',
      send_time: Math.floor(at / 1000),
      msg_type: type,
      text,
      is_revoked: revoked ? 1 : 0,
      media_json: JSON.stringify(attachments),
      quote_json: quote === null ? '' : JSON.stringify(quote),
      mentions_json: atMe ? JSON.stringify([{ user_id: ACCOUNT, name: '我' }]) : '',
      voice_text: voice,
      ocr_text: ocr,
      local_path: '',
    };
    upsertMessages(db, [messageOf(row, { convId, conversationTitle: conversation.title, senderId: who === null ? null : from, senderName: row.sender_name })], { syncedAt: at });
    return Number(db.prepare('SELECT id FROM messages WHERE channel = ? AND ext_uid = ?').get('wecom', `${ACCOUNT}/message/${row.message_id}`).id);
  };

  /** Writes the sync's state as a run would have left it. `lastId` is how far the archive was read. */
  const state = ({ lastId = arrived, status = 'ok', lastRunAt = 1, lastOkAt = 1 } = {}) => {
    db.prepare(
      "INSERT INTO sync_state (channel, cursor, last_run_at, last_ok_at, status, progress, detail) VALUES ('wecom', ?, ?, ?, ?, 1, '{}') ON CONFLICT (channel) DO UPDATE SET cursor = excluded.cursor, last_run_at = excluded.last_run_at, last_ok_at = excluded.last_ok_at, status = excluded.status",
    ).run(JSON.stringify({ lastId, lateSyncedAt: '', lateCheckedAt: 0, namesAt: '', sinceId: lastId }), lastRunAt, lastOkAt, status);
  };

  /** The attachments of a message, the rows as they are kept. */
  const attachmentsOf = (messageId) => db.prepare('SELECT * FROM attachments WHERE message_id = ? ORDER BY id').all(messageId).map((row) => ({ ...row }));

  return { person, conversation, message, state, attachmentsOf, ACCOUNT };
}
