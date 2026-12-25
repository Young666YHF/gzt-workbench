import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createFileCheck } from '../../src/server/read/files.js';
import { keywordsOf, searchMessages } from '../../src/server/read/search.js';
import { makeSeeder } from '../helpers/seed.js';
import { fixture, migrated } from '../helpers.js';

const BASE = 1796300000000;
const SECOND = 1000;
const FILES = fixture('attach/search');
mkdirSync(FILES, { recursive: true });
const THERE = path.join(FILES, '安全台账.xlsx');
writeFileSync(THERE, 'a spreadsheet');
const hasFile = createFileCheck({ roots: [FILES] });
const plain = (value) => JSON.parse(JSON.stringify(value));

/**
 * Messages to find a word in, each by one thing only: its text, a transcript,
 * a quote, the sender's name, the conversation's title, the name of a file.
 * The word is 安全; nothing else in the world has it, so that a hit can be
 * told by where it is.
 */
function world() {
  const db = migrated();
  const s = makeSeeder(db);
  const lao = s.person('老王');
  const anquan = s.person('王安全');
  const me = s.person('Me', { self: true });
  const room = s.conversation({ title: 'Room', type: 'group', categoryId: 2 });
  const safe = s.conversation({ title: '安全群', type: 'group' });
  const chat = s.conversation({ title: '王安全', type: 'single', peer: anquan });
  const ids = {
    notice: s.message(room, { text: '安全生产通知：明天检查', from: lao, at: BASE + 1 * SECOND }),
    done: s.message(room, { text: '安排完成', from: lao, at: BASE + 2 * SECOND }),
    report: s.message(room, { text: '请交 report2026', from: lao, at: BASE + 3 * SECOND, attachments: [{ kind: 'file', name: '安全台账.xlsx', size: 5, local_path: THERE }] }),
    byName: s.message(room, { text: '收到', from: anquan, at: BASE + 4 * SECOND }),
    inSafe: s.message(safe, { text: '收到', from: me, at: BASE + 5 * SECOND }),
    transcript: s.message(room, { text: '安全第一', from: lao, at: BASE + 6 * SECOND, type: 'voice', voice: '安全第一' }),
    quote: s.message(room, { text: '同意', from: me, at: BASE + 7 * SECOND, quote: { text: '安全培训在周五', sender_name: '老王', send_time: Math.floor(BASE / 1000) } }),
    twice: s.message(room, { text: '安全 安全 安全', from: lao, at: BASE + 8 * SECOND }),
    mine: s.message(room, { text: '安全 我发的', from: me, at: BASE + 9 * SECOND }),
  };
  // The workbench was installed after nine arrivals.
  db.prepare('UPDATE conversations SET read_seq = 9').run();
  Object.assign(ids, {
    atMe: s.message(room, { text: '安全 Me 看一下', from: lao, at: BASE + 10 * SECOND, atMe: true }),
    inChat: s.message(chat, { text: '收到', from: me, at: BASE + 15 * SECOND }),
    later: s.message(room, { text: '安全的 新消息', from: lao, at: BASE + 20 * SECOND }),
  });
  db.prepare('INSERT INTO stars (message_id, at) VALUES (?, ?)').run(ids.done, BASE);
  return { db, s, lao, anquan, me, room, safe, chat, ids };
}

/** The messages with the word in them, newest first. */
const WITH_THE_WORD = ['later', 'inChat', 'atMe', 'mine', 'twice', 'quote', 'transcript', 'inSafe', 'byName', 'report', 'notice'];
const names = (result) => result.items.map((item) => item.message.text);
const of = (db, filters) => searchMessages(db, { hasFile, q: '安全', ...filters }).items.map((item) => item.message.id);

test('a word is found by its own characters, whole; two words are both wanted; one character is enough', (t) => {
  const { db, ids } = world();
  t.after(() => db.close());
  const result = searchMessages(db, { hasFile, q: '安全' });
  assert.deepEqual(
    result.items.map((item) => item.message.id),
    WITH_THE_WORD.map((name) => ids[name]),
  );
  // "安排完成" is not "安全": the characters have to be next to each other.
  assert.equal(result.items.some((item) => item.message.id === ids.done), false);
  assert.deepEqual([result.total, result.truncated], [11, false]);
  assert.deepEqual(Object.keys(result).sort(), ['items', 'total', 'truncated']);
  // Both words, wherever each is written.
  assert.deepEqual(names(searchMessages(db, { hasFile, q: '安全 通知' })), ['安全生产通知：明天检查']);
  assert.deepEqual(names(searchMessages(db, { hasFile, q: '检查 安全' })), ['安全生产通知：明天检查']);
  assert.deepEqual(names(searchMessages(db, { hasFile, q: '安全 收到' })), ['收到', '收到', '收到']);
  assert.deepEqual(searchMessages(db, { hasFile, q: '安全 冰箱' }).items, []);
  // One character: everywhere it is, "安排" too.
  assert.deepEqual(names(searchMessages(db, { hasFile, q: '安' })), ['安全的 新消息', '收到', '安全 Me 看一下', '安全 我发的', '安全 安全 安全', '同意', '安全第一', '收到', '收到', '请交 report2026', '安排完成', '安全生产通知：明天检查']);
  // A word that is not there, a word made of punctuation only, nothing at all: nothing.
  assert.deepEqual(searchMessages(db, { hasFile, q: '冰箱' }), { items: [], total: 0, truncated: false });
  assert.deepEqual(searchMessages(db, { hasFile, q: '！！！' }), { items: [], total: 0, truncated: false });
  assert.deepEqual(searchMessages(db, { hasFile, q: '' }), { items: [], total: 0, truncated: false });
  assert.deepEqual(searchMessages(db, { hasFile }), { items: [], total: 0, truncated: false });
});

test("what is found says where the word is: in the text, the transcript, the quote, the sender's name, the conversation's title or a file's name", (t) => {
  const { db, room, safe, chat, ids } = world();
  t.after(() => db.close());
  const found = new Map(searchMessages(db, { hasFile, q: '安全' }).items.map((item) => [item.message.id, item]));
  assert.deepEqual(Object.keys(found.get(ids.notice)).sort(), ['conversation', 'hits', 'message']);
  const where = Object.fromEntries([...found].map(([id, item]) => [Object.keys(ids).find((name) => ids[name] === id), item.hits]));
  assert.deepEqual(where, {
    later: ['text'],
    inChat: ['conversation'],
    atMe: ['text'],
    mine: ['text'],
    twice: ['text'],
    quote: ['quote'],
    transcript: ['text', 'transcript'],
    inSafe: ['conversation'],
    byName: ['sender'],
    report: ['attachment'],
    notice: ['text'],
  });
  // Each with its conversation.
  assert.deepEqual(plain(found.get(ids.byName).conversation), { id: room, channel: 'wecom', type: 'group', title: 'Room' });
  assert.deepEqual(plain(found.get(ids.inSafe).conversation), { id: safe, channel: 'wecom', type: 'group', title: '安全群' });
  assert.deepEqual(plain(found.get(ids.inChat).conversation), { id: chat, channel: 'wecom', type: 'single', title: '王安全' });
  // The message itself is as the pages read it.
  assert.deepEqual(found.get(ids.report).message.attachments.map((a) => [a.filename, a.hasFile]), [['安全台账.xlsx', true]]);
  assert.equal(found.get(ids.transcript).message.type, 'voice');
  assert.deepEqual(plain(found.get(ids.quote).message.quote), { senderName: '老王', sentAt: BASE, text: '安全培训在周五' });
  // Both words, each where it is.
  assert.deepEqual(
    searchMessages(db, { hasFile, q: '安全 收到' }).items.map((item) => [item.message.id, item.hits]),
    [
      [ids.inChat, ['text', 'conversation']],
      [ids.inSafe, ['text', 'conversation']],
      [ids.byName, ['text', 'sender']],
    ],
  );
  // The Latin letters in any case.
  const report = searchMessages(db, { hasFile, q: 'REPORT2026' }).items[0];
  assert.deepEqual([report.message.text, report.hits], ['请交 report2026', ['text']]);
});

test('the newest first, page by page; or by how well it matches', (t) => {
  const { db, ids } = world();
  t.after(() => db.close());
  const first = searchMessages(db, { hasFile, q: '安全', limit: 3 });
  assert.deepEqual(
    first.items.map((item) => item.message.id),
    ['later', 'inChat', 'atMe'].map((name) => ids[name]),
  );
  const second = searchMessages(db, { hasFile, q: '安全', limit: 3, offset: 3 });
  assert.deepEqual(
    second.items.map((item) => item.message.id),
    ['mine', 'twice', 'quote'].map((name) => ids[name]),
  );
  assert.equal(second.total, 11);
  assert.equal(searchMessages(db, { hasFile, q: '安全', limit: 500 }).items.length, 11);
  // By how well it matches: the message that is almost nothing but the word comes first.
  const ranked = searchMessages(db, { hasFile, q: '安全', sort: 'rank' });
  assert.equal(ranked.items[0].message.id, ids.twice);
  assert.equal(ranked.items.length, 11);
  // Past the end: nothing, and no error.
  assert.deepEqual(searchMessages(db, { hasFile, q: '安全', offset: 100 }).items, []);
});

test('the search is narrowed by the filters of the feed', (t) => {
  const { db, lao, anquan, me, room, safe, chat, ids } = world();
  t.after(() => db.close());
  // The names of what is found, newest first whatever order they were made in.
  const listed = (filters) => {
    const found = new Set(of(db, filters));
    return WITH_THE_WORD.filter((name) => found.has(ids[name]));
  };
  assert.deepEqual(listed({ convType: 'single' }), ['inChat']);
  assert.deepEqual(listed({ categoryId: 2 }), ['later', 'atMe', 'mine', 'twice', 'quote', 'transcript', 'byName', 'report', 'notice']);
  assert.deepEqual(listed({ conversationId: chat }), ['inChat']);
  assert.deepEqual(listed({ conversationId: safe }), ['inSafe']);
  assert.deepEqual(listed({ senderId: lao }), ['later', 'atMe', 'twice', 'transcript', 'report', 'notice']);
  assert.deepEqual(listed({ senderId: me }), ['inChat', 'mine', 'quote', 'inSafe']);
  assert.deepEqual(listed({ senderId: anquan }), ['byName']);
  assert.deepEqual(listed({ type: 'voice' }), ['transcript']);
  assert.deepEqual(listed({ with: 'attach' }), ['report']);
  assert.deepEqual(listed({ with: 'transcript' }), ['transcript']);
  assert.deepEqual(listed({ atMe: 1 }), ['atMe']);
  // What is starred does not have the word.
  assert.deepEqual(listed({ starred: 1 }), []);
  // Straight to the owner: the single chat, and the mention.
  assert.deepEqual(listed({ toMe: 1 }), ['inChat', 'atMe']);
  // Only what is new in its conversation since it was read.
  assert.deepEqual(listed({ newOnly: 1 }), ['atMe']);
  assert.deepEqual(listed({ since: BASE + 7 * SECOND, until: BASE + 10 * SECOND }), ['atMe', 'mine', 'twice', 'quote']);
  assert.deepEqual(of(db, { channel: 'mail' }), []);
  assert.equal(of(db, { channel: 'wecom' }).length, 11);
  // Together, and in the order of time.
  assert.deepEqual(of(db, { conversationId: room, senderId: lao, atMe: 1 }), [ids.atMe]);
  assert.deepEqual(of(db, { conversationId: room, senderId: me }), [ids.mine, ids.quote]);
  // A channel and a time together: what is in both.
  assert.deepEqual(of(db, { channel: 'wecom', since: BASE + 7 * SECOND }), [ids.later, ids.inChat, ids.atMe, ids.mine, ids.twice, ids.quote]);
});

test('the index leads the search, however it is narrowed: a channel and a time together do not have it look through every message of a channel', (t) => {
  const { db } = world();
  t.after(() => db.close());
  // The statement the search asks, kept as it was given, and then asked of the database for its plan.
  const prepare = db.prepare.bind(db);
  const asked = [];
  db.prepare = (sql) => {
    asked.push(sql);
    return prepare(sql);
  };
  // Found on the workbench of the owner (2026-12-09): narrowed by a channel and by the last year, the planner went at the messages of that channel by the index of channel and time,
  // and asked the index about each of them: a word that is in few of them took from twelve to twenty-six seconds; led by the index, one millisecond.
  for (const filters of [{}, { channel: 'wecom' }, { since: BASE }, { channel: 'wecom', since: BASE }, { conversationId: 1, since: BASE }, { senderId: 1, channel: 'wecom', since: BASE }]) {
    asked.length = 0;
    searchMessages(db, { hasFile, q: '安全', ...filters });
    const look = asked.find((sql) => sql.includes('messages_fts MATCH'));
    const plan = prepare(`EXPLAIN QUERY PLAN ${look}`).all().map((row) => row.detail);
    assert.match(plan[0], /^SCAN messages_fts /, `${JSON.stringify(filters)}: ${plan.join(' | ')}`);
  }
});

test('no more than two hundred are looked through, and it says so', (t) => {
  const { db, s, room } = world();
  t.after(() => db.close());
  // The word in two hundred and five messages more, none of them with the other word in anyone's name.
  const colleagues = Array.from({ length: 205 }, (_, i) => s.person(`同事${i}`));
  for (let i = 0; i < 205; i += 1) s.message(room, { text: `报表第${i}份`, from: colleagues[i], at: BASE + (100 + i) * SECOND });
  const result = searchMessages(db, { hasFile, q: '报表' });
  assert.deepEqual([result.total, result.truncated], [200, true]);
  assert.equal(result.items.length, 50, 'a page of fifty');
  // Within what was looked through, the newest come first.
  const times = result.items.map((item) => item.message.sentAt);
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
  assert.deepEqual([...new Set(result.items.map((item) => item.message.text))].length, 50, 'fifty different messages');
  assert.equal(searchMessages(db, { hasFile, q: '报表', limit: 100, offset: 100 }).items.length, 100);
  assert.deepEqual(searchMessages(db, { hasFile, q: '报表', offset: 200 }).items, []);
  // Never more than a hundred on a page.
  assert.equal(searchMessages(db, { hasFile, q: '报表', limit: 500 }).items.length, 100);
  // Exactly two hundred is all of them, and not one more: nothing was cut off.
  for (let i = 0; i < 200; i += 1) s.message(room, { text: `值班纪要第${i}期`, from: colleagues[i], at: BASE + (400 + i) * SECOND });
  assert.deepEqual([searchMessages(db, { hasFile, q: '纪要' }).total, searchMessages(db, { hasFile, q: '纪要' }).truncated], [200, false]);
});

test('the words of a search are those the owner typed, in small letters, without the spaces between them', () => {
  assert.deepEqual(keywordsOf('安全 通知'), ['安全', '通知']);
  assert.deepEqual(keywordsOf('   Report2026   检查  '), ['report2026', '检查']);
  assert.deepEqual(keywordsOf(''), []);
  assert.deepEqual(keywordsOf('！！！'), []);
  // Punctuation is no part of a word, as it is none to the index: a word is found with it and without it, and told where it is.
  assert.deepEqual(keywordsOf('安全!'), ['安全']);
  assert.deepEqual(keywordsOf('安全，生产'), ['安全', '生产']);
  assert.deepEqual(keywordsOf('安全 / 生产'), ['安全', '生产']);
  assert.deepEqual(keywordsOf('report: (final)'), ['report', 'final']);
});

test('where a word is said to be is told without the punctuation of the search: nothing is found by it, and nothing is missed', (t) => {
  const { db, s, lao, ids } = world();
  t.after(() => db.close());
  const slash = s.conversation({ title: 'A/B群', type: 'group' });
  const slashFile = s.message(slash, { text: '收到', from: lao, at: BASE + 40 * SECOND, attachments: [{ kind: 'file', name: '2026/report.pdf', size: 5 }] });
  const hitsOf = (q, id) => searchMessages(db, { hasFile, q }).items.find((item) => item.message.id === id)?.hits;
  // The index finds the notice for either way of writing the words; the page is told that they are in its text, in both.
  assert.deepEqual(hitsOf('安全!', ids.notice), ['text']);
  assert.deepEqual(hitsOf('安全，生产', ids.notice), ['text']);
  assert.deepEqual(hitsOf('安全 / 生产', ids.notice), ['text']);
  // The slash is looked for nowhere: not in the title of a conversation, not in the name of a file.
  assert.equal(hitsOf('安全 / 生产', slashFile), undefined);
  // And a word is found as often with the punctuation as without it.
  assert.equal(searchMessages(db, { hasFile, q: '安全!' }).total, searchMessages(db, { hasFile, q: '安全' }).total);
});

test('by time, what is looked through is the newest two hundred matches, not the two hundred that match best', (t) => {
  const { db, s, room } = world();
  t.after(() => db.close());
  // Two hundred short messages, and after them five longer ones: the short ones match best, the long ones are the latest.
  const colleagues = Array.from({ length: 200 }, (_, i) => s.person(`同事${i}`));
  for (let i = 0; i < 200; i += 1) s.message(room, { text: `报表第${i}份`, from: colleagues[i], at: BASE + (100 + i) * SECOND });
  for (let i = 200; i < 205; i += 1) s.message(room, { text: `报表第${i}份，另有附表和说明各一份请查收`, from: colleagues[i % 200], at: BASE + (100 + i) * SECOND });
  const newest = searchMessages(db, { hasFile, q: '报表' });
  assert.deepEqual([newest.total, newest.truncated, newest.items.length], [200, true, 50]);
  assert.equal(newest.items[0].message.text, '报表第204份，另有附表和说明各一份请查收', 'the latest message of all is the first found');
  assert.equal(searchMessages(db, { hasFile, q: '报表', limit: 100, offset: 100 }).items.at(-1).message.text, '报表第5份', 'and the two hundredth is the sixth oldest');
  // By how well it matches: the best two hundred, the newest of those first; the latest are left out when they are not among them.
  const ranked = searchMessages(db, { hasFile, q: '报表', sort: 'rank' });
  assert.equal(ranked.items[0].message.text, '报表第199份', 'a short one: all of them match as well, and the newest comes first');
  assert.equal(ranked.items.some((item) => item.message.text.startsWith('报表第204份')), false);
});

test('the text read off a picture is found and told as text, as the page shows it under the picture', (t) => {
  const { db, s, lao, room } = world();
  t.after(() => db.close());
  const picture = s.message(room, { text: '[图片]', from: lao, at: BASE + 31 * SECOND, type: 'image', ocr: '图上写着安全', attachments: [{ kind: 'image', name: 'a.png', size: 5 }] });
  // A picture with the word on it, and one with nothing of the kind.
  const blank = s.message(room, { text: '[图片]', from: lao, at: BASE + 32 * SECOND, type: 'image', attachments: [{ kind: 'image', name: 'b.png', size: 5 }] });
  const found = new Map(searchMessages(db, { hasFile, q: '安全' }).items.map((item) => [item.message.id, item]));
  assert.deepEqual(found.get(picture).hits, ['text']);
  assert.equal(found.get(picture).message.meta.ocr, '图上写着安全', 'the page shows the words under the picture');
  assert.equal(found.has(blank), false);
});
test('a file of Quantum Secret Message is found by its name, and is said to be found in the name of the file', (t) => {
  const { db, s, lao } = world();
  t.after(() => db.close());
  // As the sync of that channel writes a file: nothing of it is on this computer, and its name is all the row keeps of it.
  const group = s.conversation({ title: '密信群', type: 'group' });
  const id = Number(
    db
      .prepare("INSERT INTO messages (channel, conv_id, ext_uid, sender_id, sender_name, sent_at, type, text, meta_json, archive_id, synced_at) VALUES ('qmx', ?, 'uid-1', ?, ?, ?, 'file', '', ?, 30, 1)")
      .run(group, lao, '老王', BASE + 30 * SECOND, JSON.stringify({ filename: '安全月报.pdf' })).lastInsertRowid,
  );
  db.prepare("INSERT INTO messages_fts (rowid, body, voice, ocr, quote_text, attach, person, conv) VALUES (?, '', '', '', '', '安 全 月 报 .pdf', '老 王', '密 信 群')").run(id);
  const found = searchMessages(db, { hasFile, q: '安全' }).items.find((item) => item.message.id === id);
  assert.deepEqual([found.message.type, found.message.meta.filename, found.hits], ['file', '安全月报.pdf', ['attachment']], 'the name of the file is a place the word is written in');
});
