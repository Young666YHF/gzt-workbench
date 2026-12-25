import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationById } from '../../src/server/read/conversations.js';
import { createFileCheck } from '../../src/server/read/files.js';
import { listPeople, personDetail, personMessages } from '../../src/server/read/people.js';
import { makeSeeder } from '../helpers/seed.js';
import { fixture, migrated } from '../helpers.js';

const BASE = 1796300000000;
const SECOND = 1000;
const hasFile = createFileCheck({ roots: [fixture('attach/people')] });
const plain = (value) => JSON.parse(JSON.stringify(value));

/** The owner and five people: three with a single chat (one of them pinned, one muted), two who only spoke in a group. */
function world() {
  const db = migrated();
  const s = makeSeeder(db);
  const me = s.person('Me', { self: true });
  const bob = s.person('Bob Stone', { dept: 'Network' });
  const ann = s.person('Ann Reed');
  const cy = s.person('Cyril');
  const dan = s.person('dan boone');
  const omega = s.person('Omega');
  const cyChat = s.conversation({ title: 'Cyril', type: 'single', peer: cy, pinned: 1, lastMsgAt: BASE + 1 * SECOND });
  const bobChat = s.conversation({ title: 'Bob Stone', type: 'single', peer: bob, lastMsgAt: BASE + 5 * SECOND });
  const annChat = s.conversation({ title: 'Ann Reed', type: 'single', peer: ann, lastMsgAt: BASE + 9 * SECOND, muted: 1 });
  const room = s.conversation({ title: 'Room', type: 'group', lastMsgAt: BASE + 8 * SECOND });
  const ids = {
    cyHey: s.message(cyChat, { text: 'hey', from: cy, at: BASE + 1 * SECOND }),
    bobHi: s.message(bobChat, { text: 'hi', from: bob, at: BASE + 4 * SECOND }),
    bobBye: s.message(bobChat, { text: 'bye', from: bob, at: BASE + 5 * SECOND }),
    danHere: s.message(room, { text: 'here', from: dan, at: BASE + 6 * SECOND }),
    meToo: s.message(room, { text: 'mine', from: me, at: BASE + 7 * SECOND }),
    bobThere: s.message(room, { text: 'me too', from: bob, at: BASE + 8 * SECOND }),
    annNote: s.message(annChat, { text: 'note', from: ann, at: BASE + 9 * SECOND }),
  };
  // The workbench was installed after the first two messages, and the sync has since read up to the last.
  db.prepare('UPDATE conversations SET read_seq = 2').run();
  s.state({ lastId: 7 });
  return { db, s, me, bob, ann, cy, dan, omega, cyChat, bobChat, annChat, room, ids };
}

test('the people with a single chat are listed, the pinned chat first and the rest by the time of the last message in the chat, each with what is new there', (t) => {
  const { db, bob, ann, cy, cyChat, bobChat, annChat } = world();
  t.after(() => db.close());
  const page = listPeople(db, {});
  assert.deepEqual(Object.keys(page).sort(), ['items', 'next', 'total', 'truncated']);
  // The pinned chat first, then by the time of the last message, newest first.
  assert.deepEqual(
    page.items.map((one) => [one.id, one.name, one.conversationId, one.newCount, one.pinned, one.muted]),
    [
      [cy, 'Cyril', cyChat, 0, 1, 0],
      [ann, 'Ann Reed', annChat, 1, 0, 1],
      [bob, 'Bob Stone', bobChat, 1, 0, 0],
    ],
  );
  assert.deepEqual(plain(page.items[2]), {
    id: bob,
    channel: 'wecom',
    name: 'Bob Stone',
    dept: 'Network',
    conversationId: bobChat,
    newCount: 1,
    lastMsgAt: BASE + 5 * SECOND,
    pinned: 0,
    muted: 0,
  });
  assert.deepEqual([page.total, page.truncated, page.next], [3, false, null]);
  // Narrowed by the channel.
  assert.deepEqual(plain(listPeople(db, { channel: 'mail' })), { items: [], next: null, total: 0, truncated: false });
  assert.equal(listPeople(db, { channel: 'wecom' }).total, 3);
});

test('the list goes on page by page without anything twice or left out', (t) => {
  const { db, bob, annChat } = world();
  t.after(() => db.close());
  const first = listPeople(db, { limit: 2 });
  assert.equal(first.items.length, 2);
  // Nothing is left out by a page, whatever the next one holds.
  assert.equal(first.truncated, false);
  // The key of the last one on the page: whether pinned, the time of the last message, the conversation.
  assert.equal(first.next, `0.${BASE + 9 * SECOND}.${annChat}`);
  const second = listPeople(db, { limit: 2, cursor: first.next });
  assert.deepEqual([second.items.map((one) => one.id), second.next, second.total, second.truncated], [[bob], null, 3, false]);
  // A page that is exactly full, at the end of the list, says that there is no more.
  assert.equal(listPeople(db, { limit: 3 }).next, null);
  // A cursor that is not one of the list's is refused; never more than a hundred on a page, never less than one.
  assert.throws(() => listPeople(db, { cursor: 'nonsense' }), /cursor/);
  assert.equal(listPeople(db, { limit: 0 }).items.length, 1);
  assert.equal(listPeople(db, { limit: 500 }).items.length, 3);
});

test('a word finds the people whose name has it, in any case of the Latin letters: those with a single chat first, the pinned chat before the others', (t) => {
  const { db, bob, ann, cy, dan, omega } = world();
  t.after(() => db.close());
  const of = (filters) => {
    const page = listPeople(db, filters);
    return [page.items.map((one) => one.id), page.total, page.truncated, page.next];
  };
  // Someone who only spoke in a group is found, after everyone with a single chat.
  assert.deepEqual(of({ q: 'bo' }), [[bob, dan], 2, false, null]);
  assert.deepEqual(of({ q: 'BO' }), [[bob, dan], 2, false, null]);
  assert.deepEqual(of({ q: 'oon' }), [[dan], 1, false, null]);
  // A word in a family name finds the person of the single chat too.
  assert.deepEqual(of({ q: 'one' }), [[bob, dan], 2, false, null]);
  // Among those with a single chat, as without the word: the pinned chat first, then by the last message.
  assert.deepEqual(of({ q: 'r' }), [[cy, ann], 2, false, null]);
  // Those without follow, in the order they were first seen.
  assert.deepEqual(of({ q: 'e' }), [[ann, bob, dan, omega], 4, false, null]);
  // Not paged: at most a page is answered, and how many matched is said.
  assert.deepEqual(of({ q: 'e', limit: 3 }), [[ann, bob, dan], 4, true, null]);
  assert.deepEqual(of({ q: 'e', limit: 2 }), [[ann, bob], 4, true, null]);
  assert.deepEqual(of({ q: 'e', limit: 1 }), [[ann], 4, true, null]);
  assert.deepEqual(of({ q: 'e', limit: 0 }), [[ann], 4, true, null]);
  // The word is looked for in the name only, not in the department.
  assert.deepEqual(of({ q: 'network' }), [[], 0, false, null]);
  // One without a single chat, as the page is shown them.
  assert.deepEqual(plain(listPeople(db, { q: 'omeg' }).items[0]), {
    id: omega,
    channel: 'wecom',
    name: 'Omega',
    dept: '',
    conversationId: null,
    newCount: 0,
    lastMsgAt: 0,
    pinned: null,
    muted: null,
  });
  // The owner is not among the people, with a word or without: the word finds their name, and it is not listed.
  assert.deepEqual(of({ q: 'me' }), [[omega], 1, false, null]);
  assert.deepEqual(of({ q: 'nobody of that name' }), [[], 0, false, null]);
  // With the channel.
  assert.deepEqual(of({ q: 'bo', channel: 'wecom' }), [[bob, dan], 2, false, null]);
  assert.deepEqual(of({ q: 'bo', channel: 'mail' }), [[], 0, false, null]);
});

test('the detail of a person is the person and the single chat with them; without a single chat, the person alone', (t) => {
  const { db, s, bob, dan, me, bobChat } = world();
  t.after(() => db.close());
  const detail = personDetail(db, bob);
  assert.deepEqual(Object.keys(detail).sort(), ['conversation', 'person']);
  assert.deepEqual(plain(detail.person), { id: bob, channel: 'wecom', name: 'Bob Stone', dept: 'Network' });
  // The summary of the single chat, as the page of the conversation knows it.
  assert.deepEqual(plain(detail.conversation), plain(conversationById(db, bobChat)));
  assert.deepEqual([detail.conversation.id, detail.conversation.newCount], [bobChat, 1]);
  // Were a person ever to have two single chats, the one shown with them is the one the owner pinned, or else the one with the later message.
  const spare = s.conversation({ title: 'Bob again', type: 'single', pinned: 1, lastMsgAt: BASE + 1 * SECOND });
  db.prepare('UPDATE conversations SET peer_id = ? WHERE id = ?').run(bob, spare);
  assert.equal(personDetail(db, bob).conversation.id, spare, 'the one pinned, though the other has the later message');
  db.prepare('UPDATE conversations SET pinned = 0 WHERE id = ?').run(spare);
  assert.equal(personDetail(db, bob).conversation.id, bobChat, 'and with neither pinned, the one with the later message');
  assert.deepEqual(plain(personDetail(db, dan)), { person: { id: dan, channel: 'wecom', name: 'dan boone', dept: '' }, conversation: null });
  // The owner is not in the list but is a person: found by the id, with no single chat.
  assert.deepEqual(plain(personDetail(db, me)), { person: { id: me, channel: 'wecom', name: 'Me', dept: '' }, conversation: null });
  assert.equal(personDetail(db, 9999), null);
});

test('what a person said anywhere is listed newest first, each with the conversation it is in, page after page', (t) => {
  const { db, bob, dan, me, omega, bobChat, room, ids } = world();
  t.after(() => db.close());
  const page = personMessages(db, bob, { hasFile });
  assert.deepEqual(Object.keys(page).sort(), ['items', 'next']);
  assert.deepEqual(
    page.items.map((one) => [one.message.id, one.conversation.id, one.conversation.title, one.message.sender.name]),
    [
      [ids.bobThere, room, 'Room', 'Bob Stone'],
      [ids.bobBye, bobChat, 'Bob Stone', 'Bob Stone'],
      [ids.bobHi, bobChat, 'Bob Stone', 'Bob Stone'],
    ],
  );
  assert.equal(page.next, null);
  // Page after page, from where the last one ended.
  const first = personMessages(db, bob, { limit: 2, hasFile });
  assert.deepEqual(first.items.map((one) => one.message.id), [ids.bobThere, ids.bobBye]);
  assert.equal(first.next, `${BASE + 5 * SECOND}.${ids.bobBye}`);
  const second = personMessages(db, bob, { limit: 2, cursor: first.next, hasFile });
  assert.deepEqual([second.items.map((one) => one.message.id), second.next], [[ids.bobHi], null]);
  // Only this person's: what the owner said is listed under the owner, and no one else.
  assert.deepEqual(personMessages(db, dan, { hasFile }).items.map((one) => one.message.id), [ids.danHere]);
  assert.deepEqual(personMessages(db, me, { hasFile }).items.map((one) => one.message.id), [ids.meToo]);
  assert.deepEqual(personMessages(db, omega, { hasFile }), { items: [], next: null }, 'one who said nothing has nothing');
  assert.equal(personMessages(db, 9999, { hasFile }), null);
  assert.throws(() => personMessages(db, bob, { cursor: 'nonsense', hasFile }), /cursor/);
});
