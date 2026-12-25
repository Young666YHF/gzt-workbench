import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { conversationDetail, listConversations, markRead, patchConversation, topSeq } from '../../src/server/read/conversations.js';
import { createFileCheck } from '../../src/server/read/files.js';
import { makeSeeder } from '../helpers/seed.js';
import { fixture, migrated } from '../helpers.js';

const BASE = 1796300000000;
const SECOND = 1000;
const FILES = fixture('attach/conversations');
mkdirSync(FILES, { recursive: true });
const THERE = path.join(FILES, 'real.png');
writeFileSync(THERE, 'a picture');
const hasFile = createFileCheck({ roots: [FILES] });
const plain = (value) => JSON.parse(JSON.stringify(value));

/** Five conversations of every kind, by what the owner chose for them and by how recent they are. */
function world() {
  const db = migrated();
  const s = makeSeeder(db);
  const bob = s.person('Bob');
  const me = s.person('Me', { self: true });
  const pinned = s.conversation({ title: '置顶的群', type: 'group', pinned: 1, lastMsgAt: BASE + 1 * SECOND });
  const quiet = s.conversation({ title: 'Quiet', type: 'single', peer: s.person('Quiet One'), lastMsgAt: BASE + 3 * SECOND });
  const room = s.conversation({ title: 'Room', type: 'group', categoryId: 2, lastMsgAt: BASE + 5 * SECOND });
  const notices = s.conversation({ title: 'Notices', type: 'app', lastMsgAt: BASE + 8 * SECOND });
  const chat = s.conversation({ title: 'Bob', type: 'single', peer: bob, lastMsgAt: BASE + 10 * SECOND, muted: 1 });
  const ids = {
    roomFile: s.message(room, { text: '报表', from: bob, at: BASE + 5 * SECOND, attachments: [{ kind: 'file', name: '报表.xlsx', size: 5, local_path: THERE }] }),
    chatHello: s.message(chat, { text: '你好', from: bob, at: BASE + 10 * SECOND }),
  };
  // The sync has read the archive up to the last of them.
  s.state({ lastId: 2 });
  return { db, s, bob, me, pinned, quiet, room, notices, chat, ids };
}

const idsOf = (page) => page.items.map((item) => item.id);

test('the list of conversations has the pinned ones first and the rest by their last message, newest first, each with what is new in it and its last message', (t) => {
  const { db, pinned, quiet, room, notices, chat, ids } = world();
  t.after(() => db.close());
  const page = listConversations(db, {});
  assert.deepEqual(idsOf(page), [pinned, chat, notices, room, quiet]);
  assert.equal(page.next, null);
  assert.deepEqual(plain(page.items[1]), {
    id: chat,
    channel: 'wecom',
    type: 'single',
    title: 'Bob',
    pinned: 0,
    muted: 1,
    categoryId: null,
    lastMsgAt: BASE + 10 * SECOND,
    lastReadAt: 0,
    newCount: 1,
    lastMessage: { id: ids.chatHello, type: 'text', text: '你好', senderName: 'Bob', sentAt: BASE + 10 * SECOND, isSelf: 0, isRevoked: 0, filename: '' },
  });
  // Nothing was said after the installation in the others; the pinned one has no message at all.
  assert.deepEqual(
    page.items.map((item) => [item.title, item.newCount, item.lastMessage === null]),
    [
      ['置顶的群', 0, true],
      ['Bob', 1, false],
      ['Notices', 0, true],
      ['Room', 0, false],
      ['Quiet', 0, true],
    ],
  );
  assert.equal(page.items[3].lastMessage.id, ids.roomFile);
});

test('the list goes on page by page without anything twice or left out, pinned or not', (t) => {
  const { db, pinned, chat } = world();
  t.after(() => db.close());
  const first = listConversations(db, { limit: 2 });
  assert.equal(first.items.length, 2);
  assert.equal(first.items[0].id, pinned);
  assert.equal(first.items[1].id, chat);
  assert.equal(first.next, `0.${BASE + 10 * SECOND}.${chat}`, 'the key of the last one on the page: whether pinned, the time, the id');
  const second = listConversations(db, { limit: 2, cursor: first.next });
  assert.deepEqual(second.items.map((item) => item.title), ['Notices', 'Room']);
  const third = listConversations(db, { limit: 2, cursor: second.next });
  assert.deepEqual(third.items.map((item) => item.title), ['Quiet']);
  assert.equal(third.next, null);
  // A page that is exactly full, at the end of the list, says that there is no more.
  assert.equal(listConversations(db, { limit: 5 }).next, null);
  // A cursor that is not one of the list's is refused.
  assert.throws(() => listConversations(db, { cursor: 'nonsense' }), /cursor/);
  // Never more than a hundred on a page, never less than one.
  assert.equal(listConversations(db, { limit: 500 }).items.length, 5);
  assert.equal(listConversations(db, { limit: 0 }).items.length, 1);
});

test('the list is narrowed by channel, by type, by category, by a word in the title and by state', (t) => {
  const { db, pinned, quiet, room, notices, chat } = world();
  t.after(() => db.close());
  const of = (filters) => listConversations(db, filters).items.map((item) => item.title);
  assert.deepEqual(idsOf(listConversations(db, {})), [pinned, chat, notices, room, quiet]);
  assert.deepEqual(of({ channel: 'wecom' }), ['置顶的群', 'Bob', 'Notices', 'Room', 'Quiet']);
  assert.deepEqual(of({ channel: 'mail' }), []);
  assert.deepEqual(of({ type: 'single' }), ['Bob', 'Quiet']);
  assert.deepEqual(of({ type: 'app' }), ['Notices']);
  assert.deepEqual(of({ type: 'group' }), ['置顶的群', 'Room']);
  assert.deepEqual(of({ categoryId: 2 }), ['Room']);
  // The word is looked for in the title, in any case of the Latin letters.
  assert.deepEqual(of({ q: 'oo' }), ['Room']);
  assert.deepEqual(of({ q: 'ROO' }), ['Room']);
  assert.deepEqual(of({ q: '置顶' }), ['置顶的群']);
  assert.deepEqual(of({ q: 'nothing of the kind' }), []);
  assert.deepEqual(of({ state: 'all' }), ['置顶的群', 'Bob', 'Notices', 'Room', 'Quiet']);
  assert.deepEqual(of({ state: 'unread' }), ['Bob']);
  assert.deepEqual(of({ state: 'unmuted' }), ['置顶的群', 'Notices', 'Room', 'Quiet']);
  assert.deepEqual(of({ state: 'pinned' }), ['置顶的群']);
  // And together.
  assert.deepEqual(of({ type: 'single', state: 'unread' }), ['Bob']);
  assert.deepEqual(of({ type: 'group', state: 'unread' }), []);
  assert.deepEqual([pinned, quiet, room, notices, chat].length, 5);
});

test('the detail of a conversation adds how many messages and files it holds and where what is new begins', (t) => {
  const { db, s, bob, room, chat, notices, ids } = world();
  t.after(() => db.close());
  s.message(room, { text: '再来一张', from: bob, at: BASE + 6 * SECOND, type: 'image', attachments: [{ kind: 'image', name: 'a.png', size: 5, local_path: THERE }] });
  const ofRoom = conversationDetail(db, room, { hasFile });
  assert.equal(ofRoom.conversation.id, room);
  assert.deepEqual([ofRoom.messageCount, ofRoom.attachmentCount, ofRoom.firstNew], [2, 2, null], 'a group: nothing is new in it that does not mention the owner');
  const ofChat = conversationDetail(db, chat, { hasFile });
  assert.deepEqual([ofChat.messageCount, ofChat.attachmentCount], [1, 0]);
  assert.deepEqual(plain(ofChat.firstNew), { id: ids.chatHello, sentAt: BASE + 10 * SECOND });
  // Once it is read, there is no first new message.
  db.prepare('UPDATE conversations SET read_seq = 2 WHERE id = ?').run(chat);
  assert.equal(conversationDetail(db, chat, { hasFile }).firstNew, null);
  assert.equal(conversationDetail(db, notices, { hasFile }).firstNew, null);
  assert.deepEqual([conversationDetail(db, notices, { hasFile }).messageCount, conversationDetail(db, notices, { hasFile }).attachmentCount], [0, 0]);
  assert.equal(conversationDetail(db, 9999, { hasFile }), null);
});

test('what the owner chooses for a conversation is changed, and only that; a category that is not there is refused', (t) => {
  const { db, pinned, room, chat } = world();
  t.after(() => db.close());
  const nowPinned = patchConversation(db, room, { pinned: 1 });
  assert.deepEqual([nowPinned.id, nowPinned.pinned, nowPinned.muted, nowPinned.categoryId], [room, 1, 0, 2]);
  // The list shows the choice at once: the one pinned just now, then the one that was pinned before.
  assert.deepEqual(idsOf(listConversations(db, { state: 'pinned' })), [room, pinned]);
  const recategorised = patchConversation(db, room, { categoryId: null, muted: 1 });
  assert.deepEqual([recategorised.categoryId, recategorised.muted, recategorised.pinned], [null, 1, 1]);
  assert.deepEqual(listConversations(db, { state: 'unmuted' }).items.some((item) => item.id === room), false);
  // Taken off again.
  assert.deepEqual([patchConversation(db, room, { pinned: 0 }).pinned, patchConversation(db, room, { muted: 0 }).muted], [0, 0]);
  assert.deepEqual(idsOf(listConversations(db, { state: 'pinned' })), [pinned]);
  // A category that does not exist is not given.
  assert.throws(() => patchConversation(db, room, { categoryId: 999 }), /FOREIGN KEY/);
  assert.equal(patchConversation(db, 9999, { pinned: 1 }), null);
  assert.equal(listConversations(db, { type: 'group', q: 'Bob' }).items.length, 0, 'the title of another conversation is not its');
  assert.equal(listConversations(db, { q: 'Bob' }).items[0].id, chat);
});

test('read to the moment the sync has got to, and never back', (t) => {
  const { db, chat, ids } = world();
  t.after(() => db.close());
  assert.equal(topSeq(db, 'wecom'), 2);
  assert.equal(topSeq(db, 'mail'), 0, 'a channel that was never synced');
  const read = markRead(db, chat, { seq: topSeq(db, 'wecom'), at: BASE + 100 * SECOND });
  assert.deepEqual(plain(read), { readSeq: 2, lastReadAt: BASE + 100 * SECOND });
  // Nothing is new in it any more.
  assert.equal(listConversations(db, { state: 'unread' }).items.length, 0);
  assert.equal(conversationDetail(db, chat, { hasFile }).firstNew, null);
  // Read again from an earlier place, or at an earlier time: neither goes back.
  const again = markRead(db, chat, { seq: 1, at: BASE + 50 * SECOND });
  assert.deepEqual(plain(again), { readSeq: 2, lastReadAt: BASE + 100 * SECOND });
  const later = markRead(db, chat, { seq: 5, at: BASE + 200 * SECOND });
  assert.deepEqual(plain(later), { readSeq: 5, lastReadAt: BASE + 200 * SECOND });
  assert.equal(markRead(db, 9999, { seq: 1, at: BASE }), null);
  assert.ok(ids.chatHello > 0);
});

test('never more than a hundred conversations on a page, however many are asked for and however many there are', (t) => {
  const { db, s } = world();
  t.after(() => db.close());
  for (let i = 0; i < 100; i += 1) s.conversation({ title: `群 ${i}`, type: 'group', lastMsgAt: BASE + i });
  const page = listConversations(db, { limit: 500 });
  assert.equal(page.items.length, 100);
  assert.notEqual(page.next, null);
  const rest = listConversations(db, { limit: 500, cursor: page.next });
  assert.equal(rest.items.length, 5);
  assert.equal(rest.next, null);
});

test('reading a conversation takes it to its newest message, wherever the place of the sync is at the moment', (t) => {
  const { db, s, bob, room, chat, ids } = world();
  t.after(() => db.close());
  const again = s.message(room, { text: '再来一张', from: bob, at: BASE + 6 * SECOND });
  // A full remap of the archive is going on: the sync's place is back at the start, while every message is where it was.
  db.prepare("UPDATE sync_state SET cursor = '{\"lastId\":0}' WHERE channel = 'wecom'").run();
  assert.equal(topSeq(db, 'wecom'), 0);
  assert.equal(listConversations(db, { state: 'unread' }).items.some((item) => item.id === chat), true);
  const read = markRead(db, chat, { seq: topSeq(db, 'wecom'), at: BASE + 100 * SECOND });
  // Taken to the last message that is in the conversation, not to the sync's place.
  assert.equal(read.readSeq, ids.chatHello);
  assert.equal(listConversations(db, { state: 'unread' }).items.some((item) => item.id === chat), false, 'nothing is new in it any more');
  // To the newest of those in it, not to its first one: the place is an arrival number (this one came third).
  assert.equal(markRead(db, room, { seq: 0, at: BASE + 100 * SECOND }).readSeq, 3);
  assert.equal(listConversations(db, { state: 'unread' }).items.some((item) => item.id === room), false, 'nothing is new in it any more');
  // And it never goes back.
  assert.equal(markRead(db, room, { seq: 0, at: BASE + 50 * SECOND }).readSeq, 3);
});
test('the last message of a conversation comes with the name of its file: from its attachment, or from what a channel keeps of a file that is not on this computer', (t) => {
  const { db, s, room, notices } = world();
  t.after(() => db.close());
  assert.equal(listConversations(db, {}).items.find((one) => one.id === room).lastMessage.filename, '报表.xlsx');
  // A picture is no file: the last message being one, no name is sent.
  s.message(notices, { attachments: [{ kind: 'image', name: 'a.png', size: 5, local_path: THERE }] });
  assert.equal(listConversations(db, {}).items.find((one) => one.id === notices).lastMessage.filename, '');
  // A file of Quantum Secret Message: nothing of it is on this computer; the row keeps its name and nothing more of it.
  const talk = Number(db.prepare("INSERT INTO conversations (channel, ext_id, type, title, updated_at) VALUES ('qmx', 'g-9', 'group', '密信群', 1)").run().lastInsertRowid);
  const at = BASE + 20 * SECOND;
  const put = (uid, type, text, meta, arrival) =>
    Number(db.prepare("INSERT INTO messages (channel, conv_id, ext_uid, sender_name, sent_at, type, text, meta_json, archive_id, synced_at) VALUES ('qmx', ?, ?, '老王', ?, ?, ?, ?, ?, 1)").run(talk, uid, at, type, text, meta, arrival).lastInsertRowid);
  const named = put('uid-9', 'file', '', JSON.stringify({ filename: '安全月报.pdf' }), 9);
  assert.deepEqual(plain(listConversations(db, { channel: 'qmx' }).items[0].lastMessage), { id: named, type: 'file', text: '', senderName: '老王', sentAt: at, isSelf: 0, isRevoked: 0, filename: '安全月报.pdf' });
  // A row of which nothing is kept in `meta` (not even an empty object, as a row written by hand has it) is read all the same.
  const bare = put('uid-10', 'text', '一句话', '', 10);
  assert.deepEqual(plain(listConversations(db, { channel: 'qmx' }).items[0].lastMessage), { id: bare, type: 'text', text: '一句话', senderName: '老王', sentAt: at, isSelf: 0, isRevoked: 0, filename: '' });
});
