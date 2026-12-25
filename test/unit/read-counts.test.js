import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationById } from '../../src/server/read/conversations.js';
import { firstNew, MOST_NEW, newCount, newCounts, NEW_OF, NEW_RULE } from '../../src/server/read/counts.js';
import { feedStatement } from '../../src/server/read/messages.js';
import { makeSeeder } from '../helpers/seed.js';
import { migrated } from '../helpers.js';

const BASE = 1796300000000;
const SECOND = 1000;

/** Two conversations, a notice box and a quiet chat, each read up to arrival number 12. */
function world() {
  const db = migrated();
  const s = makeSeeder(db);
  const bob = s.person('Bob');
  const me = s.person('Me', { self: true });
  const chat = s.conversation({ title: 'Bob', type: 'single', peer: bob, readSeq: 12 });
  const room = s.conversation({ title: 'Room', type: 'group', readSeq: 12 });
  const notices = s.conversation({ title: 'Notices', type: 'app', readSeq: 12 });
  const quiet = s.conversation({ title: 'Quiet', type: 'single', peer: s.person('Quiet One'), readSeq: 12 });
  const ids = {
    bobBefore: s.message(chat, { text: 'before', from: bob, at: BASE + 10 * SECOND, seq: 10 }),
    mineBefore: s.message(chat, { text: 'mine', from: me, at: BASE + 11 * SECOND, seq: 11 }),
    systemBefore: s.message(chat, { text: 'joined', from: bob, at: BASE + 12 * SECOND, seq: 12, type: 'system' }),
    revokedAfter: s.message(chat, { text: 'gone', from: bob, at: BASE + 13 * SECOND, seq: 13, revoked: true }),
    bobAfter: s.message(chat, { text: 'after', from: bob, at: BASE + 14 * SECOND, seq: 14 }),
    // A mention that arrived exactly where the conversation was read to: not new.
    bobMentionsOnTheLine: s.message(room, { text: 'Me, on the line', from: bob, at: BASE + 12 * SECOND, seq: 12, atMe: true }),
    bobPlainAfter: s.message(room, { text: 'no mention', from: bob, at: BASE + 20 * SECOND, seq: 20 }),
    bobMentionsAfter: s.message(room, { text: 'Me, after', from: bob, at: BASE + 21 * SECOND, seq: 21, atMe: true }),
    mineMentionsAfter: s.message(room, { text: 'mine', from: me, at: BASE + 22 * SECOND, seq: 22, atMe: true }),
    notice: s.message(notices, { text: 'an approval', at: BASE + 30 * SECOND, seq: 30 }),
    quietOld: s.message(quiet, { text: 'nothing new here', at: BASE + 9 * SECOND, seq: 9 }),
  };
  return { db, s, bob, chat, room, notices, quiet, ids };
}

test('what is new in a conversation is what others sent after it was read: everything, in a single chat; only what mentions the owner, in a group; nothing in a notice box', (t) => {
  const { db, chat, room, notices } = world();
  t.after(() => db.close());
  assert.equal(newCount(db, { id: chat, type: 'single' }), 1);
  assert.equal(newCount(db, { id: room, type: 'group' }), 1);
  assert.equal(newCount(db, { id: notices, type: 'app' }), 0);
  assert.equal(newCount(db, { id: notices, type: 'other' }), 0);
  // Only the conversations with something new are in the list.
  assert.deepEqual(
    [...newCounts(db, 'wecom')].sort((a, b) => a[0] - b[0]),
    [
      [chat, 1],
      [room, 1],
    ],
  );
  assert.deepEqual([...newCounts(db, 'mail')], []);
});

test('a conversation nothing was read in has as new everything others sent in it, by the same rule', (t) => {
  const { db, chat, room } = world();
  t.after(() => db.close());
  db.prepare('UPDATE conversations SET read_seq = 0 WHERE id IN (?, ?)').run(chat, room);
  assert.equal(newCount(db, { id: chat, type: 'single' }), 2);
  assert.equal(newCount(db, { id: room, type: 'group' }), 2);
});

test('the first message that is new is found by when it arrived, not by when it was sent', (t) => {
  const { db, s, bob, chat, ids } = world();
  t.after(() => db.close());
  // Sent long before, arrived after the others.
  const late = s.message(chat, { text: 'late arrival', from: bob, at: BASE + 5 * SECOND, seq: 15 });
  assert.deepEqual({ ...firstNew(db, { id: chat, type: 'single' }) }, { id: ids.bobAfter, sentAt: BASE + 14 * SECOND });
  db.prepare('UPDATE conversations SET read_seq = 14 WHERE id = ?').run(chat);
  assert.deepEqual({ ...firstNew(db, { id: chat, type: 'single' }) }, { id: late, sentAt: BASE + 5 * SECOND });
  // Read to the end: there is no first new message, and nothing to count.
  db.prepare('UPDATE conversations SET read_seq = 15 WHERE id = ?').run(chat);
  assert.equal(firstNew(db, { id: chat, type: 'single' }), null);
  assert.equal(newCount(db, { id: chat, type: 'single' }), 0);
  // A notice box has no first new message either.
  const notices = db.prepare("SELECT id FROM conversations WHERE type = 'app'").get().id;
  assert.equal(firstNew(db, { id: notices, type: 'app' }), null);
});

test('a conversation is counted no further than a thousand', (t) => {
  const { db, s, bob, chat } = world();
  t.after(() => db.close());
  for (let i = 0; i < MOST_NEW + 5; i += 1) s.message(chat, { text: `more ${i}`, from: bob, at: BASE + (100 + i) * SECOND });
  assert.equal(newCount(db, { id: chat, type: 'single' }), MOST_NEW);
  // The count over every conversation is not cut: it is one index range each, and the page cuts where it cuts.
  assert.equal(newCounts(db, 'wecom').get(chat), 1 + MOST_NEW + 5);
  assert.equal(conversationById(db, chat).newCount, MOST_NEW, 'what the page shows of the conversation is cut');
});

test('a message sent before the conversation’s floor is never new, however late it arrived; one sent at the floor is', (t) => {
  const { db, s, bob, chat, ids } = world();
  t.after(() => db.close());
  // The channel was installed at this moment. What was sent before it is history, even when it comes in long after.
  const floor = BASE + 14 * SECOND;
  db.prepare('UPDATE conversations SET new_since = ? WHERE id = ?').run(floor, chat);
  s.message(chat, { text: 'ten days ago, brought in by a backfill', from: bob, at: floor - 10 * 86_400_000, seq: 16 });
  assert.equal(newCount(db, { id: chat, type: 'single' }), 1, 'only what was sent at the floor or after it');
  assert.equal(conversationById(db, chat).newCount, 1);
  assert.deepEqual(newCounts(db, 'wecom').get(chat), 1);
  assert.deepEqual({ ...firstNew(db, { id: chat, type: 'single' }) }, { id: ids.bobAfter, sentAt: floor });
  // Nothing read at all: what was sent before the floor is still not new.
  db.prepare('UPDATE conversations SET read_seq = 0 WHERE id = ?').run(chat);
  assert.equal(newCount(db, { id: chat, type: 'single' }), 1);
  assert.equal(firstNew(db, { id: chat, type: 'single' }).id, ids.bobAfter);
});

test('without a floor every arrival counts, as before', (t) => {
  const { db, bob, chat } = world();
  t.after(() => db.close());
  const floor = db.prepare('SELECT new_since FROM conversations WHERE id = ?').get(chat).new_since;
  assert.equal(floor, 0, 'a conversation that no channel gave a floor to has none');
  assert.equal(newCount(db, { id: chat, type: 'single' }), 1);
});
test('what is new is counted from the index of the arrival number alone, the floor included: no row of a message is opened for it', (t) => {
  const { db, chat } = world();
  t.after(() => db.close());
  const plan = (statement) => db.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...statement.params).map((row) => row.detail).join('\n');
  const fromTheIndexAlone = /COVERING INDEX messages_by_arrival \(conv_id=\? AND archive_id>\?\)/;
  // Of every conversation of a channel at once: what the home page asks.
  const every = { sql: `SELECT c.id, ${NEW_OF} AS n FROM conversations c WHERE c.channel = ? AND c.type IN ('single', 'group')`, params: ['wecom'] };
  assert.match(plan(every), fromTheIndexAlone, plan(every));
  // Of one conversation alone.
  const one = { sql: `SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conv_id WHERE c.id = ? AND m.archive_id > c.read_seq AND ${NEW_RULE()} LIMIT ${MOST_NEW}`, params: [chat] };
  assert.match(plan(one), fromTheIndexAlone, plan(one));
  // And where the feed of what is new begins.
  const feed = feedStatement({ newOnly: 1 }, null);
  assert.match(plan(feed), fromTheIndexAlone, plan(feed));
});
