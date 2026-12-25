import test from 'node:test';
import assert from 'node:assert/strict';
import { ASK_AGAIN_MS, createEventStream } from '../../web/src/lib/eventStream.ts';

/** A stand-in for EventSource: it notes the listeners by event, and the test makes it speak. */
class FakeSource {
  static made = [];
  constructor(url) {
    this.url = url;
    this.listeners = {};
    this.closed = false;
    // As EventSource's own: 0 while it connects, 1 open, 2 given up for good.
    this.readyState = 0;
    FakeSource.made.push(this);
  }
  addEventListener(name, handler) {
    (this.listeners[name] ??= []).push(handler);
  }
  removeEventListener(name, handler) {
    this.listeners[name] = (this.listeners[name] ?? []).filter((one) => one !== handler);
  }
  close() {
    this.closed = true;
  }
  /** One frame, as the browser hands it over. */
  fire(name, data) {
    for (const handler of [...(this.listeners[name] ?? [])]) handler({ data });
  }
}

test('a frame reaches those who asked for its event, parsed; a frame that is not JSON reaches nobody', () => {
  FakeSource.made = [];
  const stream = createEventStream('/api/events', FakeSource);
  const got = [];
  const source = FakeSource.made[0];
  assert.equal(source.url, '/api/events');
  stream.on('message.new', (data) => got.push(['a', data]));
  const off = stream.on('message.new', (data) => got.push(['b', data]));
  stream.on('sync.status', (data) => got.push(['s', data]));
  source.fire('message.new', '{"added":3}');
  source.fire('message.new', 'not json');
  source.fire('sync.status', '{"status":"ok"}');
  // An event nobody asked for is not listened for at all (besides the source's own two, for the stream being up and gone).
  assert.deepEqual(Object.keys(source.listeners).sort(), ['error', 'message.new', 'open', 'sync.status']);
  off();
  source.fire('message.new', '{"added":4}');
  assert.deepEqual(got, [
    ['a', { added: 3 }],
    ['b', { added: 3 }],
    ['s', { status: 'ok' }],
    ['a', { added: 4 }],
  ]);
  stream.close();
  source.fire('message.new', '{"added":5}');
  assert.deepEqual([got.length, source.closed, source.listeners['message.new'], source.listeners['sync.status']], [4, true, [], []]);
  // Asking after the stream is closed asks for nothing.
  assert.doesNotThrow(() => stream.on('message.new', () => got.push(['late'])));
  source.fire('message.new', '{"added":6}');
  assert.equal(got.length, 4);
});

test('a listener that throws does not keep the others from hearing the frame', () => {
  FakeSource.made = [];
  const stream = createEventStream('/api/events', FakeSource);
  const heard = [];
  stream.on('message.new', () => {
    throw new Error('a page that is gone');
  });
  stream.on('message.new', (data) => heard.push(data));
  assert.doesNotThrow(() => FakeSource.made[0].fire('message.new', '{"added":1}'));
  assert.deepEqual(heard, [{ added: 1 }]);
  stream.close();
});

test('a stream that cannot be opened is no crash', () => {
  const stream = createEventStream('/api/events', class {
    constructor() {
      throw new Error('no streams here');
    }
  });
  const heard = [];
  assert.doesNotThrow(() => stream.on('message.new', (data) => heard.push(data)));
  assert.equal(heard.length, 0);
  assert.doesNotThrow(() => stream.close());
});

test('a stream that comes back tells those who wait for that; its first opening is no news', () => {
  FakeSource.made = [];
  const stream = createEventStream('/api/events', FakeSource);
  const back = [];
  stream.on('stream.open', (data) => back.push(data));
  // It is the source's own "open" that is listened for, under the name the pages know; the first time it says so, a page has read what it needs already.
  FakeSource.made[0].fire('open', '');
  assert.deepEqual(back, []);
  FakeSource.made[0].fire('open', '');
  assert.deepEqual(back, []);
  // It drops: that is no coming back either.
  FakeSource.made[0].fire('error', undefined);
  assert.deepEqual(back, []);
  FakeSource.made[0].fire('open', '');
  assert.deepEqual(back, [{}]);
  // Said once for each coming back, and not again for an "open" that follows no drop.
  FakeSource.made[0].fire('open', '');
  assert.deepEqual(back, [{}]);
  FakeSource.made[0].fire('error', undefined);
  FakeSource.made[0].fire('open', '');
  assert.deepEqual(back, [{}, {}]);
  assert.deepEqual(Object.keys(FakeSource.made[0].listeners).sort(), ['error', 'open']);
  stream.close();
  assert.deepEqual([FakeSource.made[0].listeners.open, FakeSource.made[0].listeners.error], [[], []]);
});

test('one who stopped waiting for the stream to come back is not told, and closing tells nobody after', () => {
  FakeSource.made = [];
  const stream = createEventStream('/api/events', FakeSource);
  const back = [];
  const off = stream.on('stream.open', (data) => back.push(data));
  off();
  FakeSource.made[0].fire('error', undefined);
  FakeSource.made[0].fire('open', '');
  assert.deepEqual(back, []);
  stream.on('stream.open', (data) => back.push(data));
  stream.close();
  FakeSource.made[0].fire('error', undefined);
  FakeSource.made[0].fire('open', '');
  assert.deepEqual(back, []);
  // Asking after the stream is closed asks for nothing.
  stream.on('stream.open', (data) => back.push('late'));
  assert.deepEqual(back, []);
});

test('a stream the workbench refused is asked for again after a while, and is heard as the first was', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  FakeSource.made = [];
  const stream = createEventStream('/api/events', FakeSource);
  const got = [];
  const back = [];
  stream.on('message.new', (data) => got.push(data));
  stream.on('stream.open', (data) => back.push(data));
  // The workbench has eight streams and none to spare (a ninth tab): the browser gives this source up for good.
  const first = FakeSource.made[0];
  first.readyState = 2;
  first.fire('error', undefined);
  assert.equal(FakeSource.made.length, 1);
  t.mock.timers.tick(ASK_AGAIN_MS - 1);
  assert.equal(FakeSource.made.length, 1);
  t.mock.timers.tick(1);
  assert.equal(FakeSource.made.length, 2);
  assert.deepEqual([first.closed, first.url, FakeSource.made[1].url], [true, '/api/events', '/api/events']);
  // The source asked for again is listened to as the first was, and its opening is the stream's coming back.
  const second = FakeSource.made[1];
  assert.deepEqual(Object.keys(second.listeners).sort(), ['error', 'message.new', 'open']);
  assert.deepEqual(back, []);
  second.fire('open', '');
  assert.deepEqual(back, [{}]);
  second.fire('message.new', '{"added":3}');
  assert.deepEqual(got, [{ added: 3 }]);
  // Said once for that coming back.
  second.fire('open', '');
  assert.deepEqual(back, [{}]);
  stream.close();
});

test('a drop is left to the browser, which tries the stream again by itself; a refusal waiting to be asked again ends with the stream', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  FakeSource.made = [];
  const stream = createEventStream('/api/events', FakeSource);
  const first = FakeSource.made[0];
  first.fire('error', undefined);
  t.mock.timers.tick(ASK_AGAIN_MS * 3);
  assert.equal(FakeSource.made.length, 1);
  // Refused: it would be asked for again in a while, but the page that listened is gone before.
  first.readyState = 2;
  first.fire('error', undefined);
  stream.close();
  t.mock.timers.tick(ASK_AGAIN_MS * 3);
  assert.deepEqual([FakeSource.made.length, first.closed], [1, true]);
});

test('a stream refused again is asked for again, as often as it is refused, and never twice at once', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  FakeSource.made = [];
  const stream = createEventStream('/api/events', FakeSource);
  const back = [];
  stream.on('stream.open', (data) => back.push(data));
  // The half minute itself: long enough for a tab that holds a stream to be closed, short enough for the page to follow what comes before long.
  assert.ok(ASK_AGAIN_MS >= 15000 && ASK_AGAIN_MS <= 60000, String(ASK_AGAIN_MS));
  // Refused. The browser says so once; should it say so twice, one ask is waited for all the same.
  const first = FakeSource.made[0];
  first.readyState = 2;
  first.fire('error', undefined);
  first.fire('error', undefined);
  t.mock.timers.tick(ASK_AGAIN_MS);
  assert.equal(FakeSource.made.length, 2);
  // A ninth tab is usually the ninth half a minute later too: refused again, and asked for again after as long again.
  const second = FakeSource.made[1];
  second.readyState = 2;
  second.fire('error', undefined);
  t.mock.timers.tick(ASK_AGAIN_MS - 1);
  assert.equal(FakeSource.made.length, 2);
  t.mock.timers.tick(1);
  assert.deepEqual([FakeSource.made.length, second.closed], [3, true]);
  // The third is let in: the stream has come back, said once.
  FakeSource.made[2].fire('open', '');
  FakeSource.made[2].fire('open', '');
  assert.deepEqual(back, [{}]);
  stream.close();
});
