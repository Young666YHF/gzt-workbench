import test from 'node:test';
import assert from 'node:assert/strict';
import { categoryDetail, categoryMessages, CategoryError, createCategory, deleteCategory, listCategories, patchCategory } from '../../src/server/read/categories.js';
import { createFileCheck } from '../../src/server/read/files.js';
import { makeSeeder } from '../helpers/seed.js';
import { fixture, migrated } from '../helpers.js';

const BASE = 1796300000000;
const SECOND = 1000;
const FILES = fixture('attach/categories');
const hasFile = createFileCheck({ roots: [FILES] });
const plain = (value) => JSON.parse(JSON.stringify(value));
/** What a category refuses: its code, and nothing else said. */
const code = (expected) => (err) => err instanceof CategoryError && err.code === expected;

/** Three conversations, two of them in one category and one in another, with messages in each. */
function world() {
  const db = migrated();
  const s = makeSeeder(db);
  const bob = s.person('Bob');
  const me = s.person('Me', { self: true });
  const room = s.conversation({ title: 'Room', type: 'group', categoryId: 4, lastMsgAt: BASE + 1 * SECOND });
  const chat = s.conversation({ title: 'Bob', type: 'single', peer: bob, categoryId: 4, lastMsgAt: BASE + 30 * SECOND });
  const other = s.conversation({ title: 'Other', type: 'group', categoryId: 2, lastMsgAt: BASE + 20 * SECOND });
  const ids = {
    roomEarly: s.message(room, { text: 'first', from: bob, at: BASE + 1 * SECOND }),
    chatEarly: s.message(chat, { text: 'second', from: bob, at: BASE + 2 * SECOND }),
    otherMid: s.message(other, { text: 'elsewhere', from: me, at: BASE + 20 * SECOND }),
    chatLate: s.message(chat, { text: 'third', from: me, at: BASE + 30 * SECOND }),
  };
  // The sync has read the archive up to the last of them.
  s.state({ lastId: 4 });
  return { db, s, bob, me, room, chat, other, ids };
}

test('the categories the workbench comes with are all there, in their order, each with how many conversations are in it', (t) => {
  const { db } = world();
  t.after(() => db.close());
  const page = listCategories(db);
  assert.deepEqual(
    page.map((one) => one.id),
    [1, 2, 3, 4, 5, 6, 7],
  );
  assert.deepEqual(
    page.map((one) => [one.name, one.color, one.builtin, one.conversations]),
    [
      ['上级与本部通知', '', 1, 0],
      ['需我办理', '', 1, 1],
      ['会议与培训', '', 1, 0],
      ['安全生产', '', 1, 2],
      ['报表与数据', '', 1, 0],
      ['人事与行政', '', 1, 0],
      ['日常沟通', '', 1, 0],
    ],
  );
  assert.deepEqual(Object.keys(page[0]).sort(), ['builtin', 'color', 'conversations', 'id', 'name']);
});

test('a category of the owner is added at the end with the name and the colour given; a name that is taken is refused and nothing is added', (t) => {
  const { db, room } = world();
  t.after(() => db.close());
  const made = createCategory(db, { name: '值班', color: '#112233' });
  assert.deepEqual(plain(made), { id: 8, name: '值班', color: '#112233', builtin: 0, conversations: 0 });
  assert.equal(listCategories(db).at(-1).id, 8, 'after the seven the workbench came with');
  const noColour = createCategory(db, { name: '报表' });
  assert.deepEqual(plain(noColour), { id: 9, name: '报表', color: '', builtin: 0, conversations: 0 });
  // It counts the conversations put in it, and the one it was taken from counts one fewer.
  db.prepare('UPDATE conversations SET category_id = 8 WHERE id = ?').run(room);
  const byId = (id) => listCategories(db).find((one) => one.id === id).conversations;
  assert.deepEqual([byId(8), byId(4)], [1, 1]);
  // A name that is taken, by a category of the owner or by one the workbench came with.
  for (const name of ['值班', '需我办理']) assert.throws(() => createCategory(db, { name }), code('duplicate name'));
  assert.equal(listCategories(db).length, 9, 'nothing was added by what was refused');
});

test('a category is renamed and recoloured, one the workbench came with as much as one of the owner; a name another has is refused, its own is not', (t) => {
  const { db } = world();
  t.after(() => db.close());
  const mine = createCategory(db, { name: '值班', color: '#112233' });
  // Only what is named is changed.
  const renamed = patchCategory(db, mine.id, { name: '值班表' });
  assert.deepEqual([renamed.id, renamed.name, renamed.color, renamed.builtin], [mine.id, '值班表', '#112233', 0]);
  const recoloured = patchCategory(db, mine.id, { color: '' });
  assert.deepEqual([recoloured.name, recoloured.color], ['值班表', '']);
  // The owner may change the ones the workbench came with, and they stay what they are.
  const builtin = patchCategory(db, 1, { name: '上级通知', color: '#aBcDeF' });
  assert.deepEqual([builtin.id, builtin.name, builtin.color, builtin.builtin], [1, '上级通知', '#aBcDeF', 1]);
  // A name another category has is refused, whichever of the two asks; a category's own name is not another's.
  assert.throws(() => patchCategory(db, mine.id, { name: '上级通知' }), code('duplicate name'));
  assert.throws(() => patchCategory(db, 1, { name: '值班表' }), code('duplicate name'));
  assert.equal(patchCategory(db, mine.id, { name: '值班表' }).name, '值班表');
  assert.equal(listCategories(db).find((one) => one.id === 1).name, '上级通知', 'what was refused changed nothing');
  assert.equal(patchCategory(db, 9999, { name: 'nowhere' }), null);
  assert.equal(patchCategory(db, 9999, { name: '上级通知' }), null, 'that there is no such category is said before anything of the name');
});

test('a category the workbench came with is not deleted; one of the owner is, and the conversations in it are left without a category', (t) => {
  const { db, room, chat, other } = world();
  t.after(() => db.close());
  assert.throws(() => deleteCategory(db, 1), code('builtin'));
  assert.equal(listCategories(db).length, 7);
  const mine = createCategory(db, { name: '值班' });
  db.prepare('UPDATE conversations SET category_id = ? WHERE id = ?').run(mine.id, room);
  assert.equal(deleteCategory(db, mine.id), true);
  const categoryOf = (id) => db.prepare('SELECT category_id FROM conversations WHERE id = ?').get(id).category_id;
  assert.equal(categoryOf(room), null, 'the conversation that was in it has no category now');
  assert.deepEqual([categoryOf(chat), categoryOf(other)], [4, 2], 'and the others keep theirs');
  assert.equal(listCategories(db).some((one) => one.id === mine.id), false);
  // It is gone: not found from now on, and its name may be taken again.
  assert.equal(deleteCategory(db, mine.id), null);
  assert.equal(patchCategory(db, mine.id, { name: 'again' }), null);
  assert.equal(categoryDetail(db, mine.id), null);
  assert.equal(categoryMessages(db, mine.id, { hasFile }), null);
  const again = createCategory(db, { name: '值班' });
  assert.equal(again.name, '值班');
  // A category of the owner's that never had a conversation is deleted just the same.
  assert.equal(deleteCategory(db, again.id), true);
  assert.equal(listCategories(db).length, 7);
});

test('the detail of a category is the category with the conversations in it, a page at a time by the cursor of the list of conversations', (t) => {
  const { db, room, chat, other } = world();
  t.after(() => db.close());
  const detail = categoryDetail(db, 4);
  assert.deepEqual(Object.keys(detail).sort(), ['category', 'conversations']);
  assert.deepEqual(plain(detail.category), { id: 4, name: '安全生产', color: '', builtin: 1, conversations: 2 });
  // By the time of their last message, newest first, as the list of conversations has them.
  assert.deepEqual(detail.conversations.items.map((one) => one.id), [chat, room]);
  assert.equal(detail.conversations.next, null);
  const first = categoryDetail(db, 4, { limit: 1 }).conversations;
  assert.deepEqual(first.items.map((one) => one.id), [chat]);
  assert.equal(first.next, `0.${BASE + 30 * SECOND}.${chat}`);
  const second = categoryDetail(db, 4, { limit: 1, cursor: first.next }).conversations;
  assert.deepEqual(second.items.map((one) => one.id), [room]);
  assert.equal(second.next, null);
  // One with nothing in it: itself, and no conversations.
  assert.deepEqual(plain(categoryDetail(db, 5).conversations), { items: [], next: null });
  assert.equal(categoryDetail(db, 9999), null);
  assert.throws(() => categoryDetail(db, 4, { cursor: 'nonsense' }), /cursor/);
  assert.equal(categoryDetail(db, 2).conversations.items[0].id, other);
});

test('the messages of a category are those of the conversations in it, newest first, each with its conversation, page after page', (t) => {
  const { db, room, chat, ids } = world();
  t.after(() => db.close());
  const page = categoryMessages(db, 4, { hasFile });
  assert.deepEqual(Object.keys(page).sort(), ['items', 'next']);
  assert.deepEqual(
    page.items.map((one) => [one.message.id, one.message.text, one.conversation.id, one.conversation.title]),
    [
      [ids.chatLate, 'third', chat, 'Bob'],
      [ids.chatEarly, 'second', chat, 'Bob'],
      [ids.roomEarly, 'first', room, 'Room'],
    ],
  );
  assert.equal(page.next, null);
  assert.deepEqual(Object.keys(page.items[0].conversation).sort(), ['channel', 'id', 'title', 'type']);
  // Page after page, from where the last one ended.
  const first = categoryMessages(db, 4, { limit: 2, hasFile });
  assert.deepEqual(first.items.map((one) => one.message.id), [ids.chatLate, ids.chatEarly]);
  assert.equal(first.next, `${BASE + 2 * SECOND}.${ids.chatEarly}`);
  const second = categoryMessages(db, 4, { limit: 2, cursor: first.next, hasFile });
  assert.deepEqual(second.items.map((one) => one.message.id), [ids.roomEarly]);
  assert.equal(second.next, null);
  // Another category has what its own conversations hold, and one with nothing in it has none.
  assert.deepEqual(categoryMessages(db, 2, { hasFile }).items.map((one) => one.message.id), [ids.otherMid]);
  assert.deepEqual(categoryMessages(db, 5, { hasFile }), { items: [], next: null });
  assert.equal(categoryMessages(db, 9999, { hasFile }), null);
  assert.throws(() => categoryMessages(db, 4, { cursor: 'nonsense', hasFile }), /cursor/);
});

test('deleting a category is one step: when the category cannot go, its conversations keep it', (t) => {
  const { db, room } = world();
  t.after(() => db.close());
  const mine = createCategory(db, { name: '值班' });
  db.prepare('UPDATE conversations SET category_id = ? WHERE id = ?').run(mine.id, room);
  // Something stops the category from going.
  db.exec("CREATE TRIGGER keep_category BEFORE DELETE ON categories FOR EACH ROW WHEN OLD.id > 7 BEGIN SELECT RAISE (ABORT, 'kept'); END");
  assert.throws(() => deleteCategory(db, mine.id), /kept/);
  assert.equal(db.prepare('SELECT category_id FROM conversations WHERE id = ?').get(room).category_id, mine.id, 'the conversation is still in it');
  assert.equal(listCategories(db).length, 8);
});
