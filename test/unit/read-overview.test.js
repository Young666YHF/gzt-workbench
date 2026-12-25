import test from 'node:test';
import assert from 'node:assert/strict';
import { overview } from '../../src/server/read/overview.js';
import { makeSeeder } from '../helpers/seed.js';
import { migrated } from '../helpers.js';

const BASE = 1796300000000;
const SECOND = 1000;
/** The clock of the workbench in these tests. */
const NOW = BASE + 1000 * SECOND;
const plain = (value) => JSON.parse(JSON.stringify(value));

/** Two channels: WeCom as the sync writes it, and mail written straight into the tables. */
function world() {
  const db = migrated();
  const s = makeSeeder(db);
  const bob = s.person('Bob');
  const me = s.person('Me', { self: true });
  const ann = s.person('Ann');
  const bobChat = s.conversation({ title: 'Bob', type: 'single', peer: bob, lastMsgAt: BASE + 5 * SECOND });
  const annChat = s.conversation({ title: 'Ann', type: 'single', peer: ann, lastMsgAt: BASE + 9 * SECOND, muted: 1 });
  const room = s.conversation({ title: 'Room', type: 'group', lastMsgAt: BASE + 8 * SECOND });
  const site = s.conversation({ title: 'Site', type: 'group', lastMsgAt: BASE + 12 * SECOND });
  const pinned = s.conversation({ title: 'Pat', type: 'single', peer: s.person('Pat'), pinned: 1, lastMsgAt: BASE + 1 * SECOND });
  const notices = s.conversation({ title: 'Notices', type: 'app', lastMsgAt: BASE + 13 * SECOND });
  const pat = s.person('Pat');
  s.message(pinned, { text: 'still there', from: pat, at: BASE + 1 * SECOND });
  s.message(bobChat, { text: 'hi', from: bob, at: BASE + 2 * SECOND });
  s.message(bobChat, { text: 'bye', from: bob, at: BASE + 5 * SECOND });
  s.message(annChat, { text: 'note', from: ann, at: BASE + 9 * SECOND });
  s.message(room, { text: 'here', from: bob, at: BASE + 8 * SECOND });
  s.message(room, { text: 'Me 看一下', from: bob, at: BASE + 8 * SECOND, atMe: true });
  s.message(site, { text: 'one', from: bob, at: BASE + 11 * SECOND, atMe: true });
  s.message(site, { text: 'two', from: bob, at: BASE + 12 * SECOND, atMe: true });
  s.message(site, { text: 'mine', from: me, at: BASE + 12 * SECOND });
  s.message(notices, { text: 'notice', at: BASE + 13 * SECOND });
  // The workbench was installed after the first two messages arrived, and the sync has since read up to the last.
  db.prepare('UPDATE conversations SET read_seq = 2').run();
  s.state({ lastId: 10 });

  // Mail: two single chats, one of them muted, with messages that arrived after the workbench was installed.
  const mail = (ext, muted, count) => {
    const at = BASE + 20 * SECOND;
    const chat = Number(
      db.prepare("INSERT INTO conversations (channel, ext_id, type, title, muted, last_msg_at, updated_at) VALUES ('mail', ?, 'single', ?, ?, ?, ?)").run(ext, ext, muted, at, at).lastInsertRowid,
    );
    for (let i = 1; i <= count; i += 1) {
      db.prepare("INSERT INTO messages (channel, conv_id, ext_uid, sender_name, sent_at, type, text, archive_id, synced_at) VALUES ('mail', ?, ?, 'Someone', ?, 'text', 'hello', ?, ?)").run(
        chat,
        `${ext}/${i}`,
        at,
        i,
        at,
      );
    }
    return chat;
  };
  mail('a@example.test/1', 0, 1);
  mail('a@example.test/2', 1, 3);
  return { db, s, bobChat, annChat, room, site, pinned, notices };
}

const wecom = { channel: 'wecom', status: 'ok', lastRunAt: 1, lastOkAt: 1, lastError: '', progress: 1 };
const mailState = { channel: 'mail', status: 'idle', lastRunAt: 0, lastOkAt: 0, lastError: '', progress: 0 };

test('the overview says for each channel how many conversations have something new in them and how much, with what is new in the muted ones apart', (t) => {
  const { db } = world();
  t.after(() => db.close());
  const page = overview(db, { channels: [wecom, mailState], now: () => NOW });
  assert.deepEqual(Object.keys(page).sort(), ['channels', 'generatedAt', 'newCounts']);
  assert.equal(page.generatedAt, NOW);
  // The states of the syncs as they were given, for the page to draw its bars.
  assert.deepEqual(page.channels, [wecom, mailState]);
  // WeCom: a single chat with one new message, a group with one that mentions the owner, a group with two. The muted chat is apart.
  // What the owner said, a notice, and a pinned chat with nothing new count for nothing.
  assert.deepEqual(plain(page.newCounts), [
    { channel: 'wecom', conversations: 3, count: 4, mutedCount: 1 },
    { channel: 'mail', conversations: 1, count: 1, mutedCount: 3 },
  ]);
  // Reading the conversations takes what was new in them away; the muted one keeps its own apart.
  db.prepare("UPDATE conversations SET read_seq = 20 WHERE channel = 'wecom' AND muted = 0").run();
  assert.deepEqual(plain(overview(db, { channels: [wecom, mailState] }).newCounts[0]), { channel: 'wecom', conversations: 0, count: 0, mutedCount: 1 });
});

test('a channel with a sync and nothing in it is counted as nothing; a channel with conversations and no sync is counted all the same', (t) => {
  const { db } = world();
  t.after(() => db.close());
  const states = [{ channel: 'qmsg', status: 'idle' }, wecom];
  // The channels of the syncs in their order, then any other that has conversations.
  assert.deepEqual(
    overview(db, { channels: states }).newCounts.map((one) => one.channel),
    ['qmsg', 'wecom', 'mail'],
  );
  assert.deepEqual(plain(overview(db, { channels: states }).newCounts[0]), { channel: 'qmsg', conversations: 0, count: 0, mutedCount: 0 });
  assert.deepEqual(overview(db, { channels: states }).channels, states);
  // Without the states of the syncs, what is counted is what is there, at the clock of this machine.
  const bare = overview(db);
  assert.deepEqual(bare.newCounts.map((one) => one.channel), ['mail', 'wecom']);
  assert.deepEqual(bare.channels, []);
  assert.equal(Number.isSafeInteger(bare.generatedAt) && bare.generatedAt > NOW, true);
  // A workbench with nothing in it yet.
  const empty = migrated();
  t.after(() => empty.close());
  assert.deepEqual(plain(overview(empty, { channels: states, now: () => NOW })), {
    generatedAt: NOW,
    channels: states,
    newCounts: [
      { channel: 'qmsg', conversations: 0, count: 0, mutedCount: 0 },
      { channel: 'wecom', conversations: 0, count: 0, mutedCount: 0 },
    ],
  });
});
test('what was sent before the floor of a conversation is not new on the home page, however late it arrived', (t) => {
  const { db, s, bobChat } = world();
  t.after(() => db.close());
  const home = () => plain(overview(db, { channels: [wecom], now: () => NOW }).newCounts[0]);
  assert.deepEqual(home(), { channel: 'wecom', conversations: 3, count: 4, mutedCount: 1 });
  // A channel installed at this moment, between the two messages of the chat that came before the mark and after it: the archive brings in history long after.
  const floor = BASE + 3 * SECOND;
  assert.deepEqual(db.prepare('SELECT sent_at FROM messages WHERE channel = ? AND conv_id = ? ORDER BY sent_at').all('wecom', bobChat).map((row) => row.sent_at < floor), [true, false], 'one message of the chat on each side of the floor');
  db.prepare('UPDATE conversations SET new_since = ? WHERE id = ?').run(floor, bobChat);
  const bob = db.prepare("SELECT id FROM people WHERE channel = 'wecom' AND name = 'Bob'").get().id;
  // Three messages sent days before the installation, arriving now: after the mark the chat was read to.
  for (let i = 1; i <= 3; i += 1) s.message(bobChat, { text: `ten days ago, brought in by a backfill (${i})`, from: bob, at: floor - i * 86_400_000 });
  // Sent before the floor of the conversation: they are not new, however late they arrived.
  assert.deepEqual(home(), { channel: 'wecom', conversations: 3, count: 4, mutedCount: 1 }, 'counted for nothing');
  // Without the floor they would be three more.
  db.prepare('UPDATE conversations SET new_since = 0 WHERE id = ?').run(bobChat);
  assert.deepEqual(home(), { channel: 'wecom', conversations: 3, count: 7, mutedCount: 1 });
});
