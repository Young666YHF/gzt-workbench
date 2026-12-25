import { askCorpus, OWNER, OWNER_MAIL } from '../fixtures/ask-corpus.mjs';
import { spaceCjk } from '../../src/db/fts.js';
import { upsertMail } from '../../src/sync/mail/store.js';
import { inTransaction, upsertConversations, upsertMessages, upsertPeople } from '../../src/sync/store.js';
import { confirmTodo, createTodo, doneTodo } from '../../src/todo/store.js';

/** The setting that says the corpus is in the database. */
const MARK = 'corpus.ask';
/** When the finding of to-dos is said to have been installed in a database of the corpus, in days before it. */
const INSTALLED_DAYS = 60;

/**
 * Puts the made-up corpus of the asking page (`test/fixtures/ask-corpus.mjs`) into a workbench database, as the sync
 * and the owner would have written it: people, conversations, messages with their terms for the index, mail with its
 * copies, and to-dos with their events. Nothing in it is real.
 *
 * Run once on a database: the first thing it writes is a mark in `settings`, and a second run refuses, so a database
 * half written is not written over.
 *
 * @example
 *   const db = migrated();
 *   const { corpus, idOf, todoOf } = writeCorpus(db);
 *   const asked = searchMessages(db, { q: '巡检记录', limit: 20 });
 *   assert.ok(asked.items.some((one) => one.message.id === idOf.get('Z01')));
 *
 * @param {import('node:sqlite').DatabaseSync} db a database that has its migrations
 * @param {{ now?: number }} [options] the moment the corpus is of (`FIXED_NOW` unless given)
 * @returns {{ corpus: object, idOf: Map<string, number>, conversationOf: Map<string, number>, todoOf: Map<string, number> }}
 *   `corpus` is what was written; the maps give, by the key the corpus names, the id of a message, of a conversation
 *   and of a to-do.
 */
export function writeCorpus(db, { now } = {}) {
  const corpus = askCorpus(now === undefined ? {} : { now });
  if (db.prepare('SELECT 1 AS one FROM settings WHERE key = ?').get(MARK) !== undefined) throw new Error('the corpus is already in this database');
  const at = corpus.now;
  const channelOf = (message) => message.channel ?? corpus.conversations.find((one) => one.key === message.conv).channel;

  const idOf = new Map();
  const conversationOf = new Map();
  const todoOf = new Map();
  /** The people of each channel, by name. */
  const personOf = new Map();
  /** An attachment of a chat message or of a mail, as the store keeps its names. */
  const file = (filename, source) => ({ kind: 'file', filename, ext: /\.([A-Za-z0-9]{1,12})$/u.exec(filename)?.[1]?.toLowerCase() ?? '', mime: 'application/octet-stream', size: 0, md5: '', source, local_path: '', part_ref: '', cid: '', width: 0, height: 0 });

  inTransaction(db, () => {
    // The mark first: whatever stops after this, this database is not written over.
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(MARK, String(at));
    // The calendar of the board begins when the finding of to-dos is said to have been installed: sixty days before.
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('todo.installedAt', String(at - INSTALLED_DAYS * 86_400_000));

    const people = upsertPeople(db, corpus.people.map((person) => ({ channel: person.channel, extId: `corpus:${person.name}`, name: person.name, dept: person.dept, isSelf: person.self ? 1 : 0 })));
    for (const person of corpus.people) personOf.set(`${person.channel}:${person.name}`, people.get(`corpus:${person.name}`));
    const personOn = (channel, name) => personOf.get(`${channel}:${name}`);
    /** The latest moment a conversation is written in, as the sync keeps it on the conversation. */
    const lastSpoken = new Map();
    for (const message of corpus.messages) if (message.conv !== undefined) lastSpoken.set(message.conv, Math.max(lastSpoken.get(message.conv) ?? 0, message.at));
    const conversations = upsertConversations(
      db,
      corpus.conversations.map((conversation) => ({ channel: conversation.channel, extId: `corpus:${conversation.key}`, type: conversation.type, title: conversation.title, lastMsgAt: lastSpoken.get(conversation.key) ?? 0, updatedAt: at, peerId: conversation.peer === undefined ? null : personOn(conversation.channel, conversation.peer) ?? null })),
    );
    for (const conversation of corpus.conversations) conversationOf.set(conversation.key, conversations.get(`corpus:${conversation.key}`));

    // The messages of the two chats, in the order of the corpus.
    let serial = 0;
    upsertMessages(
      db,
      corpus.messages
        .filter((message) => message.conv !== undefined)
        .map((message) => {
          serial += 1;
          const channel = channelOf(message);
          const who = message.from === null || message.from === undefined ? null : personOn(channel, message.from);
          const files = message.attachments ?? [];
          return {
            channel,
            convId: conversationOf.get(message.conv),
            extUid: `${channel}/corpus/${serial}`,
            senderId: who ?? null,
            senderName: who === null ? '' : message.from,
            sentAt: message.at,
            type: message.type,
            text: message.text,
            // What a picture or a link says beyond the message's own words, and the message replied to, as the wecom mapping keeps them (2026-12-23).
            meta: { ...(message.bot === true ? { bot: 1 } : {}), ...(message.ocr === undefined ? {} : { ocr: message.ocr }), ...(message.link ?? {}) },
            quote: message.quote === undefined ? null : { sender_name: message.quote.senderName, sent_at: message.quote.sentAt ?? message.at - 60_000, text: message.quote.text },
            mentions: message.atMe === true ? [{ user_id: 'corpus', name: OWNER }] : [],
            atMe: message.atMe === true ? 1 : 0,
            isSelf: message.from === OWNER ? 1 : 0,
            isRevoked: message.type === 'revoked' ? 1 : 0,
            archiveId: 0,
            attachments: files.map((filename) => file(filename, channel)),
            // The terms as the sync writes them: the words, the words of a picture and of the message replied to, the name of the sender, the name of the conversation, the files.
            fts: { body: spaceCjk(message.text), voice: '', ocr: spaceCjk(message.ocr ?? ''), quote_text: spaceCjk(message.quote?.text ?? ''), attach: spaceCjk(files.join('\n')), person: spaceCjk(who === null ? '' : message.from), conv: spaceCjk(corpus.conversations.find((one) => one.key === message.conv).title) },
          };
        }),
      { syncedAt: at },
    );
  });
  // The id of each chat message, by where and when it was written.
  for (const message of corpus.messages.filter((one) => one.conv !== undefined)) {
    const channel = channelOf(message);
    const row = db.prepare('SELECT m.id FROM messages m WHERE m.channel = ? AND m.conv_id = ? AND m.sent_at = ? AND m.text = ? ORDER BY m.id LIMIT 1').get(channel, conversationOf.get(message.conv), message.at, message.text);
    if (row === undefined) throw new Error(`the message ${message.key} was not written`);
    idOf.set(message.key, Number(row.id));
  }

  // Mail: each with its copy, and its conversation with its sender.
  let uid = 0;
  for (const message of corpus.messages.filter((one) => one.channel === 'mail')) {
    uid += 1;
    const own = message.from.address.toLowerCase() === OWNER_MAIL;
    const { messageId } = upsertMail(
      db,
      {
        messageId: `<corpus-${message.key}@example.invalid>`,
        from: [message.from],
        to: [message.to],
        cc: [],
        subject: message.subject,
        text: message.text,
        html: '',
        sentAt: message.at,
        attachments: (message.attachments ?? []).map((filename) => ({ filename, mime: 'application/octet-stream', size: 0 })),
      },
      { folder: own ? 'Sent' : 'INBOX', uidvalidity: '1', uid, archiveId: 0 },
      { now: message.at, owner: OWNER_MAIL },
    );
    idOf.set(message.key, Number(messageId));
  }

  // To-dos, in the order of the corpus: made, and then what was done with them, each when the corpus says.
  for (const todo of corpus.todos) {
    const given = todo.given !== undefined;
    const id = createTodo(db, {
      title: todo.title,
      dueAt: todo.due ?? null,
      dueText: todo.dueText ?? '',
      // Work given out is the owner's to keep track of, not to do (2026-12-19).
      ownerIsMe: !given,
      assignee: todo.given ?? '',
      tier: todo.from === undefined ? 'manual' : 'high',
      fromMessageId: todo.from === undefined ? null : idOf.get(todo.from),
      sources: todo.from === undefined ? [] : [{ messageId: idOf.get(todo.from), role: 'origin' }],
      // One made by hand is the owner's own doing, and is audited as such; the rest are the workbench's.
      actor: todo.from === undefined ? 'owner' : '',
      now: todo.made,
    });
    todoOf.set(todo.key, id);
    if (todo.confirmed !== undefined) confirmTodo(db, id, { now: todo.confirmed });
    if (todo.answer !== undefined) {
      // What the engine keeps of the other side's word (src/todo/engine.js): an event that points at the message.
      inTransaction(db, () => {
        db.prepare("INSERT INTO todo_events (todo_id, action, reason, at, message_id) VALUES (?, 'evidence', ?, ?, ?)").run(id, todo.answer.said, todo.answer.at, idOf.get(todo.answer.message));
        db.prepare('UPDATE todos SET evidence_at = ? WHERE id = ?').run(todo.answer.at, id);
      });
    }
    if (todo.done !== undefined) doneTodo(db, id, { now: todo.done });
  }
  return { corpus, idOf, conversationOf, todoOf };
}
