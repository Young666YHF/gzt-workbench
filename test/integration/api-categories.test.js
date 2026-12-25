import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, client, PASSPHRASE, setTestPassphrase } from '../helpers/app.js';
import { makeSeeder } from '../helpers/seed.js';
import { migrated } from '../helpers.js';

const BASE = 1796300000000;
const SECOND = 1000;

/**
 * A workbench with a passphrase and a session, on a database with three
 * conversations: a group and the notices of an application in one category, a
 * single chat in none, and messages in each. `tick` moves the clock of the
 * workbench on by a second.
 */
async function signedIn(t) {
  let clock = BASE + 100 * SECOND;
  const db = migrated();
  const s = makeSeeder(db);
  const bob = s.person('Bob');
  const me = s.person('Me', { self: true });
  const room = s.conversation({ title: 'Room', type: 'group', categoryId: 4, lastMsgAt: BASE + 1 * SECOND });
  const notices = s.conversation({ title: 'Notices', type: 'app', categoryId: 4, lastMsgAt: BASE + 20 * SECOND });
  const chat = s.conversation({ title: 'Bob', type: 'single', peer: bob, lastMsgAt: BASE + 50 * SECOND });
  const ids = {
    roomEarly: s.message(room, { text: 'first', from: bob, at: BASE + 1 * SECOND }),
    chatHello: s.message(chat, { text: '你好', from: bob, at: BASE + 2 * SECOND }),
    noticesLate: s.message(notices, { text: '通知', at: BASE + 20 * SECOND }),
    chatLater: s.message(chat, { text: '再见', from: me, at: BASE + 50 * SECOND }),
  };
  // The sync has read the archive up to the last of them.
  s.state({ lastId: 4 });
  const { app } = await boot(t, { now: () => clock, db });
  t.after(() => db.close());
  setTestPassphrase(db);
  const c = client(app);
  const login = await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' });
  assert.equal(login.statusCode, 200);
  return { c, app, db, bob, me, room, notices, chat, ids, tick: () => (clock += SECOND) };
}

const invalid = { error: 'invalid request' };
const notFound = { error: 'not found' };

test('a message is starred and unstarred as often as asked; one that is not there is not found; the pages say which are starred', async (t) => {
  const { c, app, db, chat, ids, tick } = await signedIn(t);
  const START = BASE + 100 * SECOND;
  // To a session only.
  assert.equal((await client(app).post('/api/star', { messageId: ids.chatHello })).statusCode, 401);
  const on = await c.post('/api/star', { messageId: ids.chatHello });
  assert.equal(on.statusCode, 200);
  assert.deepEqual(on.json(), { messageId: ids.chatHello, starred: true });
  assert.equal(db.prepare('SELECT at FROM stars WHERE message_id = ?').get(ids.chatHello).at, START, 'noted at the clock of the workbench');
  // Again: said the same, and still one star, from the first time it was starred.
  tick();
  tick();
  assert.deepEqual((await c.post('/api/star', { messageId: ids.chatHello })).json(), { messageId: ids.chatHello, starred: true });
  assert.deepEqual({ ...(db.prepare('SELECT count(*) AS n, max (at) AS at FROM stars').get()) }, { n: 1, at: START });
  // The pages say so: the conversation, the one message, and the feed narrowed to what is starred.
  const page = await c.get(`/api/conversations/${chat}/messages`);
  assert.deepEqual(
    page.json().items.map((m) => [m.id, m.starred]),
    [
      [ids.chatHello, 1],
      [ids.chatLater, 0],
    ],
  );
  assert.equal((await c.get(`/api/messages/${ids.chatHello}`)).json().message.starred, 1);
  assert.deepEqual((await c.get('/api/feed?starred=1')).json().items.map((item) => item.message.id), [ids.chatHello]);
  // Off again, as often as asked.
  const off = await c.del(`/api/star/${ids.chatHello}`);
  assert.equal(off.statusCode, 200);
  assert.deepEqual(off.json(), { messageId: ids.chatHello, starred: false });
  assert.deepEqual((await c.del(`/api/star/${ids.chatHello}`)).json(), { messageId: ids.chatHello, starred: false });
  assert.equal((await c.get(`/api/conversations/${chat}/messages`)).json().items[0].starred, 0);
  assert.deepEqual((await c.get('/api/feed?starred=1')).json(), { items: [], next: null });
  assert.equal(db.prepare('SELECT count(*) AS n FROM stars').get().n, 0);
  // A message that is not there.
  for (const answer of [await c.post('/api/star', { messageId: 9999 }), await c.del('/api/star/9999')]) {
    assert.equal(answer.statusCode, 404);
    assert.deepEqual(answer.json(), notFound);
  }
  // What the addresses do not take.
  for (const body of [{}, { messageId: 0 }, { messageId: 'abc' }, { messageId: 1.5 }, { messageId: null }, { messageId: ids.chatHello, also: 1 }]) {
    const answer = await c.post('/api/star', body);
    assert.equal(answer.statusCode, 400, JSON.stringify(body));
    assert.deepEqual(answer.json(), invalid, JSON.stringify(body));
  }
  for (const address of ['/api/star/abc', '/api/star/0', '/api/star/-1', '/api/star/1.5']) {
    const answer = await c.del(address);
    assert.equal(answer.statusCode, 400, address);
    assert.deepEqual(answer.json(), invalid, address);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM stars').get().n, 0, 'nothing was starred by what was refused');
});

test('starring asks for the token of the session, as everything that changes something', async (t) => {
  const { c, ids } = await signedIn(t);
  // The header of the workbench, and JSON, but no token.
  const answer = await c.send('POST', '/api/star', JSON.stringify({ messageId: ids.chatHello }), { 'content-type': 'application/json', 'x-gzt': '1' });
  assert.equal(answer.statusCode, 403);
  assert.deepEqual(answer.json(), { error: 'csrf' });
  const gone = await c.send('DELETE', `/api/star/${ids.chatHello}`, '{}', { 'content-type': 'application/json', 'x-gzt': '1' });
  assert.equal(gone.statusCode, 403);
});

test('the categories are there as the workbench came with them, and the owner adds one; a name that is taken is a conflict', async (t) => {
  const { c, app, room, notices } = await signedIn(t);
  assert.equal((await client(app).get('/api/categories')).statusCode, 401);
  const list = await c.get('/api/categories');
  assert.equal(list.statusCode, 200);
  assert.equal(list.headers['cache-control'], 'no-store');
  // In their order, each with how many conversations are in it.
  assert.deepEqual(
    list.json().map((one) => [one.id, one.name, one.color, one.builtin, one.conversations]),
    [
      [1, '上级与本部通知', '', 1, 0],
      [2, '需我办理', '', 1, 0],
      [3, '会议与培训', '', 1, 0],
      [4, '安全生产', '', 1, 2],
      [5, '报表与数据', '', 1, 0],
      [6, '人事与行政', '', 1, 0],
      [7, '日常沟通', '', 1, 0],
    ],
  );
  assert.deepEqual(Object.keys(list.json()[0]).sort(), ['builtin', 'color', 'conversations', 'id', 'name']);
  assert.deepEqual([room, notices].length, 2);
  // Added after them, with a colour and without one; the room around a name is not part of it.
  const made = await c.post('/api/categories', { name: '值班', color: '#112233' });
  assert.equal(made.statusCode, 200);
  assert.deepEqual(made.json(), { id: 8, name: '值班', color: '#112233', builtin: 0, conversations: 0 });
  assert.deepEqual((await c.post('/api/categories', { name: '  报表  ' })).json(), { id: 9, name: '报表', color: '', builtin: 0, conversations: 0 });
  assert.deepEqual((await c.get('/api/categories')).json().map((one) => one.id), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  // A name that is taken: by a category of the owner's or by one the workbench came with.
  for (const name of ['值班', '需我办理', ' 报表 ']) {
    const answer = await c.post('/api/categories', { name });
    assert.equal(answer.statusCode, 409, name);
    assert.deepEqual(answer.json(), { error: 'duplicate name' }, name);
  }
  // What the address does not take.
  for (const body of [{}, { name: '' }, { name: '    ' }, { name: '一'.repeat(31) }, { name: 'x', color: 'red' }, { name: 'x', color: '#12345' }, { name: 'x', color: '#1234567' }, { name: 'x', color: 5 }, { name: 'x', place: 1 }, { name: 5 }]) {
    const answer = await c.post('/api/categories', body);
    assert.equal(answer.statusCode, 400, JSON.stringify(body));
    assert.deepEqual(answer.json(), invalid, JSON.stringify(body));
  }
  // Thirty characters are within what is taken.
  assert.equal((await c.post('/api/categories', { name: '一'.repeat(30) })).statusCode, 200);
  assert.equal((await c.get('/api/categories')).json().length, 10, 'nothing was added by what was refused');
});

test('a category is renamed and recoloured, one the workbench came with as well; one of the owner is deleted and its conversations are left without a category; one of the workbench is not deleted', async (t) => {
  const { c, room, notices, chat } = await signedIn(t);
  const mine = (await c.post('/api/categories', { name: '值班', color: '#112233' })).json();
  // Only what is named is changed.
  const renamed = await c.patch(`/api/categories/${mine.id}`, { name: '值班表' });
  assert.equal(renamed.statusCode, 200);
  assert.deepEqual(renamed.json(), { ...mine, name: '值班表' });
  assert.deepEqual((await c.patch(`/api/categories/${mine.id}`, { color: '' })).json(), { ...mine, name: '值班表', color: '' });
  // The room around a name is not part of it here either.
  assert.deepEqual((await c.patch(`/api/categories/${mine.id}`, { name: '  值班表  ' })).json(), { ...mine, name: '值班表', color: '' });
  // The owner may change the ones the workbench came with, and they stay what they are.
  const builtin = await c.patch('/api/categories/1', { name: '上级通知', color: '#aBcDeF' });
  assert.equal(builtin.statusCode, 200);
  assert.deepEqual(builtin.json(), { id: 1, name: '上级通知', color: '#aBcDeF', builtin: 1, conversations: 0 });
  // A name another category has.
  const taken = await c.patch(`/api/categories/${mine.id}`, { name: '上级通知' });
  assert.equal(taken.statusCode, 409);
  assert.deepEqual(taken.json(), { error: 'duplicate name' });
  assert.equal((await c.get('/api/categories')).json().find((one) => one.id === mine.id).name, '值班表', 'what was refused changed nothing');
  // What is not taken, or not there.
  for (const body of [{}, { name: '  ' }, { name: '一'.repeat(31) }, { color: 'blue' }, { name: 'x', place: 2 }, { name: 5 }, { name: 'x', color: null }]) {
    const answer = await c.patch(`/api/categories/${mine.id}`, body);
    assert.equal(answer.statusCode, 400, JSON.stringify(body));
    assert.deepEqual(answer.json(), invalid, JSON.stringify(body));
  }
  for (const address of ['/api/categories/abc', '/api/categories/0']) {
    assert.equal((await c.patch(address, { name: 'x' })).statusCode, 400, address);
  }
  assert.equal((await c.patch('/api/categories/9999', { name: 'nowhere' })).statusCode, 404);
  assert.deepEqual((await c.patch('/api/categories/9999', { name: '上级通知' })).json(), notFound, 'that there is no such category is said before anything of the name');
  // One the workbench came with is not deleted.
  const kept = await c.del('/api/categories/1');
  assert.equal(kept.statusCode, 409);
  assert.deepEqual(kept.json(), { error: 'builtin' });
  assert.equal((await c.get('/api/categories')).json().length, 8);
  // A conversation is put in the category of the owner, and the category is deleted: the conversation is left without one.
  assert.equal((await c.patch(`/api/conversations/${room}`, { categoryId: mine.id })).json().conversation.categoryId, mine.id);
  assert.equal((await c.get('/api/categories')).json().find((one) => one.id === mine.id).conversations, 1);
  const deleted = await c.del(`/api/categories/${mine.id}`);
  assert.equal(deleted.statusCode, 200);
  assert.deepEqual(deleted.json(), { id: mine.id, deleted: true });
  assert.equal((await c.get(`/api/conversations/${room}`)).json().conversation.categoryId, null);
  assert.equal((await c.get(`/api/conversations/${chat}`)).json().conversation.categoryId, null);
  assert.equal((await c.get(`/api/conversations/${notices}`)).json().conversation.categoryId, 4, 'one in another category keeps it');
  const after = (await c.get('/api/categories')).json();
  assert.deepEqual(after.map((one) => one.id), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(after.find((one) => one.id === 4).conversations, 1);
  // From now on it is not found.
  for (const answer of [await c.del(`/api/categories/${mine.id}`), await c.get(`/api/categories/${mine.id}`), await c.get(`/api/categories/${mine.id}/messages`)]) {
    assert.equal(answer.statusCode, 404);
    assert.deepEqual(answer.json(), notFound);
  }
  assert.equal((await c.del('/api/categories/abc')).statusCode, 400);
  assert.equal((await c.patch(`/api/conversations/${room}`, { categoryId: mine.id })).statusCode, 400, 'a conversation is not put in a category that is gone');
});

test('the detail of a category is the category with a page of the conversations in it, and its messages come page by page', async (t) => {
  const { c, room, notices, ids } = await signedIn(t);
  const detail = await c.get('/api/categories/4');
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.headers['cache-control'], 'no-store');
  assert.deepEqual(Object.keys(detail.json()).sort(), ['category', 'conversations']);
  assert.deepEqual(detail.json().category, { id: 4, name: '安全生产', color: '', builtin: 1, conversations: 2 });
  // By the time of their last message, newest first, as the list of conversations has them.
  assert.deepEqual(Object.keys(detail.json().conversations).sort(), ['items', 'next']);
  assert.deepEqual(detail.json().conversations.items.map((one) => one.id), [notices, room]);
  assert.equal(detail.json().conversations.next, null);
  const first = (await c.get('/api/categories/4?limit=1')).json().conversations;
  assert.deepEqual(first.items.map((one) => one.id), [notices]);
  assert.equal(first.next, `0.${BASE + 20 * SECOND}.${notices}`);
  const second = (await c.get(`/api/categories/4?limit=1&cursor=${encodeURIComponent(first.next)}`)).json().conversations;
  assert.deepEqual([second.items.map((one) => one.id), second.next], [[room], null]);
  // Its messages: those of the conversations in it, newest first, each with its conversation.
  const messages = await c.get('/api/categories/4/messages');
  assert.equal(messages.statusCode, 200);
  assert.equal(messages.headers['cache-control'], 'no-store');
  assert.deepEqual(Object.keys(messages.json()).sort(), ['items', 'next']);
  assert.deepEqual(
    messages.json().items.map((item) => [item.message.id, item.conversation.id, item.conversation.title]),
    [
      [ids.noticesLate, notices, 'Notices'],
      [ids.roomEarly, room, 'Room'],
    ],
  );
  assert.equal(messages.json().next, null);
  const part = (await c.get('/api/categories/4/messages?limit=1')).json();
  assert.deepEqual([part.items.map((item) => item.message.id), part.next], [[ids.noticesLate], `${BASE + 20 * SECOND}.${ids.noticesLate}`]);
  const rest = (await c.get(`/api/categories/4/messages?limit=1&cursor=${encodeURIComponent(part.next)}`)).json();
  assert.deepEqual([rest.items.map((item) => item.message.id), rest.next], [[ids.roomEarly], null]);
  // One with nothing in it.
  assert.deepEqual((await c.get('/api/categories/5')).json().conversations, { items: [], next: null });
  assert.deepEqual((await c.get('/api/categories/5/messages')).json(), { items: [], next: null });
  // Not there.
  for (const address of ['/api/categories/9999', '/api/categories/9999/messages']) {
    const answer = await c.get(address);
    assert.equal(answer.statusCode, 404, address);
    assert.deepEqual(answer.json(), notFound, address);
  }
  // Not what the addresses take.
  for (const address of [
    '/api/categories/0',
    '/api/categories/x',
    '/api/categories/4?limit=101',
    '/api/categories/4?limit=0',
    '/api/categories/4?cursor=nonsense',
    '/api/categories/4?channel=wecom',
    '/api/categories/4/messages?limit=0',
    '/api/categories/4/messages?cursor=nonsense',
    '/api/categories/4/messages?categoryId=4',
  ]) {
    const answer = await c.get(address);
    assert.equal(answer.statusCode, 400, address);
    assert.deepEqual(answer.json(), invalid, address);
  }
});
