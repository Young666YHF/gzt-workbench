import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, client, PASSPHRASE, setTestPassphrase } from '../helpers/app.js';
import { migrated } from '../helpers.js';
import { makeSeeder } from '../helpers/seed.js';
import { upsertMail } from '../../src/sync/mail/store.js';
import { listConversations, markRead, topSeq } from '../../src/server/read/conversations.js';
import { feedPage } from '../../src/server/read/messages.js';
import { newCount, newCounts, firstNew } from '../../src/server/read/counts.js';
import { overview } from '../../src/server/read/overview.js';
import { mailboxPage, mailboxPlan } from '../../src/server/read/mailbox.js';

// Every mail and address in this file is made up. No file is read for a mail: each is given to the store as the
// parser would give it.

const BASE = new Date(2026, 11, 10, 9).getTime();
const MINUTE = 60000;
const OWNER = 'owner@example.com';
const SENDER = [{ name: '张三', address: 'zhangsan@example.com' }];

/** A parsed mail as the parser gives it, made up. */
function mailOf({ subject = '安全生产报表', text = '请于明天17:00前提交安全报表。', html = '', sentAt = BASE, from = SENDER, to = [{ name: '', address: OWNER }], cc = [], attachments = [] } = {}) {
  return {
    text, textTruncated: false, html, externalImages: [], htmlTooLarge: false, subject, from, to, cc,
    messageId: `<made-up-${subject}-${sentAt}@example.com>`, inReplyTo: '', references: [], sentAt, attachments,
  };
}

/** Puts mails into the database one after another, each a new arrival; returns the id of the message. */
function boxOf(db, { owner = OWNER } = {}) {
  let uid = 42;
  let arrival = 0;
  const put = (parsed, extra = {}) => {
    arrival += 1;
    const messageId = upsertMail(db, parsed, { folder: 'INBOX', uidvalidity: '7', uid, seen: false, emlPath: '', fetchState: 'headers', size: 100, archiveId: arrival, ...extra }, { now: BASE + arrival, owner }).messageId;
    if (extra.uid === undefined) uid += 1;
    return messageId;
  };
  return { put, arrival: () => arrival };
}

const subjects = (page) => page.items.map((one) => one.subject);

test('the list of mail is one line per mail, newest first: subject, sender, recipients, time and a short beginning, and never the body', () => {
  const db = migrated();
  const { put } = boxOf(db);
  put(mailOf({ subject: '周三值班表', text: '本周三值班安排见附件。', sentAt: BASE + 2 * MINUTE }));
  put(mailOf({
    subject: '会议纪要',
    text: '',
    html: '<p>会议纪要正文</p>',
    sentAt: BASE + MINUTE,
    to: [{ name: '', address: OWNER }, { name: '', address: 'lisi@example.com' }],
    cc: [{ name: '', address: 'wangwu@example.com' }],
  }));
  put(mailOf({ subject: '无正文', text: '' }));
  const page = mailboxPage(db);
  assert.deepEqual(subjects(page), ['周三值班表', '会议纪要', '无正文']);
  const [first, second, third] = page.items;
  assert.equal(first.preview, '本周三值班安排见附件。');
  assert.equal(first.sender.name, '张三');
  assert.equal(first.sender.isSelf, 0);
  assert.ok(first.sender.id > 0, 'the sender is a person of the workbench');
  assert.deepEqual(first.to, [{ name: '', address: OWNER }]);
  assert.deepEqual(first.cc, []);
  assert.equal(first.sentAt, BASE + 2 * MINUTE);
  assert.equal(first.conversationTitle, '张三');
  assert.equal(first.conversationType, 'single');
  // A conversation is with a person, not with a subject: all three are 张三's, whatever each was sent to.
  assert.equal(second.conversationId, first.conversationId);
  assert.equal(third.conversationId, first.conversationId);
  assert.equal(first.starred, 0);
  assert.equal(first.attachments, 0);
  assert.equal(first.html, 0);
  assert.equal(first.unread, 1);
  assert.equal(first.isSelf, 0);
  assert.deepEqual(second.cc, [{ name: '', address: 'wangwu@example.com' }]);
  assert.equal(second.html, 1, 'it has a page of its own');
  assert.equal(third.preview, '', 'a mail without a body has its subject and no beginning');
  assert.equal(third.html, 0);
  // What a line holds, field by field: where it leads, who sent it, who it was sent to, when, and what it is — no word of it beyond the beginning.
  assert.deepEqual(Object.keys(first).sort(), ['attachments', 'cc', 'conversationId', 'conversationTitle', 'conversationType', 'html', 'id', 'isSelf', 'preview', 'sender', 'sentAt', 'starred', 'subject', 'to', 'unread'].sort());
  assert.equal(page.next, null);
  assert.equal(page.unread, 3);
  assert.equal('text' in first || 'html_sanitized' in first, false);
});

test('the beginning of what a mail says is cut short, and a long one does not reach the page whole', () => {
  const db = migrated();
  const { put } = boxOf(db);
  const long = '报'.repeat(50_000);
  put(mailOf({ subject: '很长', text: long }));
  const [line] = mailboxPage(db).items;
  assert.equal(line.preview.length, 120);
  assert.equal(line.preview, long.slice(0, 120));
});

test('a mail is one line however many folders hold a copy, and however often the server gives it again under one Message-ID', () => {
  const db = migrated();
  const { put, arrival } = boxOf(db);
  const once = mailOf({ subject: '同一封' });
  put(once);
  put(once, { folder: 'Favorites', uid: 900, uidvalidity: '9', seen: true });
  put(once, { folder: '存档', uid: 901, uidvalidity: '9', seen: true });
  put(mailOf({ subject: '另一封' }), { folder: 'INBOX', uid: 43 });
  assert.equal(arrival(), 4, 'four arrivals were written');
  // Sent at the same moment: the one that arrived later stands first.
  assert.deepEqual(subjects(mailboxPage(db)), ['另一封', '同一封']);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE channel = 'mail'").get().n, 2);
  // Read in one folder is read.
  assert.equal(mailboxPage(db).items.find((one) => one.subject === '同一封').unread, 0);
});

test("unread is decided by the server and by the workbench together: unread on the server, not the owner's own, and come after the owner last read it here", () => {
  const db = migrated();
  const { put } = boxOf(db);
  const fresh = mailOf({ subject: '新邮件' });
  put(fresh);
  put(mailOf({ subject: '手机上已读' }), { seen: true });
  put(mailOf({ subject: '我发给李四的', from: [{ name: '', address: OWNER }], to: [{ name: '李四', address: 'lisi@example.com' }] }));
  put(mailOf({ subject: '转发给自己' }), { folder: 'Saved', uid: 500, seen: false });
  const page = mailboxPage(db);
  // What the server has not marked as seen; the owner's own is not unread whoever it was sent to.
  assert.deepEqual(page.items.filter((one) => one.unread === 1).map((one) => one.subject).sort(), ['新邮件', '转发给自己']);
  assert.equal(page.unread, 2);
  // The list keeps its order under the filter: of one moment, the later arrival first.
  assert.deepEqual(subjects(mailboxPage(db, { unread: 1 })), ['转发给自己', '新邮件']);
  // The owner reads 张三's conversation here: everything of it that came before is read, whatever the server says of it.
  const zhang = page.items.find((one) => one.subject === '新邮件').conversationId;
  markRead(db, zhang, { seq: topSeq(db, 'mail'), at: BASE + MINUTE });
  const after = mailboxPage(db);
  assert.equal(after.unread, 0);
  assert.equal(after.items.filter((one) => one.unread === 1).length, 0);
  assert.equal(after.items.find((one) => one.id === page.items.find((one) => one.subject === '新邮件').id).unread, 0);
  // A mail that comes after that is unread again, until it is read on the server too.
  const late = put(mailOf({ subject: '后来的一封', sentAt: BASE + 5 * MINUTE }));
  assert.equal(mailboxPage(db).unread, 1);
  assert.equal(mailboxPage(db).items.find((one) => one.id === late).unread, 1);
  db.prepare("UPDATE mail_meta SET seen = 1 WHERE message_id = ?").run(late);
  assert.equal(mailboxPage(db).unread, 0);
  assert.equal(mailboxPage(db).items.find((one) => one.id === late).unread, 0);
});

test('the list is cut by pages that neither skip a mail nor bring one twice, whatever comes meanwhile', () => {
  const db = migrated();
  const { put } = boxOf(db);
  for (let index = 0; index < 60; index += 1) put(mailOf({ subject: `第 ${index} 封`, sentAt: BASE + index * 1000 }));
  const first = mailboxPage(db, { limit: 50 });
  assert.equal(first.items.length, 50);
  assert.match(first.next, /^\d+\.\d+$/);
  assert.equal(first.items[0].subject, '第 59 封');
  assert.equal(first.items[49].subject, '第 10 封');
  // A mail comes while the first page is read: the next page begins where the first ended, and the new one belongs to neither.
  put(mailOf({ subject: '刚到的', sentAt: BASE + 120_000 }));
  const second = mailboxPage(db, { limit: 50, cursor: first.next });
  assert.deepEqual(subjects(second), Array.from({ length: 10 }, (_, index) => `第 ${9 - index} 封`));
  assert.equal(second.next, null);
  const again = mailboxPage(db, { limit: 50, cursor: first.next });
  assert.equal(again.items.length, 10, 'a cursor asked for twice brings the same page');
  // A cursor that is not one is refused, not read as the beginning.
  assert.throws(() => mailboxPage(db, { cursor: 'not-a-cursor' }), /cursor/);
  assert.equal(mailboxPage(db, { cursor: null }).items.length, 50);
});

test('the list is narrowed by what is asked: only the unread, the starred, those with an attachment, and a time', () => {
  const db = migrated();
  const { put } = boxOf(db);
  const starred = put(mailOf({ subject: '标星的', sentAt: BASE + 3 * MINUTE }));
  put(mailOf({ subject: '带附件', sentAt: BASE + 2 * MINUTE, attachments: [{ part: '2', filename: '报表.xlsx', mime: 'application/octet-stream', size: 10, md5: '', cid: '', related: false }] }));
  put(mailOf({ subject: '更早的', sentAt: BASE - 10 * MINUTE }), { seen: true });
  db.prepare('INSERT INTO stars (message_id, at) VALUES (?, ?)').run(starred, BASE);
  assert.deepEqual(subjects(mailboxPage(db, { starred: 1 })), ['标星的']);
  assert.deepEqual(subjects(mailboxPage(db, { with: 'attach' })), ['带附件']);
  assert.equal(mailboxPage(db, { with: 'image' }).items.length, 3, 'a word that is not one of the list narrows nothing, as elsewhere');
  assert.deepEqual(subjects(mailboxPage(db, { since: BASE + MINUTE })), ['标星的', '带附件']);
  assert.deepEqual(subjects(mailboxPage(db, { until: BASE - MINUTE })), ['更早的']);
  assert.deepEqual(subjects(mailboxPage(db, { unread: 1, starred: 1 })), ['标星的']);
  assert.equal(mailboxPage(db, { starred: 1 }).unread, 2, 'the count of the unread is of the whole mailbox, whatever narrows the list');
  // Values that are not what the address takes narrow nothing.
  assert.equal(mailboxPage(db, { unread: 'yes', with: 'attach' }).items.length, 1, 'a flag that is not 0 or 1 is no flag, as elsewhere');
});

test('the list is read through the index of channel and time, and nothing is sorted as a whole', () => {
  const db = migrated();
  boxOf(db).put(mailOf());
  for (const asked of [{}, { cursor: `${BASE}.1` }, { unread: 1 }, { starred: 1, with: 'attach', since: BASE, until: BASE + MINUTE }]) {
    const plan = mailboxPlan(db, asked).map((one) => one.detail).join('\n');
    assert.equal(/USE TEMP B-TREE FOR ORDER BY/.test(plan), false, plan);
    assert.match(plan, /SEARCH m USING INDEX messages_by_time/);
    assert.equal(/SCAN m\b/.test(plan), false, plan);
  }
});

test('the list is read at its address with the session, and only what the address takes is taken', async (t) => {
  const db = migrated();
  const { put } = boxOf(db);
  put(mailOf({ subject: '周三值班表' }));
  put(mailOf({ subject: '会议纪要', sentAt: BASE + MINUTE }));
  const { app } = await boot(t, { db });
  setTestPassphrase(db);
  const c = client(app);
  assert.equal((await c.get('/api/mail')).statusCode, 401, 'a request without a session is refused');
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  const answer = await c.get('/api/mail');
  assert.equal(answer.statusCode, 200);
  const page = answer.json();
  assert.deepEqual(subjects(page), ['会议纪要', '周三值班表']);
  assert.equal(page.unread, 2);
  assert.equal(page.next, null);
  assert.deepEqual(subjects((await c.get('/api/mail?unread=1&limit=1')).json()), ['会议纪要']);
  assert.equal((await c.get('/api/mail?channel=qmx')).statusCode, 400, 'the list is of mail alone');
  assert.equal((await c.get('/api/mail?with=image')).statusCode, 400);
  assert.equal((await c.get('/api/mail?cursor=not-a-cursor')).statusCode, 400);
  assert.equal((await c.get('/api/mail?unread=yes')).statusCode, 400);
  assert.equal(answer.headers['cache-control'], 'no-store');
});

test('of a mail the page is told which of its pictures stand in its page, so that they are not shown twice', async (t) => {
  const db = migrated();
  const { put } = boxOf(db);
  const picture = { part: '2', filename: 'pixel.png', mime: 'image/png', size: 68, md5: '', cid: 'made-up-pixel', related: true };
  const sheet = { part: '3', filename: '报表.xlsx', mime: 'application/octet-stream', size: 24, md5: '', cid: '', related: false };
  const id = put(mailOf({ html: '<p>请查收</p><img src="cid:made-up-pixel">', attachments: [picture, sheet] }));
  const { app } = await boot(t, { db });
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  const { message } = (await c.get(`/api/messages/${id}`)).json();
  assert.deepEqual(message.attachments.map((one) => [one.filename, one.inline]), [['pixel.png', 1], ['报表.xlsx', 0]]);
  assert.equal((await c.get(`/api/mail/${id}/html`)).statusCode, 200, 'the mail has a page to show them in');
});

test('the list is of mail alone: a message of another channel is not in it', () => {
  const db = migrated();
  const { put } = boxOf(db);
  put(mailOf({ subject: '周三值班表' }));
  const s = makeSeeder(db);
  const chat = s.conversation({ title: '企微群', type: 'group' });
  s.message(chat, { text: '安全生产通知', from: s.person('Bob'), at: BASE + MINUTE });
  assert.deepEqual(subjects(mailboxPage(db)), ['周三值班表']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 2, 'both are in the workbench');
});


test('the home page and the new-only views count mail unread by the same rule as the list: unseen on the server, not the owner\'s own, not Seen anywhere', () => {
  const db = migrated();
  const { put } = boxOf(db);
  // A conversation is with a person: each of these three comes from someone else, so that each is counted on its own.
  const groupMail = mailOf({ subject: '群发的未读', from: [{ name: '王五', address: 'wangwu@example.com' }], to: [{ name: '', address: OWNER }, { name: '', address: 'lisi@example.com' }] });
  const group = put(groupMail);
  const seen = put(mailOf({ subject: '手机上已读' }), { seen: true });
  put(mailOf({ subject: '我发的', from: [{ name: '', address: OWNER }], to: [{ name: '李四', address: 'lisi@example.com' }] }));
  const conversationOf = (messageId) => db.prepare('SELECT c.id, c.type FROM conversations c JOIN messages m ON m.conv_id = c.id WHERE m.id = ?').get(messageId);
  const conversation = conversationOf(group);
  const counts = newCounts(db, 'mail');
  assert.deepEqual([...counts.keys()], [conversation.id], "the owner's own mail and a mail read on the server are not new; a mail with several recipients is");
  assert.equal(newCount(db, conversation), 1, 'an unseen mail with several recipients is new, although at_me is nothing for mail');
  assert.equal(newCount(db, conversationOf(seen)), 0, 'a mail read on the server is not new');
  const unread = listConversations(db, { channel: 'mail', state: 'unread' });
  assert.deepEqual(unread.items.map((one) => one.id), [conversation.id]);
  const only = feedPage(db, { channel: 'mail', newOnly: 1, limit: 50 });
  assert.deepEqual(only.items.map((one) => one.message.id), [group]);
  // The same mail again in another folder: still one logical mail, counted once.
  put(groupMail, { folder: 'Favorites', uid: 900 });
  assert.equal(newCount(db, conversation), 1);
  assert.equal(feedPage(db, { channel: 'mail', newOnly: 1, limit: 50 }).items.length, 1);
  // Read in one folder is read.
  db.prepare("UPDATE mail_meta SET seen = 1 WHERE folder = 'Favorites'").run();
  assert.equal(newCount(db, conversation), 0, 'a mail read in one folder is read');
  assert.equal(listConversations(db, { channel: 'mail', state: 'unread' }).items.length, 0);
  // And one the server has not marked as seen is new again, until the owner reads the conversation here.
  db.prepare('UPDATE mail_meta SET seen = 0').run();
  assert.equal(newCount(db, conversation), 1);
  markRead(db, conversation.id, { seq: topSeq(db, 'mail'), at: BASE });
  assert.equal(newCount(db, conversation), 0);
});

test('a mail to a list alias, or one with the owner only in copy, makes a conversation typed other: for the mail that is a person’s mail like any other, and it is new wherever the others are', () => {
  const db = migrated();
  const { put } = boxOf(db);
  const alias = put(mailOf({ subject: '发给组别名', to: [{ name: '', address: 'dept-all@example.com' }] }));
  const talk = db.prepare('SELECT c.id, c.type, c.channel FROM conversations c JOIN messages m ON m.conv_id = c.id WHERE m.id = ?').get(alias);
  assert.equal(talk.type, 'other', 'one recipient that is not the owner');
  // The list of the conversations, the figure of the home page, the mark of "last read here", and the new-only feed: one answer.
  assert.equal(newCounts(db, 'mail').get(talk.id), 1, 'the home page counts it');
  assert.equal(newCount(db, talk), 1, 'and the number beside the conversation');
  assert.equal(firstNew(db, talk)?.id, alias, 'and "last read here" stands at the mail');
  assert.deepEqual(listConversations(db, { channel: 'mail', state: 'unread' }).items.map((one) => one.id), [talk.id]);
  assert.deepEqual(feedPage(db, { channel: 'mail', newOnly: 1, limit: 50 }).items.map((one) => one.message.id), [alias]);
  assert.deepEqual(overview(db).newCounts, [{ channel: 'mail', conversations: 1, count: 1, mutedCount: 0 }]);
  // Of the other channels a conversation typed other is a notice or the like, and counts for nothing, as before.
  const s = makeSeeder(db);
  const notice = s.conversation({ title: '应用通知', type: 'other' });
  s.message(notice, { text: '安全提醒', from: s.person('Bob'), at: BASE });
  assert.equal(newCount(db, db.prepare('SELECT id, type, channel FROM conversations WHERE id = ?').get(notice)), 0);
  assert.deepEqual(overview(db).newCounts.find((one) => one.channel === 'wecom'), undefined, 'and is not in the answer of the home page');
});


test('the page is told whether the original of a mail is on this computer, so that a mail it cannot show can still be downloaded', async (t) => {
  const db = migrated();
  const { put } = boxOf(db);
  const whole = put(mailOf({ subject: '有原件' }), { emlPath: 'D:/made-up/mail/7-42.eml' });
  const headerOnly = put(mailOf({ subject: '只有头', sentAt: BASE + MINUTE }));
  const { app } = await boot(t, { db });
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  assert.equal((await c.get(`/api/messages/${whole}`)).json().message.original, 1);
  assert.equal((await c.get(`/api/messages/${headerOnly}`)).json().message.original, 0);
  // Of the other channels nothing is said of an original: they have none.
  const s = makeSeeder(db);
  const chat = s.conversation({ title: '企微群', type: 'group' });
  const said = s.message(chat, { text: '安全生产通知', from: s.person('Bob'), at: BASE });
  assert.equal((await c.get(`/api/messages/${said}`)).json().message.original, 0);
});
