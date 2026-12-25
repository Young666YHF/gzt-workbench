import test from 'node:test';
import assert from 'node:assert/strict';
import { MOST_ON_A_PAGE, MOST_PAGES, firstPageOutstanding, initialPager, pagerReducer, wholeList } from '../../web/src/lib/pager.ts';
import { MOST_LIMIT } from '../../src/server/read/paging.js';

const key = (item) => String(item.id);

test('the first page is outstanding until a page is on screen, and again while the first page is read again with nothing to show', () => {
  // A list that was never read: its place is kept by the grey bars.
  assert.equal(firstPageOutstanding(initialPager()), true);
  const asking = pagerReducer(initialPager(), { type: 'start', from: 'first' }, key);
  assert.equal(firstPageOutstanding(asking), true);
  // A first page that did not come is an error with a way to try again, not a list still loading.
  const failed = pagerReducer(asking, { type: 'failed' }, key);
  assert.equal(firstPageOutstanding(failed), false);
  // Trying again, nothing is on screen while the page is on its way: it must not read as "there are none" meanwhile.
  assert.equal(firstPageOutstanding(pagerReducer(failed, { type: 'start', from: 'first' }, key)), true);
  const full = pagerReducer(asking, { type: 'page', items: [{ id: 1 }], next: 'c1' }, key);
  // With rows on screen, a reading on its way leaves them there, and so does a page being appended.
  assert.equal(firstPageOutstanding(pagerReducer(full, { type: 'start', from: 'first' }, key)), false);
  assert.equal(firstPageOutstanding(pagerReducer(full, { type: 'start', from: 'next' }, key)), false);
  // A list that is empty, and read again (another filter chosen, or a message came): it is being read, and does not go on saying that there is nothing.
  const empty = pagerReducer(asking, { type: 'page', items: [], next: null }, key);
  assert.equal(firstPageOutstanding(pagerReducer(empty, { type: 'start', from: 'first' }, key)), true);
});

test('pages are appended, and nothing comes in twice', () => {
  let state = initialPager();
  state = pagerReducer(state, { type: 'start', from: 'first' }, key);
  assert.deepEqual([state.loading, state.items, state.loaded], [true, [], false]);
  state = pagerReducer(state, { type: 'page', items: [{ id: 1 }, { id: 2 }], next: 'c1' }, key);
  state = pagerReducer(state, { type: 'start', from: 'next' }, key);
  assert.deepEqual([state.loading, state.next], [true, 'c1']);
  state = pagerReducer(state, { type: 'page', items: [{ id: 2 }, { id: 3 }], next: null }, key);
  assert.deepEqual([state.items.map((one) => one.id), state.next, state.loading, state.failed, state.loaded], [[1, 2, 3], null, false, false, true]);
});

test('a page that does not arrive keeps what is on screen and says so', () => {
  const before = pagerReducer(initialPager(), { type: 'page', items: [{ id: 1 }], next: 'c1' }, key);
  const after = pagerReducer(pagerReducer(before, { type: 'start', from: 'next' }, key), { type: 'failed' }, key);
  assert.deepEqual([after.items, after.next, after.failed, after.loading, after.loaded], [[{ id: 1 }], 'c1', true, false, true]);
  // Asking again clears the failure, until this one fails too.
  assert.equal(pagerReducer(after, { type: 'start', from: 'next' }, key).failed, false);
  // A first page that does not arrive is an empty list that says so, not a list still loading.
  const nothing = pagerReducer(pagerReducer(initialPager(), { type: 'start', from: 'first' }, key), { type: 'failed' }, key);
  assert.deepEqual([nothing.items, nothing.failed, nothing.loaded], [[], true, true]);
});

test('starting again replaces the list with the new page', () => {
  const before = pagerReducer(initialPager(), { type: 'page', items: [{ id: 1 }], next: 'c1' }, key);
  const after = pagerReducer(pagerReducer(before, { type: 'start', from: 'first' }, key), { type: 'page', items: [{ id: 9 }], next: null }, key);
  assert.deepEqual([after.items, after.next], [[{ id: 9 }], null]);
  // Until it arrives, what was on screen stays there, with the cursor it had.
  const waiting = pagerReducer(before, { type: 'start', from: 'first' }, key);
  assert.deepEqual([waiting.items, waiting.next, waiting.loading], [[{ id: 1 }], 'c1', true]);
});

test('one row is changed in place, by its key', () => {
  const before = pagerReducer(initialPager(), { type: 'page', items: [{ id: 1, newCount: 3 }, { id: 2, newCount: 5 }], next: null }, key);
  assert.deepEqual(pagerReducer(before, { type: 'patch', key: '1', change: { newCount: 0 } }, key).items, [{ id: 1, newCount: 0 }, { id: 2, newCount: 5 }]);
  assert.equal(pagerReducer(before, { type: 'patch', key: 'nope', change: { newCount: 0 } }, key).items, before.items);
});

test('a whole list is read from its first page to its last, by the cursor the page before hands back', async () => {
  const first = '/api/todos?due=today&limit=100';
  const second = `${first}&cursor=0.1796781600000.2`;
  const third = `${first}&cursor=1.1796712800000.9`;
  const pages = new Map([
    [first, { items: [{ id: 1 }, { id: 2 }], next: '0.1796781600000.2' }],
    [second, { items: [{ id: 3 }], next: '1.1796712800000.9' }],
    [third, { items: [{ id: 4 }], next: null }],
  ]);
  const asked = [];
  const items = await wholeList('/api/todos?due=today', async (path) => {
    asked.push(path);
    return pages.get(path);
  });
  assert.deepEqual(items.map((one) => one.id), [1, 2, 3, 4], 'the whole list, in the order of its pages');
  assert.deepEqual(asked, [first, second, third], 'the most on a page that the workbench gives, and each page after the first by the cursor of the one before');
  // An address without a question of its own gets one.
  await wholeList('/api/todos', async (path) => {
    asked.push(path);
    return { items: [], next: null };
  });
  assert.equal(asked.at(-1), '/api/todos?limit=100');
});

test('a list of one page is asked for once, and an empty one is an empty list', async () => {
  let asks = 0;
  const read = async () => {
    asks += 1;
    return { items: [], next: null };
  };
  assert.deepEqual(await wholeList('/api/todos?due=week', read), []);
  assert.equal(asks, 1);
});

test('a cursor handed back unchanged is where the reading stops: a list that cannot end is not asked forever', async () => {
  let asks = 0;
  const items = await wholeList('/api/todos', async () => {
    asks += 1;
    return { items: [{ id: asks }], next: 'the same cursor' };
  });
  assert.deepEqual([items.map((one) => one.id), asks], [[1, 2], 2], 'the page that came by the repeated cursor is kept, and nothing is asked after it');
});

test('a page that does not come fails the whole reading: half a list is never shown as the whole', async () => {
  let asks = 0;
  const read = async () => {
    asks += 1;
    if (asks === 1) return { items: [{ id: 1 }], next: 'c1' };
    throw new Error('offline');
  };
  await assert.rejects(wholeList('/api/todos', read), /offline/);
});

test('a cursor that comes round again is where the reading stops, after several pages as after one', async () => {
  const nextOf = ['c1', 'c2', 'c1'];
  let asks = 0;
  const items = await wholeList('/api/todos', async () => {
    asks += 1;
    return { items: [{ id: asks }], next: nextOf[asks - 1] };
  });
  assert.deepEqual([items.map((one) => one.id), asks], [[1, 2, 3], 3], 'the page that came by the repeated cursor is kept, and nothing is asked after it');
});

test('a list that never says where it ends fails the reading, rather than being followed without end', async () => {
  // Not something this workbench answers; a list read whole is shown whole or not at all, never as far as it got.
  let asks = 0;
  await assert.rejects(
    wholeList('/api/todos', async () => {
      asks += 1;
      return { items: [{ id: asks }], next: `c${asks}` };
    }),
    /no end/,
  );
  assert.equal(asks, MOST_PAGES, 'asked no further than the most pages');
});

test('an address that carries a limit of its own is refused before anything is asked', async () => {
  // Two limits in one address are an invalid request (400); the one who writes the address is told at once instead.
  let asks = 0;
  await assert.rejects(
    wholeList('/api/todos?limit=5', async () => {
      asks += 1;
      return { items: [], next: null };
    }),
    /limit/,
  );
  assert.equal(asks, 0);
});

test('the most on a page that the pages ask for is the most the workbench gives', () => {
  // Lower the one without the other and every whole list is answered 400.
  assert.equal(MOST_ON_A_PAGE, MOST_LIMIT);
});
