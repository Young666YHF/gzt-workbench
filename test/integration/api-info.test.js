import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, client, PASSPHRASE, setTestPassphrase } from '../helpers/app.js';
import { makeSeeder } from '../helpers/seed.js';
import { fixture, migrated } from '../helpers.js';

const BASE = 1796300000000;
const SECOND = 1000;
/** The clock of the workbench in these tests. */
const NOW = BASE + 100 * SECOND;
/** The files of the attachments: one is there. Written again each time in place: nothing is ever removed. */
const FILES = fixture('attach/api-info');
mkdirSync(FILES, { recursive: true });
const THERE = path.join(FILES, 'real.png');
writeFileSync(THERE, 'a picture');
const plain = (value) => JSON.parse(JSON.stringify(value));

/** A workbench with a passphrase and a session, on a database with three conversations and messages in them. */
async function signedIn(t) {
  const db = migrated();
  const s = makeSeeder(db);
  const bob = s.person('Bob');
  const me = s.person('Me', { self: true });
  const room = s.conversation({ title: 'Room', type: 'group', lastMsgAt: BASE + 4 * SECOND });
  const chat = s.conversation({ title: 'Bob', type: 'single', peer: bob, lastMsgAt: BASE + 20 * SECOND });
  const ids = {
    roomFile: s.message(room, { text: '报表在这里', from: bob, at: BASE + 1 * SECOND, attachments: [{ kind: 'file', name: '报表.xlsx', size: 5, local_path: THERE }] }),
    chatHello: s.message(chat, { text: '你好', from: bob, at: BASE + 2 * SECOND }),
    roomMine: s.message(room, { text: '我发的', from: me, at: BASE + 3 * SECOND }),
    roomAtMe: s.message(room, { text: 'Me 看一下', from: bob, at: BASE + 4 * SECOND, atMe: true }),
  };
  // The workbench was installed after the first two arrived, and the sync has since read up to the last of them.
  db.prepare('UPDATE conversations SET read_seq = 2').run();
  ids.chatLater = s.message(chat, { text: '再见', from: bob, at: BASE + 20 * SECOND });
  ids.chatNew = s.message(chat, { text: '新的', from: bob, at: BASE + 50 * SECOND });
  s.state({ lastId: 6 });
  const { app } = await boot(t, { now: () => NOW, db, configOverrides: { attach: { roots: [FILES] } } });
  t.after(() => db.close());
  setTestPassphrase(db);
  const c = client(app);
  const login = await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' });
  assert.equal(login.statusCode, 200);
  return { c, app, db, room, chat, ids };
}

const invalid = { error: 'invalid request' };
const notFound = { error: 'not found' };

test('the list of conversations is answered to a session only, as a page with no-store on it', async (t) => {
  const { c, app, db, room, chat, ids } = await signedIn(t);
  // Without a session nothing of it is said, not even that there is such an address.
  const stranger = client(app);
  assert.equal((await stranger.get('/api/conversations')).statusCode, 401);
  const answer = await c.get('/api/conversations');
  assert.equal(answer.statusCode, 200);
  assert.equal(answer.headers['cache-control'], 'no-store');
  const page = answer.json();
  assert.deepEqual(Object.keys(page).sort(), ['items', 'next']);
  assert.equal(page.next, null);
  assert.deepEqual(
    page.items.map((item) => [item.id, item.title, item.newCount, item.lastMessage?.text]),
    [
      [chat, 'Bob', 2, '新的'],
      [room, 'Room', 1, 'Me 看一下'],
    ],
  );
  const first = page.items[0];
  assert.deepEqual(Object.keys(first).sort(), ['categoryId', 'channel', 'id', 'lastMessage', 'lastMsgAt', 'lastReadAt', 'muted', 'newCount', 'pinned', 'title', 'type']);
  assert.equal(first.lastReadAt, 0);
  // With filters, as the pages pass them.
  const unread = await c.get('/api/conversations?state=unread&type=single');
  assert.deepEqual(unread.json().items.map((item) => item.id), [chat]);
  assert.deepEqual((await c.get('/api/conversations?limit=1')).json().items.map((item) => item.id), [chat]);
  assert.ok((await c.get('/api/conversations?limit=1')).json().next !== null);
  // And only of what is in the database: nothing else is read for it.
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 6);
  assert.ok(ids.roomFile > 0);
});

test('what is asked that the address does not take, or a cursor that is not one, is refused as an invalid request', async (t) => {
  const { c } = await signedIn(t);
  for (const query of ['limit=101', 'limit=0', 'limit=abc', 'foo=1', 'cursor=nonsense', 'state=bogus', 'type=kitchen', 'categoryId=0', 'q=', 'limit=1&limit=2']) {
    const answer = await c.get(`/api/conversations?${query}`);
    assert.equal(answer.statusCode, 400, query);
    assert.deepEqual(answer.json(), invalid, query);
  }
  for (const address of ['/api/conversations/abc', '/api/conversations/0', '/api/conversations/-1/messages', '/api/conversations/1/messages?before=1.1&around=1', '/api/conversations/1/messages?limit=500', '/api/conversations/1/messages?after=nonsense', '/api/conversations/1/messages?before=1.1&after=1.1', '/api/conversations/1/messages?around=1&after=1.1', '/api/feed?newOnly=maybe', '/api/feed?with=anything', '/api/messages/x']) {
    const answer = await c.get(address);
    assert.equal(answer.statusCode, 400, address);
    assert.deepEqual(answer.json(), invalid, address);
  }
});

test('what is not there is not found', async (t) => {
  const { c } = await signedIn(t);
  for (const address of ['/api/conversations/9999', '/api/conversations/9999/messages', '/api/messages/9999']) {
    const answer = await c.get(address);
    assert.equal(answer.statusCode, 404, address);
    assert.deepEqual(answer.json(), notFound, address);
  }
  assert.deepEqual((await c.patch('/api/conversations/9999', { pinned: 1 })).json(), notFound);
  assert.equal((await c.patch('/api/conversations/9999', { pinned: 1 })).statusCode, 404);
  assert.deepEqual((await c.post('/api/conversations/9999/read', {})).json(), notFound);
});

test('the conversation, its messages page by page, and reading it', async (t) => {
  const { c, room, chat, ids } = await signedIn(t);
  const detail = await c.get(`/api/conversations/${chat}`);
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.headers['cache-control'], 'no-store');
  assert.deepEqual(Object.keys(detail.json()).sort(), ['attachmentCount', 'conversation', 'firstNew', 'messageCount']);
  assert.deepEqual([detail.json().messageCount, detail.json().attachmentCount], [3, 0]);
  assert.deepEqual(plain(detail.json().firstNew), { id: ids.chatLater, sentAt: BASE + 20 * SECOND });

  const first = await c.get(`/api/conversations/${chat}/messages?limit=2`);
  assert.equal(first.statusCode, 200);
  const page = first.json();
  assert.deepEqual(Object.keys(page).sort(), ['conversation', 'items', 'more']);
  // From old to new, the newest two.
  assert.deepEqual(
    page.items.map((m) => [m.id, m.text, m.starred, m.attachments]),
    [
      [ids.chatLater, '再见', 0, []],
      [ids.chatNew, '新的', 0, []],
    ],
  );
  assert.equal(page.items[0].sender.name, 'Bob');
  assert.equal(page.conversation.id, chat);
  assert.equal(page.conversation.newCount, 2);
  assert.deepEqual(page.more, { before: `${BASE + 20 * SECOND}.${ids.chatLater}`, after: null });
  const second = await c.get(`/api/conversations/${chat}/messages?limit=2&before=${encodeURIComponent(page.more.before)}`);
  assert.deepEqual(second.json().items.map((m) => m.id), [ids.chatHello]);
  assert.deepEqual(second.json().more, { before: null, after: null });
  // Around one message.
  const around = await c.get(`/api/conversations/${chat}/messages?around=${ids.chatHello}&limit=3`);
  assert.deepEqual(around.json().items.map((m) => m.id), [ids.chatHello, ids.chatLater, ids.chatNew]);
  // The page that follows one that ended before the newest: asked for by where that one said the next begins.
  const early = await c.get(`/api/conversations/${chat}/messages?around=${ids.chatHello}&limit=2`);
  assert.deepEqual([early.json().items.map((m) => m.id), early.json().more], [[ids.chatHello, ids.chatLater], { before: null, after: `${BASE + 20 * SECOND}.${ids.chatLater}` }]);
  const later = await c.get(`/api/conversations/${chat}/messages?after=${encodeURIComponent(early.json().more.after)}&limit=2`);
  assert.equal(later.statusCode, 200);
  assert.deepEqual([later.json().items.map((m) => m.id), later.json().more], [[ids.chatNew], { before: null, after: null }]);
  // Nothing after the newest.
  const newest = await c.get(`/api/conversations/${chat}/messages?after=${BASE + 50 * SECOND}.${ids.chatNew}`);
  assert.deepEqual([newest.json().items, newest.json().more], [[], { before: null, after: null }]);
  // A message of another conversation is no place to look around in.
  assert.equal((await c.get(`/api/conversations/${chat}/messages?around=${ids.roomMine}`)).statusCode, 404);

  // Reading it: to the moment the sync has got to, at the clock of the workbench.
  // The room's messages, with the one file of them said to be on this computer.
  const inRoom = await c.get(`/api/conversations/${room}/messages`);
  assert.deepEqual(
    inRoom.json().items.map((m) => [m.id, m.attachments.map((a) => [a.filename, a.hasFile])]),
    [
      [ids.roomFile, [['报表.xlsx', true]]],
      [ids.roomMine, []],
      [ids.roomAtMe, []],
    ],
  );

  // Reading it: to the moment the sync has got to, at the clock of the workbench.
  const read = await c.post(`/api/conversations/${chat}/read`, {});
  assert.equal(read.statusCode, 200);
  assert.deepEqual(read.json(), { readSeq: 6, lastReadAt: NOW });
  const after = (await c.get(`/api/conversations/${chat}`)).json();
  assert.deepEqual([after.conversation.newCount, after.conversation.lastReadAt, after.firstNew], [0, NOW, null]);
  // And the list no longer counts it as unread: the room, where the owner was mentioned, still is.
  assert.deepEqual((await c.get('/api/conversations?state=unread')).json().items.map((item) => item.id), [room]);
});

test('changing what the owner chose for a conversation takes what is named and nothing else', async (t) => {
  const { c, room } = await signedIn(t);
  const pinned = await c.patch(`/api/conversations/${room}`, { pinned: 1, muted: 1 });
  assert.equal(pinned.statusCode, 200);
  assert.deepEqual([pinned.json().conversation.id, pinned.json().conversation.pinned, pinned.json().conversation.muted, pinned.json().conversation.categoryId], [room, 1, 1, null]);
  const categorised = await c.patch(`/api/conversations/${room}`, { categoryId: 2 });
  assert.equal(categorised.json().conversation.categoryId, 2);
  // Off again, and the rest is as it was.
  const off = await c.patch(`/api/conversations/${room}`, { pinned: 0, muted: 0, categoryId: null });
  assert.deepEqual([off.json().conversation.pinned, off.json().conversation.muted, off.json().conversation.categoryId], [0, 0, null]);
  // Nothing named, something unknown, a value that is not one of the two, a category that does not exist.
  for (const body of [{}, { colour: 'red' }, { pinned: 2 }, { pinned: 'yes' }, { categoryId: 999 }]) {
    const answer = await c.patch(`/api/conversations/${room}`, body);
    assert.equal(answer.statusCode, 400, JSON.stringify(body));
    assert.deepEqual(answer.json(), invalid, JSON.stringify(body));
  }
});

test('the feed and one message', async (t) => {
  const { c, room, chat, ids } = await signedIn(t);
  const feed = await c.get('/api/feed');
  assert.equal(feed.statusCode, 200);
  assert.equal(feed.headers['cache-control'], 'no-store');
  const page = feed.json();
  assert.deepEqual(Object.keys(page).sort(), ['items', 'next']);
  assert.deepEqual(
    page.items.map((item) => [item.message.id, item.conversation.id, item.conversation.title]),
    [
      [ids.chatNew, chat, 'Bob'],
      [ids.chatLater, chat, 'Bob'],
      [ids.roomAtMe, room, 'Room'],
      [ids.roomMine, room, 'Room'],
      [ids.chatHello, chat, 'Bob'],
      [ids.roomFile, room, 'Room'],
    ],
  );
  // The file is on this computer: said so, without saying where.
  assert.deepEqual(page.items.at(-1).message.attachments.map((a) => [a.filename, a.hasFile]), [['报表.xlsx', true]]);
  // Filters as the pages pass them.
  assert.deepEqual((await c.get('/api/feed?convType=single&limit=1')).json().items.map((item) => item.message.id), [ids.chatNew]);
  assert.deepEqual((await c.get('/api/feed?atMe=1')).json().items.map((item) => item.message.id), [ids.roomAtMe]);
  assert.deepEqual((await c.get('/api/feed?with=attach')).json().items.map((item) => item.message.id), [ids.roomFile]);
  assert.deepEqual((await c.get('/api/feed?newOnly=1')).json().items.map((item) => item.message.id), [ids.chatNew, ids.chatLater, ids.roomAtMe]);
  assert.deepEqual((await c.get('/api/feed?channel=mail')).json(), { items: [], next: null });

  const one = await c.get(`/api/messages/${ids.roomAtMe}`);
  assert.equal(one.statusCode, 200);
  assert.deepEqual(Object.keys(one.json()).sort(), ['conversation', 'message']);
  assert.deepEqual([one.json().message.text, one.json().message.atMe, one.json().conversation.title], ['Me 看一下', 1, 'Room']);
});

test('writing asks for the token of the session, as everywhere', async (t) => {
  const { c, room } = await signedIn(t);
  const s = await c.get('/api/auth/session');
  // The header of the workbench, and JSON, but no token.
  const answer = await c.send('POST', `/api/conversations/${room}/read`, '{}', { 'content-type': 'application/json', 'x-gzt': '1' });
  assert.equal(answer.statusCode, 403);
  assert.deepEqual(answer.json(), { error: 'csrf' });
  assert.equal(s.statusCode, 200);
});

test('only what is the page doing wrong is an invalid request: a category that is not there is; a database that cannot answer for the moment is a failure, and is not hidden behind the page', async (t) => {
  const { c, room } = await signedIn(t);
  assert.deepEqual((await c.patch(`/api/conversations/${room}`, { categoryId: 999 })).json(), invalid);
  // The same kind of question while the database is locked by someone else.
  const db = migrated();
  t.after(() => db.close());
  makeSeeder(db).conversation({ title: 'Room', type: 'group' });
  const locked = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql) => {
          if (/FROM conversations c/.test(sql)) throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
          return target.prepare(sql);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { app } = await boot(t, { db: locked });
  setTestPassphrase(db);
  const there = client(app);
  assert.equal((await there.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' })).statusCode, 200);
  const answer = await there.get('/api/conversations');
  assert.equal(answer.statusCode, 500);
  assert.deepEqual(answer.json(), { error: 'internal error' });
});

test('in the body of a request a value is what it says it is: a truth is no number, a word is no id, nothing is no choice', async (t) => {
  const { c, app, room, ids } = await signedIn(t);
  for (const body of [{ pinned: true }, { pinned: '1' }, { pinned: null }, { muted: false }, { categoryId: '2' }]) {
    const answer = await c.patch(`/api/conversations/${room}`, body);
    assert.equal(answer.statusCode, 400, JSON.stringify(body));
    assert.deepEqual(answer.json(), invalid, JSON.stringify(body));
  }
  for (const body of [{ messageId: '1' }, { messageId: true }, { messageId: 1.5 }]) {
    const answer = await c.post('/api/star', body);
    assert.equal(answer.statusCode, 400, JSON.stringify(body));
  }
  // What is what it says is taken.
  assert.equal((await c.patch(`/api/conversations/${room}`, { pinned: 1, categoryId: 2 })).statusCode, 200);
  assert.equal((await c.patch(`/api/conversations/${room}`, { categoryId: null })).statusCode, 200);
  assert.equal((await c.post('/api/star', { messageId: ids.roomMine })).statusCode, 200);
  // A number is no name, and no colour (the addresses of the categories say so elsewhere).
  for (const body of [{ name: 5 }, { name: 'x', color: 5 }]) {
    const answer = await c.post('/api/categories', body);
    assert.equal(answer.statusCode, 400, JSON.stringify(body));
    assert.deepEqual(answer.json(), invalid, JSON.stringify(body));
  }
});
