import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { conversationById, conversationSummary } from '../../src/server/read/conversations.js';
import { createFileCheck } from '../../src/server/read/files.js';
import { filterSql } from '../../src/server/read/filters.js';
import { newCount } from '../../src/server/read/counts.js';
import { feedPage, feedStatement, conversationsIn, getMessage, keyOf, messagesPage, MOST_KEPT_CONVERSATIONS, parseKey } from '../../src/server/read/messages.js';
import { searchMessages } from '../../src/server/read/search.js';
import { makeSeeder } from '../helpers/seed.js';
import { fixture, migrated } from '../helpers.js';

const BASE = 1796300000000;
const SECOND = 1000;

/** Files of the attachments: one that is there, one that is not. Written again each time in place: nothing is ever removed. */
const FILES = fixture('attach/read');
mkdirSync(FILES, { recursive: true });
const THERE = path.join(FILES, 'real.png');
const MISSING = path.join(FILES, 'missing.png');
writeFileSync(THERE, 'a picture');
const hasFile = createFileCheck({ roots: [FILES] });
const plain = (value) => JSON.parse(JSON.stringify(value));
const key = (sentAt, id) => `${sentAt}.${id}`;

/** One conversation of 120 messages, three to a second, written in another order than their time. */
function bigConversation() {
  const db = migrated();
  const s = makeSeeder(db);
  const bob = s.person('Bob');
  const me = s.person('Me', { self: true });
  const chat = s.conversation({ title: 'Big', type: 'group' });
  const order = [...Array(120).keys()];
  // Every other one from the end, every other from the start: a fixed shuffle.
  const shuffled = order.filter((_, i) => i % 2 === 0).concat(order.filter((_, i) => i % 2 === 1).reverse());
  const ofNumber = new Map();
  for (const n of shuffled) ofNumber.set(n, s.message(chat, { text: `消息 ${n}`, from: n % 5 === 0 ? me : bob, at: BASE + Math.floor(n / 3) * SECOND }));
  // By time, then by id: how the pages are cut.
  const inOrder = [...ofNumber].map(([n, id]) => ({ n, id, sentAt: BASE + Math.floor(n / 3) * SECOND })).sort((a, b) => a.sentAt - b.sentAt || a.id - b.id);
  return { db, s, bob, me, chat, ofNumber, inOrder };
}

test('a page of a conversation is the newest messages from old to new, and says where the page before it begins', (t) => {
  const { db, chat, inOrder } = bigConversation();
  t.after(() => db.close());
  const first = messagesPage(db, { conversationId: chat, limit: 50, hasFile });
  assert.equal(first.conversation.id, chat);
  assert.equal(first.items.length, 50);
  assert.deepEqual(
    first.items.map((m) => m.id),
    inOrder.slice(70).map((m) => m.id),
    'the newest fifty, from old to new',
  );
  assert.equal(first.more.before, key(inOrder[70].sentAt, inOrder[70].id));
  assert.equal(first.more.after, null, 'nothing newer than the newest');
  assert.deepEqual(parseKey(first.more.before), { sentAt: inOrder[70].sentAt, id: inOrder[70].id });
  assert.equal(keyOf({ sent_at: inOrder[70].sentAt, id: inOrder[70].id }), first.more.before);

  const second = messagesPage(db, { conversationId: chat, before: first.more.before, limit: 50, hasFile });
  assert.deepEqual(
    second.items.map((m) => m.id),
    inOrder.slice(20, 70).map((m) => m.id),
    'the fifty before them: nothing of the first page again, and nothing between',
  );
  assert.equal(second.more.before, key(inOrder[20].sentAt, inOrder[20].id));
  const third = messagesPage(db, { conversationId: chat, before: second.more.before, limit: 50, hasFile });
  assert.deepEqual(
    third.items.map((m) => m.id),
    inOrder.slice(0, 20).map((m) => m.id),
  );
  assert.equal(third.more.before, null, 'the beginning is reached');
  // Never more than a hundred on a page, however many are asked for. And what the page says of the conversation is its last message by time, not by id.
  assert.equal(messagesPage(db, { conversationId: chat, limit: 500, hasFile }).items.length, 100);
  assert.equal(first.conversation.lastMessage.id, inOrder[119].id);
  assert.equal(first.conversation.lastMessage.text, `消息 ${inOrder[119].n}`);
  // A last page that is exactly full is the last: nothing is said to be before it that is not.
  let page = messagesPage(db, { conversationId: chat, limit: 40, hasFile });
  const sizes = [page.items.length];
  while (page.more.before !== null) {
    page = messagesPage(db, { conversationId: chat, before: page.more.before, limit: 40, hasFile });
    sizes.push(page.items.length);
  }
  assert.deepEqual(sizes, [40, 40, 40]);
  // And once more: nothing at all, not an error.
  const none = messagesPage(db, { conversationId: chat, before: third.items[0].sentAt - 1 + '.0', limit: 50, hasFile });
  assert.deepEqual(none.items, []);
});

test('a page around one message has it in the middle, with as many before it as after', (t) => {
  const { db, chat, inOrder } = bigConversation();
  t.after(() => db.close());
  const middle = inOrder[60];
  const page = messagesPage(db, { conversationId: chat, around: middle.id, limit: 50, hasFile });
  assert.equal(page.items.length, 50);
  assert.equal(page.items[24].id, middle.id);
  assert.deepEqual(
    page.items.map((m) => m.id),
    inOrder.slice(36, 86).map((m) => m.id),
  );
  assert.equal(page.more.before, key(inOrder[36].sentAt, inOrder[36].id));
  assert.equal(page.more.after, key(inOrder[85].sentAt, inOrder[85].id));
  // Around the oldest: it is the first, and everything after it.
  const oldest = inOrder[0];
  const start = messagesPage(db, { conversationId: chat, around: oldest.id, limit: 50, hasFile });
  assert.equal(start.items[0].id, oldest.id);
  assert.equal(start.items.length, 50);
  assert.equal(start.more.before, null);
  // Around the newest: the room the newer side leaves goes to the older side, so that the page is a whole one.
  const newest = inOrder[119];
  const end = messagesPage(db, { conversationId: chat, around: newest.id, limit: 50, hasFile });
  assert.equal(end.items.length, 50, 'a whole page');
  assert.equal(end.items.at(-1).id, newest.id);
  assert.equal(end.more.after, null);
  assert.equal(end.more.before, key(inOrder[70].sentAt, inOrder[70].id));
  assert.deepEqual(
    end.items.map((m) => m.id),
    inOrder.slice(70).map((m) => m.id),
  );
  // Near the newest, not at it: the newest fifty that hold the message.
  const late = inOrder[110];
  const nearly = messagesPage(db, { conversationId: chat, around: late.id, limit: 50, hasFile });
  assert.equal(nearly.items.length, 50);
  assert.ok(nearly.items.some((m) => m.id === late.id));
  assert.deepEqual(
    nearly.items.map((m) => m.id),
    inOrder.slice(70).map((m) => m.id),
  );
});

test('a page after a key has the messages newer than it, from old to new, and says where the one after it begins', (t) => {
  const { db, chat, inOrder } = bigConversation();
  t.after(() => db.close());
  // From the oldest on: the first fifty, then the fifty after them, then the rest.
  const first = messagesPage(db, { conversationId: chat, around: inOrder[0].id, limit: 50, hasFile });
  const second = messagesPage(db, { conversationId: chat, after: first.more.after, limit: 50, hasFile });
  assert.deepEqual(
    second.items.map((m) => m.id),
    inOrder.slice(50, 100).map((m) => m.id),
  );
  // The page before this one is where it came from: nothing is said of one.
  assert.deepEqual(second.more, { before: null, after: key(inOrder[99].sentAt, inOrder[99].id) });
  const third = messagesPage(db, { conversationId: chat, after: second.more.after, limit: 50, hasFile });
  assert.deepEqual(
    third.items.map((m) => m.id),
    inOrder.slice(100).map((m) => m.id),
  );
  assert.deepEqual(third.more, { before: null, after: null }, 'the newest are reached');
  // A page of one after the oldest.
  assert.deepEqual(messagesPage(db, { conversationId: chat, after: key(inOrder[0].sentAt, inOrder[0].id), limit: 1, hasFile }).items.map((m) => m.id), [inOrder[1].id]);
  // A key that is not one of the conversation's is refused.
  assert.throws(() => messagesPage(db, { conversationId: chat, after: 'nonsense', limit: 50, hasFile }), /cursor/);
  assert.throws(() => messagesPage(db, { conversationId: chat, after: `${BASE}-1.0`, limit: 50, hasFile }), /cursor/);
});

test('the feed goes on page by page without anything twice or left out, with three messages to a second and their ids in another order than their time', (t) => {
  const { db, chat, inOrder } = bigConversation();
  t.after(() => db.close());
  const every = inOrder.map((m) => m.id);
  // Newest first, as the feed has them.
  const newestFirst = [...every].reverse();
  for (const size of [7, 50, 100]) {
    const seen = [];
    let page = feedPage(db, { limit: size, hasFile });
    seen.push(...page.items.map((item) => item.message.id));
    while (page.next !== null) {
      page = feedPage(db, { limit: size, cursor: page.next, hasFile });
      seen.push(...page.items.map((item) => item.message.id));
    }
    assert.deepEqual(seen, newestFirst, `${size} on a page`);
  }
  // Narrowed to the one conversation, and to what is new in it, the same.
  const inChat = [];
  let page = feedPage(db, { conversationId: chat, limit: 9, hasFile });
  inChat.push(...page.items.map((item) => item.message.id));
  while (page.next !== null) {
    page = feedPage(db, { conversationId: chat, limit: 9, cursor: page.next, hasFile });
    inChat.push(...page.items.map((item) => item.message.id));
  }
  assert.deepEqual(inChat, newestFirst);
});

test('a conversation that is not there is no page, and a message of another conversation is not a place to look around in', (t) => {
  const { db, s, bob, chat } = bigConversation();
  t.after(() => db.close());
  assert.equal(messagesPage(db, { conversationId: 999, limit: 50, hasFile }), null);
  const other = s.conversation({ title: 'Other', type: 'group' });
  const there = s.message(other, { text: 'elsewhere', from: bob, at: BASE + 500 * SECOND });
  // A cursor that is not one of this page's is refused, not guessed at.
  assert.throws(() => messagesPage(db, { conversationId: chat, before: 'nonsense', limit: 50, hasFile }), /cursor/);
  assert.throws(() => messagesPage(db, { conversationId: chat, before: `${BASE}-1.0`, limit: 50, hasFile }), /cursor/);
  // A place before the first message is an empty page, and no error.
  assert.deepEqual(messagesPage(db, { conversationId: chat, before: `${BASE - 1}.0`, limit: 50, hasFile }).items, []);
  // A message that is not in the conversation centres nothing.
  const away = messagesPage(db, { conversationId: chat, around: there, limit: 50, hasFile });
  assert.equal(away, null);
});

test('what the page says of a message: who sent it by the name they have now, what it quotes, its files and whether they are there, and its star', (t) => {
  const { db, s, bob, chat } = bigConversation();
  t.after(() => db.close());
  const quoted = s.message(chat, { text: '原文在这里', from: bob, at: BASE + 1000 * SECOND });
  const withFiles = s.message(chat, {
    text: '[图片]',
    from: bob,
    at: BASE + 1001 * SECOND,
    type: 'mixed',
    ocr: '图上的字',
    quote: { text: '原文在这里', sender_name: '老王', send_time: Math.floor(BASE / 1000) + 999 },
    attachments: [
      { kind: 'image', name: 'a.png', size: 143000, width: 800, height: 600, md5: 'ab12', local_path: THERE },
      { kind: 'image', name: 'gone.png', size: 20000, local_path: MISSING },
      { kind: 'file', name: '未下载.pdf', size: 5000 },
    ],
  });
  db.prepare('INSERT INTO stars (message_id, at) VALUES (?, ?)').run(withFiles, BASE);
  const got = getMessage(db, withFiles, { hasFile });
  assert.equal(got.conversation.id, chat);
  assert.deepEqual(got.message, {
    id: withFiles,
    channel: 'wecom',
    conversationId: chat,
    sentAt: BASE + 1001 * SECOND,
    type: 'mixed',
    text: '[图片]',
    sender: { id: bob, name: 'Bob', isSelf: 0 },
    atMe: 0,
    isSelf: 0,
    isRevoked: 0,
    starred: 1,
    original: 0,
    meta: { width: 800, height: 600, ocr: '图上的字' },
    quote: { senderName: '老王', sentAt: BASE + 999 * SECOND, text: '原文在这里' },
    attachments: [
      { id: got.message.attachments[0].id, kind: 'image', filename: 'a.png', ext: 'png', size: 143000, width: 800, height: 600, inline: 0, hasFile: true },
      { id: got.message.attachments[1].id, kind: 'image', filename: 'gone.png', ext: 'png', size: 20000, width: 0, height: 0, inline: 0, hasFile: false },
      { id: got.message.attachments[2].id, kind: 'file', filename: '未下载.pdf', ext: 'pdf', size: 5000, width: 0, height: 0, inline: 0, hasFile: false },
    ],
  });
  assert.ok(got.message.attachments[0].id > 0);
  // The name is the one the contact has now, and the one on the message only when there is none.
  db.prepare("UPDATE people SET name = 'Bobby' WHERE id = ?").run(bob);
  assert.equal(getMessage(db, quoted, { hasFile }).message.sender.name, 'Bobby');
  db.prepare("UPDATE people SET name = '' WHERE id = ?").run(bob);
  assert.equal(getMessage(db, quoted, { hasFile }).message.sender.name, 'Bob');
  // A message that was taken back is a placeholder and nothing more.
  const takenBack = s.message(chat, { text: '这些字已经不在了', from: bob, at: BASE + 1002 * SECOND, revoked: true, attachments: [{ kind: 'file', name: 'x.pdf', size: 5, local_path: THERE }] });
  const back = getMessage(db, takenBack, { hasFile }).message;
  assert.equal(back.text, '[已撤回消息]');
  assert.equal(back.isRevoked, 1);
  assert.deepEqual([back.attachments, back.meta, back.quote], [[], {}, null]);
  // A link keeps what may be shown of it, and is no file.
  const link = s.message(chat, {
    text: '通知',
    from: bob,
    at: BASE + 1003 * SECOND,
    type: 'link',
    attachments: [{ kind: 'link', title: '标题', desc: '说明', url: 'https://example.com/a', file_id: 'CDN-TOKEN', thumb_url: 'https://cdn.example/x' }],
  });
  const shown = getMessage(db, link, { hasFile }).message;
  assert.deepEqual(shown.meta, { title: '标题', desc: '说明', url: 'https://example.com/a' });
  assert.deepEqual(shown.attachments, []);
  assert.equal(getMessage(db, 99999, { hasFile }), null);
});

test('nothing that must not reach a browser is in what the page says', (t) => {
  const { db, s, bob, chat } = bigConversation();
  t.after(() => db.close());
  s.message(chat, {
    text: '带文件',
    from: bob,
    at: BASE + 1000 * SECOND,
    attachments: [{ kind: 'file', name: '报表.xlsx', size: 5, md5: 'ef56deadbeef', local_path: THERE, file_id: 'CDN-TOKEN-VALUE' }],
  });
  const shown = JSON.stringify(messagesPage(db, { conversationId: chat, limit: 5, hasFile }).items) + JSON.stringify(feedPage(db, { limit: 5, hasFile }).items);
  for (const secret of [FILES, 'real.png', 'ext_uid', '1680000000000001/', 'ef56deadbeef', 'CDN-TOKEN', 'local_path', 'archive_id', 'synced_at', 'mentions']) {
    assert.ok(!shown.includes(secret), secret);
  }
});

/** Three conversations, with messages between them in time, and what is new in them. */
function several() {
  const db = migrated();
  const s = makeSeeder(db);
  const bob = s.person('Bob');
  const me = s.person('Me', { self: true });
  const room = s.conversation({ title: 'Room', type: 'group' });
  const chat = s.conversation({ title: 'Bob', type: 'single', peer: bob });
  const work = s.conversation({ title: 'Work', type: 'group', categoryId: 2 });
  const ids = {
    roomFile: s.message(room, { text: '报表在这里', from: bob, at: BASE + 1 * SECOND, attachments: [{ kind: 'file', name: '报表.xlsx', size: 5, local_path: THERE }] }),
    chatHello: s.message(chat, { text: '你好', from: bob, at: BASE + 2 * SECOND }),
    roomMine: s.message(room, { text: '我发的', from: me, at: BASE + 3 * SECOND }),
    roomAtMe: s.message(room, { text: 'Me 看一下', from: bob, at: BASE + 4 * SECOND, atMe: true }),
    workLink: s.message(work, { text: '链接', from: bob, at: BASE + 5 * SECOND, type: 'link', attachments: [{ kind: 'link', title: '通知', desc: '请看', url: 'https://example.com/' }] }),
    workImage: s.message(work, { text: '[图片]', from: bob, at: BASE + 6 * SECOND, type: 'image', attachments: [{ kind: 'image', name: 'a.png', size: 5, local_path: THERE }] }),
    chatVoice: s.message(chat, { text: '转写出来的字', from: bob, at: BASE + 7 * SECOND, type: 'voice', voice: '转写出来的字' }),
    chatLater: s.message(chat, { text: '再见', from: bob, at: BASE + 20 * SECOND }),
  };
  // Everything so far was there when the workbench was installed: eight arrivals.
  db.prepare('UPDATE conversations SET read_seq = 8').run();
  Object.assign(ids, {
    chatNew: s.message(chat, { text: '新的', from: bob, at: BASE + 30 * SECOND }),
    roomQuiet: s.message(room, { text: '群里没有人提到我', from: bob, at: BASE + 31 * SECOND }),
    roomAtMeNew: s.message(room, { text: 'Me 又一次', from: bob, at: BASE + 32 * SECOND, atMe: true }),
  });
  db.prepare('INSERT INTO stars (message_id, at) VALUES (?, ?)').run(ids.roomAtMe, BASE);
  return { db, s, bob, me, room, chat, work, ids };
}

const names = (page) => page.items.map((item) => item.message.id);

test('the feed is everything newest first, page by page, each message with its conversation', (t) => {
  const { db, bob, chat, room, ids } = several();
  t.after(() => db.close());
  const first = feedPage(db, { limit: 4, hasFile });
  assert.deepEqual(names(first), [ids.roomAtMeNew, ids.roomQuiet, ids.chatNew, ids.chatLater]);
  assert.deepEqual(plain(first.items[2]), {
    message: {
      id: ids.chatNew,
      channel: 'wecom',
      conversationId: chat,
      sentAt: BASE + 30 * SECOND,
      type: 'text',
      text: '新的',
      sender: { id: bob, name: 'Bob', isSelf: 0 },
      atMe: 0,
      isSelf: 0,
      isRevoked: 0,
      starred: 0,
      original: 0,
      meta: {},
      quote: null,
      attachments: [],
    },
    conversation: { id: chat, channel: 'wecom', type: 'single', title: 'Bob' },
  });
  const second = feedPage(db, { limit: 4, cursor: first.next, hasFile });
  assert.deepEqual(names(second), [ids.chatVoice, ids.workImage, ids.workLink, ids.roomAtMe]);
  const third = feedPage(db, { limit: 4, cursor: second.next, hasFile });
  assert.deepEqual(names(third), [ids.roomMine, ids.chatHello, ids.roomFile]);
  assert.equal(third.next, null);
  // A last page that is exactly full is the last.
  const all = feedPage(db, { limit: 11, hasFile });
  assert.equal(all.items.length, 11);
  assert.equal(all.next, null);
  // The conversations are the right ones.
  assert.deepEqual(
    first.items.map((item) => [item.conversation.id, item.conversation.type, item.conversation.title]),
    [
      [room, 'group', 'Room'],
      [room, 'group', 'Room'],
      [chat, 'single', 'Bob'],
      [chat, 'single', 'Bob'],
    ],
  );
  // A cursor that is not one of the feed's is refused.
  assert.throws(() => feedPage(db, { cursor: 'nonsense', hasFile }), /cursor/);
  // A limit is cut to a hundred and never below one.
  assert.equal(feedPage(db, { limit: 500, hasFile }).items.length, 11);
  assert.equal(feedPage(db, { limit: 0, hasFile }).items.length, 1);
});

test('every filter of the feed narrows it, and filters can be put together', (t) => {
  const { db, bob, me, room, chat, work, ids } = several();
  t.after(() => db.close());
  const of = (filters) => feedPage(db, { ...filters, hasFile }).items.map((item) => item.message.id);
  assert.deepEqual(of({ convType: 'single' }), [ids.chatNew, ids.chatLater, ids.chatVoice, ids.chatHello]);
  assert.deepEqual(of({ categoryId: 2 }), [ids.workImage, ids.workLink]);
  assert.deepEqual(of({ conversationId: room }), [ids.roomAtMeNew, ids.roomQuiet, ids.roomAtMe, ids.roomMine, ids.roomFile]);
  assert.deepEqual(of({ senderId: me }), [ids.roomMine]);
  assert.deepEqual(of({ type: 'image' }), [ids.workImage]);
  assert.deepEqual(of({ with: 'attach' }), [ids.workImage, ids.roomFile]);
  assert.deepEqual(of({ with: 'image' }), [ids.workImage]);
  assert.deepEqual(of({ with: 'link' }), [ids.workLink]);
  assert.deepEqual(of({ with: 'card' }), []);
  assert.deepEqual(of({ with: 'transcript' }), [ids.chatVoice]);
  assert.deepEqual(of({ atMe: 1 }), [ids.roomAtMeNew, ids.roomAtMe]);
  assert.deepEqual(of({ starred: 1 }), [ids.roomAtMe]);
  assert.deepEqual(of({ toMe: 1 }), [ids.roomAtMeNew, ids.chatNew, ids.chatLater, ids.chatVoice, ids.roomAtMe, ids.chatHello]);
  assert.deepEqual(of({ newOnly: 1 }), [ids.roomAtMeNew, ids.chatNew]);
  assert.deepEqual(of({ since: BASE + 5 * SECOND, until: BASE + 20 * SECOND }), [ids.chatLater, ids.chatVoice, ids.workImage, ids.workLink]);
  assert.deepEqual(of({ channel: 'wecom' }).length, 11);
  assert.deepEqual(of({ channel: 'mail' }), []);
  assert.deepEqual(of({ nonsense: 'x' }), of({}), 'a filter that is not one is no filter');
  // Together: from Bob, in the room, mentioning the owner.
  assert.deepEqual(of({ conversationId: room, senderId: bob, atMe: 1 }), [ids.roomAtMeNew, ids.roomAtMe]);
});

test('the pieces of a filter say what they ask in SQL, with their values apart', () => {
  assert.deepEqual(filterSql({}), { where: '', params: [] });
  const all = filterSql({ channel: 'wecom', convType: 'group', categoryId: 2, conversationId: 7, senderId: 3, type: 'voice', with: 'transcript', atMe: 1, starred: 1, toMe: 1, newOnly: 1, since: 5, until: 9 });
  assert.deepEqual(all.params, ['wecom', 'group', 2, 7, 3, 'voice', 5, 9], 'a value for each piece that takes one');
  // Every one of the twelve filters has a hand in it: taking any one out changes the SQL.
  const everyFilter = { channel: 'wecom', convType: 'group', categoryId: 2, conversationId: 7, senderId: 3, type: 'voice', with: 'transcript', atMe: 1, starred: 1, toMe: 1, newOnly: 1, since: 5, until: 9 };
  assert.equal(Object.keys(everyFilter).length, 13);
  for (const name of Object.keys(everyFilter)) {
    const without = { ...everyFilter };
    delete without[name];
    assert.notEqual(filterSql(without).where, all.where, name);
  }
  // A filter left out is not in the SQL at all; so is one that is not one of the known.
  const none = filterSql({ atMe: 0, starred: 0, toMe: 0, newOnly: 0, nonsense: 'x' });
  assert.deepEqual(none, { where: '', params: [] });
  for (const fragment of ['m.channel = ?', 'c.type = ?', 'c.category_id = ?', 'm.conv_id = ?', 'm.sender_id = ?', 'm.type = ?', 'm.at_me = 1', 'm.sent_at >= ?', 'm.sent_at <= ?']) {
    assert.ok(all.where.includes(fragment), fragment);
  }
  // A word that is not one of the four is no filter of files.
  assert.deepEqual(filterSql({ with: 'anything' }), { where: '', params: [] });
});

test('a feed asked to leave notices out does not count a notice of the system or a message taken back; it is a flag, and off or absent it is no filter', () => {
  // The piece is wrapped in its brackets as `toMe` and `newOnly` are, and then in those of the whole.
  assert.deepEqual(filterSql({ noNotices: 1 }), { where: "((m.type NOT IN ('system', 'revoked')))", params: [] });
  for (const off of [{}, { noNotices: 0 }, { noNotices: false }]) assert.deepEqual(filterSql(off), { where: '', params: [] });
  // With the rest: one more piece, in its place, and no value of its own.
  const withIt = filterSql({ channel: 'wecom', noNotices: 1, since: 5 });
  assert.deepEqual(withIt, { where: "(m.channel = ?) AND ((m.type NOT IN ('system', 'revoked'))) AND (m.sent_at >= ?)", params: ['wecom', 5] });
});

test('the summary of a conversation is what the list shows of it', (t) => {
  const { db, s, bob, chat, ids } = several();
  t.after(() => db.close());
  assert.deepEqual(
    conversationSummary({
      id: chat,
      channel: 'wecom',
      type: 'single',
      title: 'Bob',
      pinned: 1,
      muted: 0,
      category_id: null,
      last_msg_at: BASE + 30 * SECOND,
      last_read_at: BASE,
      new_count: 2,
      last: JSON.stringify({ id: ids.chatNew, type: 'text', text: '新的', senderName: 'Bob', sentAt: BASE + 30 * SECOND, isSelf: 0, isRevoked: 0 }),
    }),
    {
      id: chat,
      channel: 'wecom',
      type: 'single',
      title: 'Bob',
      pinned: 1,
      muted: 0,
      categoryId: null,
      lastMsgAt: BASE + 30 * SECOND,
      lastReadAt: BASE,
      newCount: 2,
      lastMessage: { id: ids.chatNew, type: 'text', text: '新的', senderName: 'Bob', sentAt: BASE + 30 * SECOND, isSelf: 0, isRevoked: 0, filename: '' },
    },
  );
  // A long text is cut to a hundred and twenty characters; no message at all is null.
  const long = '很'.repeat(200);
  const cut = conversationSummary({ id: 1, channel: 'wecom', type: 'group', title: '', pinned: 0, muted: 0, category_id: null, last_msg_at: 0, last_read_at: 0, new_count: 0, last: JSON.stringify({ id: 9, type: 'text', text: long, senderName: '', sentAt: 0, isSelf: 1, isRevoked: 0 }) });
  assert.equal(cut.lastMessage.text.length, 120);
  assert.equal(conversationSummary({ id: 2, channel: 'wecom', type: 'group', title: '空', pinned: 0, muted: 0, category_id: null, last_msg_at: 0, last_read_at: 0, new_count: 0, last: null }).lastMessage, null);
  // From the database: the same, with the last message and the count of what is new looked up.
  const fromDb = conversationById(db, chat, { hasFile });
  assert.equal(fromDb.title, 'Bob');
  assert.equal(fromDb.newCount, 1, 'one message of Bob since it was read');
  assert.equal(fromDb.lastMessage.id, ids.chatNew);
  // By the name the sender has now.
  db.prepare("UPDATE people SET name = 'Bobby' WHERE name = 'Bob'").run();
  assert.equal(conversationById(db, chat, { hasFile }).lastMessage.senderName, 'Bobby');
  assert.equal(fromDb.channel, 'wecom');
  assert.equal(conversationById(db, 9999, { hasFile }), null);
  const empty = s.conversation({ title: 'Nothing said yet', type: 'group' });
  assert.equal(conversationById(db, empty, { hasFile }).lastMessage, null);
  assert.equal(conversationById(db, empty, { hasFile }).lastMsgAt, 0);
});

test('a voice message with nothing said is no transcript, and a message of text with pictures is an image', (t) => {
  const { db, s, bob, room, ids } = several();
  t.after(() => db.close());
  const unsaid = s.message(room, { text: '', from: bob, at: BASE + 40 * SECOND, type: 'voice' });
  const withText = s.message(room, { text: '', from: bob, at: BASE + 41 * SECOND, type: 'mixed', attachments: [{ kind: 'image', name: 'b.png', size: 5, local_path: THERE }] });
  const of = (filters) => feedPage(db, { ...filters, hasFile }).items.map((item) => item.message.id);
  // Both are voice messages; only the one with a transcript is a transcript.
  assert.deepEqual(of({ type: 'voice' }), [unsaid, ids.chatVoice]);
  assert.deepEqual(of({ with: 'transcript' }), [ids.chatVoice]);
  // The one that is text and pictures is an image too.
  assert.deepEqual(of({ with: 'image' }), [withText, ids.workImage]);
});

test('a page of the feed is read in its order from an index, from the newest on; a page of what is new, or of what is starred, starts from those messages', (t) => {
  const { db } = several();
  t.after(() => db.close());
  const plan = (statement) => db.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...statement.params).map((row) => row.detail).join('\n');
  // The feed of everything: nothing is sorted, the newest are read in their order, and the reading stops at the end of the page.
  const everything = plan(feedStatement({}, null));
  assert.match(everything, /messages_by_sent/, everything);
  assert.doesNotMatch(everything, /TEMP B-TREE/, everything);
  // What is new is few, and scattered through everything: the page starts from those messages, each found where its conversation was read to.
  const fresh = plan(feedStatement({ newOnly: 1 }, null));
  assert.match(fresh, /messages_by_arrival/, fresh);
  assert.doesNotMatch(fresh, /SCAN m USING INDEX messages_by_sent/, fresh);
  assert.match(fresh, /TEMP B-TREE FOR ORDER BY/, 'only those are sorted');
  // So with what is starred: the page starts from the stars, and does not look for them again from the newest on.
  const starred = plan(feedStatement({ starred: 1 }, null));
  assert.match(starred, /SCAN stars/, starred);
  assert.doesNotMatch(starred, /SCAN m USING INDEX messages_by_sent/, starred);
  assert.equal(feedStatement({ starred: 1 }, null).sql.includes('EXISTS'), false);
  // Of what is new and starred both: from the new ones, the stars looked for among them.
  const both = plan(feedStatement({ newOnly: 1, starred: 1 }, null));
  assert.match(both, /messages_by_arrival/, both);
  assert.match(both, /SEARCH s EXISTS/, both);
  // The other filters are asked as they are.
  assert.match(feedStatement({ starred: 1, categoryId: 2 }, null).sql, /c\.category_id = \?/);
  // Of a category with few conversations: the page starts from the conversations of the category, each read by its own messages,
  // and not from the newest of everything on, which on a full archive goes through much of it when the category has few messages of late.
  const category = feedStatement({ categoryId: 2 }, null, 50, 2);
  const ofCategory = plan(category);
  assert.match(ofCategory, /messages_by_conversation/, ofCategory);
  assert.doesNotMatch(ofCategory, /SCAN m USING INDEX messages_by_sent/, ofCategory);
  assert.match(category.sql, /ROW_NUMBER\(\) OVER \(PARTITION BY m\.conv_id ORDER BY m\.sent_at DESC, m\.id DESC\)/);
  assert.equal(category.params.at(-1), 51, 'of each conversation no more than a page and one are kept');
  // With a category of as many conversations as are kept by their own.
  assert.match(plan(feedStatement({ categoryId: 2 }, null, 50, MOST_KEPT_CONVERSATIONS)), /messages_by_conversation/);
  // A category with many a conversation has messages of late, as a rule: read from the newest on, the category asked of each,
  // so that the messages of all its conversations are not sorted.
  const wide = feedStatement({ categoryId: 2 }, null, 50, MOST_KEPT_CONVERSATIONS + 1);
  const ofWide = plan(wide);
  assert.match(ofWide, /messages_by_sent/, ofWide);
  assert.doesNotMatch(wide.sql, /ROW_NUMBER/, wide.sql);
  assert.deepEqual(wide.params, [2]);
  // Other filters with the category are asked inside, where they narrow before anything is kept.
  assert.match(feedStatement({ categoryId: 2, type: 'link' }, null, 50, 2).sql, /\(m\.type = \?\)/);
  // What is new and what is starred start from those, the category asked of them, however many conversations it has.
  assert.match(plan(feedStatement({ categoryId: 2, newOnly: 1 }, null, 50, 2)), /messages_by_arrival/);
  assert.match(plan(feedStatement({ categoryId: 2, starred: 1 }, null, 50, 2)), /SCAN stars/);
  // From the page of the feed itself: the conversations of the category are counted, and the page read by its own.
  assert.match(plan(feedStatement({ categoryId: 2 }, null, 50, conversationsIn(db, 2))), /messages_by_conversation/);
  assert.equal(conversationsIn(db, 2), 1, 'the one conversation the tests put in it');
  assert.equal(conversationsIn(db, 5), 0);
  // The order of the joins is kept on purpose and not left to the planner: on a database of the tests the planner chooses as well,
  // on a full one it reads everything from the newest on, to find a few.
  assert.match(feedStatement({ newOnly: 1 }, null).sql, /conversations c2 CROSS JOIN messages m2 /);
  for (const statement of [feedStatement({ newOnly: 1 }, null), feedStatement({ starred: 1 }, null)]) assert.match(statement.sql, /\) n CROSS JOIN messages m ON m\.id = n\.id/, statement.sql);
  // With a page asked for after a cursor, the same statement with one condition more.
  const later = feedStatement({ newOnly: 1 }, { sentAt: 5, id: 9 });
  assert.deepEqual(later.params.slice(-2), [5, 9]);
  assert.ok(later.sql.endsWith('(m.sent_at, m.id) < (?, ?) ORDER BY m.sent_at DESC, m.id DESC LIMIT ?'), later.sql.slice(-80));
});

test('what is new in the feed is what is new in the count of the conversation: a notice of an application that mentions the owner is new in neither', (t) => {
  const db = migrated();
  t.after(() => db.close());
  const s = makeSeeder(db);
  const bob = s.person('Bob');
  const notices = s.conversation({ title: 'Notices', type: 'app', lastMsgAt: BASE + 5 * SECOND });
  const room = s.conversation({ title: 'Room', type: 'group', lastMsgAt: BASE + 6 * SECOND });
  const notice = s.message(notices, { text: 'Me 看一下', from: bob, at: BASE + 5 * SECOND, atMe: true });
  const said = s.message(room, { text: 'Me 看一下', from: bob, at: BASE + 6 * SECOND, atMe: true });
  s.state({ lastId: 2 });
  // The count of a conversation: only a single chat, or a group where the owner is mentioned.
  assert.deepEqual([newCount(db, { id: notices, type: 'app' }), newCount(db, { id: room, type: 'group' })], [0, 1]);
  // The feed of what is new says the same, and so does a search narrowed to what is new: one rule wherever it is asked.
  assert.deepEqual(feedPage(db, { newOnly: 1, hasFile }).items.map((item) => item.message.id), [said]);
  assert.deepEqual(searchMessages(db, { q: '看一下', newOnly: 1, hasFile }).items.map((item) => item.message.id), [said]);
  assert.deepEqual(searchMessages(db, { q: '看一下', hasFile }).items.map((item) => item.message.id).sort(), [notice, said].sort(), 'without the filter both are found');
  // Once the room was read to past it, the message is new in neither: the rule begins where the conversation was read to.
  db.prepare('UPDATE conversations SET read_seq = 2 WHERE id = ?').run(room);
  assert.deepEqual(searchMessages(db, { q: '看一下', newOnly: 1, hasFile }).items, []);
  assert.deepEqual(feedPage(db, { newOnly: 1, hasFile }).items, []);
});
test('a message sent before the floor of its conversation is not new in the feed either, however late it arrived: one rule wherever it is asked', (t) => {
  const { db, s, bob, chat, ids } = several();
  t.after(() => db.close());
  // The channel was installed after everything so far; its archive brings in history long after.
  const floor = BASE + 29 * SECOND;
  db.prepare('UPDATE conversations SET new_since = ? WHERE id = ?').run(floor, chat);
  const fresh = () => feedPage(db, { newOnly: 1, hasFile }).items.map((item) => item.message.id);
  assert.deepEqual(fresh(), [ids.roomAtMeNew, ids.chatNew]);
  // Sent ten days before the installation, arriving now, after the mark the chat was read to.
  const late = s.message(chat, { text: '十天前的话，现在才补进来', from: bob, at: floor - 10 * 86_400_000 });
  assert.equal(newCount(db, { id: chat, type: 'single' }), 1, 'the count does not take it');
  assert.deepEqual(fresh(), [ids.roomAtMeNew, ids.chatNew], 'and the feed of what is new does not');
  assert.deepEqual(searchMessages(db, { q: '补进来', newOnly: 1, hasFile }).items, [], 'nor does a search narrowed to what is new');
  // It is there all the same: a search of everything finds it.
  assert.deepEqual(searchMessages(db, { q: '补进来', hasFile }).items.map((item) => item.message.id), [late]);
  // Without the floor it would have been new.
  db.prepare('UPDATE conversations SET new_since = 0 WHERE id = ?').run(chat);
  assert.deepEqual(fresh(), [ids.roomAtMeNew, ids.chatNew, late]);
});
