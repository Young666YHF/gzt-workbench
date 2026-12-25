import test from 'node:test';
import assert from 'node:assert/strict';
import { backTo, cameFrom, queryString, readHash, toHash, withoutLead } from '../../web/src/lib/hashState.ts';

test('the hash holds what is set and reads it back', () => {
  assert.equal(toHash({ view: 'all', newOnly: true, starred: false, channel: '', since: undefined, limit: 0 }), '#view=all&newOnly=1&limit=0');
  assert.deepEqual(readHash('#view=all&newOnly=1&channel=wecom'), { view: 'all', newOnly: '1', channel: 'wecom' });
  assert.deepEqual(readHash(''), {});
  assert.deepEqual(readHash('#q=a%20b&x=1&x=2'), { q: 'a b', x: '2' });
  // Nothing to write: no hash at all, not a bare one.
  assert.equal(toHash({ a: false, b: '', c: null, d: undefined }), '');
  // A value that carries the signs of the trade is written whole.
  assert.equal(readHash(toHash({ q: 'a&b=c d', cursor: '0.17.5' })).q, 'a&b=c d');
  // A value that holds an = of its own: written by hand, the piece is cut at its first =.
  assert.deepEqual(readHash('#q=a%3Db'), { q: 'a=b' });
  assert.deepEqual(readHash('#q=a=b'), { q: 'a=b' });
  // Written by hand, not by `toHash`: a value that is not URI-encoded is left out, and so is a piece with nothing after its `=`; the rest is read.
  assert.deepEqual(readHash('#around=50%'), {});
  assert.deepEqual(readHash('#%ZZ=1'), {});
  assert.deepEqual(readHash('#view=all&bare'), { view: 'all' });
  // …or nothing before it.
  assert.deepEqual(readHash('#=5&view=all'), { view: 'all' });
  assert.deepEqual(readHash('#view=all&around=50%&time=year'), { view: 'all', time: 'year' });
});

test('a query string is built by the same rules, without the hash', () => {
  assert.equal(queryString({ channel: 'wecom', limit: 50, cursor: '0.1700.5', atMe: 1 }), '?channel=wecom&limit=50&cursor=0.1700.5&atMe=1');
  assert.equal(queryString({}), '');
});

test("the way back from a conversation leads to the page it was led from, when that is one of the pages of the workbench; otherwise to the inbox as it was asked", () => {
  // From a person or a category: that page. From the search: that page with its order, its time and its filters (the words are kept by the page itself, not by the address).
  assert.equal(backTo({ around: '77', from: '/people/5' }), '/people/5');
  assert.equal(backTo({ around: '77', from: '/topics' }), '/topics');
  assert.equal(backTo({ around: '77', from: '/topics/3' }), '/topics/3');
  // Numbers are as long as they are: most people and categories have more than one digit.
  assert.equal(backTo({ around: '77', from: '/people/9953' }), '/people/9953');
  assert.equal(backTo({ around: '77', from: '/topics/104076' }), '/topics/104076');
  assert.equal(backTo({ around: '77', from: '/search', sort: 'rank', time: 'all', newOnly: '1' }), '/search#sort=rank&time=all&newOnly=1');
  assert.equal(backTo({ around: '77', from: '/search' }), '/search');
  // From the board (a message of a day of its calendar led to it, 2026-12-22): the board itself, with nothing of the conversation's own.
  assert.equal(cameFrom({ from: '/' }), '/');
  assert.equal(backTo({ around: '77', from: '/' }), '/');
  assert.equal(backTo({ around: '77', from: '/', day: '2026-12-17' }), '/');
  // Another address of the workbench that is not one of these pages still leads back to the inbox.
  assert.equal(cameFrom({ from: '/system' }), null);
  assert.equal(backTo({ around: '77', from: '/todos' }), '/inbox');
  // Not one of them, or written to lead elsewhere: the inbox, with its view and filters.
  assert.equal(backTo({ around: '77' }), '/inbox');
  assert.equal(backTo({ around: '77', view: 'all', time: 'all' }), '/inbox#view=all&time=all');
  assert.equal(backTo({ around: '77', state: 'unread', from: '/system' }), '/inbox#state=unread');
  for (const bad of ['https://elsewhere.example/', '//elsewhere.example', '/people/5/../../system', '/search/5', '/search?q=x', '/system', '/people/', '/topics/abc', 'javascript:alert(1)']) {
    assert.equal(backTo({ around: '77', from: bad }), '/inbox', bad);
  }
});

test('the message led to, and the page it was led from, are left out of an address that opens another conversation or goes back to the list', () => {
  assert.equal(withoutLead('#view=all&around=99&time=all'), '#view=all&time=all');
  assert.equal(withoutLead('#around=99'), '');
  assert.equal(withoutLead(''), '');
  assert.equal(withoutLead('#view=conversations'), '#view=conversations');
  // A conversation opened from the search (or a person's, a category's page) and then another one opened from the list beside it: that one was led from the list, and its way back leads to the list.
  assert.equal(withoutLead('#sort=rank&from=%2Fsearch&around=99'), '#sort=rank');
  assert.equal(withoutLead('#from=%2Fpeople%2F5'), '');
});

test('whether a conversation was led from one of the pages of the workbench is told apart from its address', () => {
  assert.equal(cameFrom({ around: '77', from: '/search' }), '/search');
  assert.equal(cameFrom({ around: '77', from: '/people/5' }), '/people/5');
  assert.equal(cameFrom({ around: '77' }), null);
  assert.equal(cameFrom({ around: '77', from: '/inbox' }), null);
  assert.equal(cameFrom({ around: '77', from: '/c/5' }), null);
});
