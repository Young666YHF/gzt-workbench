import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationsPath, dayOfHash, FEED_FLAGS, feedPath, fromHash, peoplePath, searchBody, TIMES, typeWord } from '../../web/src/lib/filters.ts';
import { dayKey } from '../../web/src/lib/board.ts';

const DAY = 86400000;

test('a path is built in the order of the definition, with a flag only when it is on', () => {
  assert.equal(feedPath({ newOnly: true, starred: false, with: 'attach', convType: 'group' }, {}), '/api/feed?newOnly=1&convType=group&with=attach');
  assert.equal(feedPath({}, { limit: 50, cursor: '0.1700.5' }), '/api/feed?limit=50&cursor=0.1700.5');
  assert.equal(conversationsPath({ state: 'unread', categoryId: 2 }, { limit: 6 }), '/api/conversations?state=unread&categoryId=2&limit=6');
  // Every flag in its turn, and the rest of the filters in theirs.
  assert.equal(feedPath({ atMe: true, toMe: true, starred: true, senderId: 4, conversationId: 9, since: 1700000000000, until: 1700000001000 }, {}), '/api/feed?starred=1&atMe=1&toMe=1&conversationId=9&senderId=4&since=1700000000000&until=1700000001000');
});

test('what the addresses do not take is dropped before it is sent', () => {
  assert.equal(feedPath({ convType: 'kitchen', with: 'nope', categoryId: 0, atMe: '1', channel: 'telegraph', senderId: -3, since: 1.5 }, {}), '/api/feed');
  assert.equal(feedPath({ atMe: true, convType: 'single', with: 'image', channel: 'wecom', categoryId: 2 }, {}), '/api/feed?atMe=1&convType=single&with=image&channel=wecom&categoryId=2');
  assert.equal(conversationsPath({ state: 'everything', type: 'group' }, {}), '/api/conversations?type=group');
  assert.equal(conversationsPath({ state: 'unread', channel: 'telegraph', categoryId: 0 }, {}), '/api/conversations?state=unread');
});

test('a search goes in the body, with the filters beside the words', () => {
  assert.deepEqual(searchBody('安全 通知', { channel: 'wecom', newOnly: true, since: 1700000000000 }, { sort: 'rank', limit: 50 }), { q: '安全 通知', channel: 'wecom', since: 1700000000000, newOnly: 1, sort: 'rank', limit: 50 });
  assert.deepEqual(searchBody('  报表  ', {}, {}), { q: '报表' });
  assert.throws(() => searchBody('', {}, {}), RangeError);
  assert.throws(() => searchBody('   ', {}, {}), RangeError);
  // How a page is cut: from the fiftieth match on; the start of the list is not said.
  assert.deepEqual(searchBody('报表', {}, { limit: 50, offset: 50 }), { q: '报表', limit: 50, offset: 50 });
  assert.deepEqual(searchBody('报表', {}, { offset: 0 }), { q: '报表' });
  // Only what the address takes goes in, here too.
  assert.deepEqual(searchBody('报表', { with: 'nope', convType: 'single' }, { sort: 'nope' }), { q: '报表', convType: 'single' });
});

test('a bookmark is read back with only what its view takes', () => {
  assert.deepEqual(fromHash('all', { view: 'all', newOnly: '1', convType: 'single', since: '1700000000000', limit: '5' }), { newOnly: true, convType: 'single', since: 1700000000000 });
  assert.deepEqual(fromHash('conversations', { state: 'unread', with: 'attach' }), { state: 'unread' });
  assert.deepEqual(fromHash('mail', { newOnly: '1' }), {});
  // Not a choice, not a channel, not a whole number: nothing.
  assert.deepEqual(fromHash('all', { convType: 'kitchen', with: 'nope', channel: 'telegraph', categoryId: 'x', since: '1.5', until: '-2' }), {});
  // A flag is on only when it says 1; a state or a type that is not one of them is nothing.
  assert.deepEqual(fromHash('all', { newOnly: '0', starred: '1' }), { starred: true });
  assert.deepEqual(fromHash('conversations', { state: 'everything', type: 'kitchen', categoryId: 'x' }), {});
});

test('a kind of conversation is said in words, and what is not a kind is said as it came', () => {
  assert.equal(typeWord('group'), '群聊');
  assert.equal(typeWord('single'), '单聊');
  assert.equal(typeWord('app'), '应用通知');
  assert.equal(typeWord('other'), '其它');
  assert.equal(typeWord('mail'), 'mail');
});

test('looking for a person by a word is one address, with the word trimmed', () => {
  assert.equal(peoplePath({ q: '  王 ', limit: 50 }), '/api/people?q=%E7%8E%8B&limit=50');
  assert.equal(peoplePath({ limit: 50, cursor: '0.1700.9' }), '/api/people?limit=50&cursor=0.1700.9');
  assert.equal(peoplePath({ q: '   ' }), '/api/people');
});
test('the channel chosen goes into the address of both the conversations and the feed, and comes back from it', () => {
  for (const channel of ['wecom', 'qmx']) {
    assert.equal(conversationsPath({ channel }, {}), `/api/conversations?channel=${channel}`);
    assert.equal(feedPath({ channel }, {}), `/api/feed?channel=${channel}`);
    // And back out of the bookmark of the address, in either view.
    assert.deepEqual(fromHash('conversations', { channel }), { channel });
    assert.deepEqual(fromHash('all', { channel }), { channel });
  }
  // Among the other filters, in its place.
  assert.equal(conversationsPath({ state: 'unread', type: 'group', channel: 'qmx' }, {}), '/api/conversations?state=unread&type=group&channel=qmx');
  assert.equal(feedPath({ newOnly: true, with: 'image', channel: 'qmx', categoryId: 2 }, {}), '/api/feed?newOnly=1&with=image&channel=qmx&categoryId=2');
});
test('the mail is read like the other two: a filter may name it, from the address and to it', () => {
  assert.deepEqual(fromHash('all', { channel: 'mail' }), { channel: 'mail' });
  assert.deepEqual(fromHash('conversations', { channel: 'mail' }), { channel: 'mail' });
  assert.equal(feedPath({ channel: 'mail' }, {}), '/api/feed?channel=mail');
  assert.equal(conversationsPath({ channel: 'mail' }, {}), '/api/conversations?channel=mail');
  assert.deepEqual(searchBody('报表', { channel: 'mail' }, {}), { q: '报表', channel: 'mail' });
});

test('the feed may be asked to leave notices out, as the calendar of the board asks: read from the address, sent on, and off where it does not say 1', () => {
  assert.deepEqual(fromHash('all', { view: 'all', noNotices: '1' }), { noNotices: true });
  assert.deepEqual(fromHash('all', { view: 'all', noNotices: '0' }), {});
  assert.deepEqual(fromHash('all', { view: 'all', noNotices: 'true' }), {});
  assert.equal(feedPath({ noNotices: true, since: 1, until: 2 }), '/api/feed?noNotices=1&since=1&until=2');
  assert.equal(feedPath({ noNotices: false }), '/api/feed');
  // It is not one of the switches of the inbox's own row: the page offers it only where the address already holds it.
  assert.equal(FEED_FLAGS.some((one) => one.key === 'noNotices'), false);
  assert.deepEqual(searchBody('整改', { noNotices: true }, {}), { q: '整改', noNotices: 1 });
});

test('a day is read from the address only where it is a real one, written as the pages write it', () => {
  assert.equal(dayOfHash({ day: '2026-12-17' }), '2026-12-17');
  assert.equal(dayOfHash({ day: '2024-02-29' }), '2024-02-29');
  // A day that begins before the first moment the address takes (the moment naught) is real, but no moment of it can be asked for: it is dropped as a day that is not real is (found in review: the page said "that one day" and listed all time).
  assert.equal(dayOfHash({ day: dayKey(-DAY) }), null);
  assert.equal(dayOfHash({ day: dayKey(DAY) }), dayKey(DAY), 'the day after that one is the first that is taken');
  for (const one of ['2026-02-30', '2026-1-1', '20261101', '2026-12-17 ', '', 'abc', '2026-12-00']) assert.equal(dayOfHash({ day: one }), null, one);
  assert.equal(dayOfHash({}), null);
});

test('the times a list reaches back over are two: the search keeps them, and the inbox’s "one day" is not added to them', () => {
  assert.deepEqual(TIMES.map((one) => one.value), ['year', 'all']);
});
