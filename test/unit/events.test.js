import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createEventHub } from '../../src/server/events.js';

/** Timers a test fires by hand. */
function manualTimers() {
  let next = 0;
  const armed = new Map();
  return {
    setTimer(fn, ms) {
      next += 1;
      armed.set(next, { fn, ms });
      return next;
    },
    clearTimer(id) {
      armed.delete(id);
    },
    /** The one timer that is armed: its id and its milliseconds. */
    only() {
      if (armed.size !== 1) throw new Error(`${armed.size} timers are armed where one was expected`);
      const [id, timer] = [...armed][0];
      return { id, ms: timer.ms, fire: () => { armed.delete(id); timer.fn(); } };
    },
    count: () => armed.size,
  };
}

/**
 * A hub whose timers the test fires by hand. A real timer would hold the
 * test process open for as long as the hub has a stream.
 */
function kept(options = {}) {
  const timers = manualTimers();
  return { hub: createEventHub({ ...options, setTimer: timers.setTimer, clearTimer: timers.clearTimer }), timers };
}

/** A response as the hub writes to it. */
class Stream extends EventEmitter {
  constructor() {
    super();
    this.status = null;
    this.headers = {};
    this.written = '';
    this.writableEnded = false;
    this.destroyed = false;
    /** Set to make the next write fail, as it does when the connection is gone. */
    this.unwritable = false;
    this.endThrows = false;
  }

  writeHead(status, headers) {
    this.status = status;
    this.headers = { ...this.headers, ...headers };
  }

  write(piece) {
    if (this.unwritable) throw new Error('write after the connection was gone');
    this.written += piece;
    return true;
  }

  end() {
    if (this.endThrows) throw new Error('the connection is gone');
    this.writableEnded = true;
    // As the real one: the answer says it is closed once it is ended.
    this.emit('close');
  }

  destroy() {
    this.destroyed = true;
  }
}

const RETRY = 'retry: 3000\n';
const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const taken = (stream) => assert.ok(stream !== null, 'the stream is taken');

test('a stream is begun with the headers of a stream of events and is told to try again in three seconds; what is published comes to every stream as one frame', () => {
  const { hub } = kept();
  const a = new Stream();
  const b = new Stream();
  taken(hub.add(a));
  taken(hub.add(b));
  for (const stream of [a, b]) {
    assert.equal(stream.status, 200);
    assert.match(stream.headers['content-type'], /^text\/event-stream/);
    assert.equal(stream.headers['cache-control'], 'no-store');
    assert.equal(stream.written, RETRY);
  }
  assert.equal(hub.size(), 2);
  hub.publish('message.new', { channel: 'wecom', added: 3, conversationIds: [7, 8] });
  // Verbatim: the name on one line, the data as one line of JSON, and the empty line that ends the frame.
  const told = frame('message.new', { channel: 'wecom', added: 3, conversationIds: [7, 8] });
  assert.equal(told, 'event: message.new\ndata: {"channel":"wecom","added":3,"conversationIds":[7,8]}\n\n');
  assert.equal(a.written, RETRY + told);
  assert.equal(b.written, RETRY + told);
  hub.publish('sync.status', { channel: 'wecom', status: 'ok', lastError: '' });
  assert.ok(a.written.endsWith(frame('sync.status', { channel: 'wecom', status: 'ok', lastError: '' })));
  assert.equal(a.written, b.written);
});

test('a stream of its own is told what is for it alone, in the same form as what is published to every stream', () => {
  const { hub } = kept();
  const a = new Stream();
  const b = new Stream();
  const mine = hub.add(a);
  const other = hub.add(b);
  taken(mine);
  taken(other);
  // What a page is told when it connects is for that page, not for every page listening.
  mine.publish('sync.status', { channel: 'wecom', status: 'ok' });
  assert.equal(a.written, RETRY + frame('sync.status', { channel: 'wecom', status: 'ok' }));
  assert.equal(b.written, RETRY, 'the other stream is told nothing');
  // And what is published to every stream still comes to both.
  hub.publish('message.new', { channel: 'wecom', added: 1, conversationIds: [] });
  assert.ok(a.written.endsWith(frame('message.new', { channel: 'wecom', added: 1, conversationIds: [] })));
  assert.ok(b.written.endsWith(frame('message.new', { channel: 'wecom', added: 1, conversationIds: [] })));
  // Telling a stream that went away takes it away, and throws nothing.
  a.unwritable = true;
  assert.doesNotThrow(() => mine.publish('sync.status', {}));
  assert.equal(hub.size(), 1);
});

test('no more than eight streams are taken; one that went away makes room for another', () => {
  const { hub } = kept();
  const streams = Array.from({ length: 8 }, () => new Stream());
  for (const stream of streams) taken(hub.add(stream));
  const ninth = new Stream();
  assert.equal(hub.add(ninth), null, 'the ninth is refused');
  assert.equal(ninth.status, null, 'and nothing was written to it');
  assert.equal(hub.size(), 8);
  // The page that went away: its stream is taken away when the connection closes, and let go of.
  assert.equal(streams[3].listenerCount('close'), 1);
  streams[3].emit('close');
  assert.equal(hub.size(), 7);
  assert.equal(streams[3].listenerCount('close'), 0, 'nothing of the hub holds on to a page that went away');
  taken(hub.add(ninth));
  assert.equal(hub.size(), 8);
  // Another number of streams may be set.
  const { hub: small } = kept({ maxStreams: 1 });
  taken(small.add(new Stream()));
  assert.equal(small.add(new Stream()), null);
});

test('every twenty-five seconds every stream is given a line that keeps it open, and a timer runs only while there are streams', () => {
  const { hub, timers } = kept();
  assert.equal(timers.count(), 0);
  const a = new Stream();
  hub.add(a);
  assert.equal(timers.only().ms, 25000);
  const b = new Stream();
  hub.add(b);
  assert.equal(timers.count(), 1, 'one timer for every stream');
  timers.only().fire();
  for (const stream of [a, b]) {
    assert.ok(stream.written.endsWith(': keep-alive\n'));
    assert.equal(stream.written.split(': keep-alive').length - 1, 1);
  }
  assert.equal(timers.only().ms, 25000, 'armed again');
  // Another interval may be set.
  const { hub: other, timers: quicker } = kept({ keepAliveMs: 1000 });
  other.add(new Stream());
  assert.equal(quicker.only().ms, 1000);
  // The timer goes with the last stream, and comes back with the next.
  b.emit('close');
  assert.equal(timers.count(), 1);
  a.emit('close');
  assert.equal(timers.count(), 0);
  const again = new Stream();
  hub.add(again);
  assert.equal(timers.only().ms, 25000);
  const third = new Stream();
  hub.add(third);
  assert.equal(timers.only().ms, 25000);
  // The last streams going during the line that keeps it open: no timer is armed for nobody.
  const last = new Stream();
  hub.add(last);
  third.emit('close');
  again.unwritable = true;
  last.unwritable = true;
  timers.only().fire();
  assert.equal(hub.size(), 0);
  assert.equal(timers.count(), 0);
});

test('a stream that cannot be written to any more is taken away, and nothing is thrown', () => {
  const { hub } = kept();
  // One whose write fails from now on, one whose answer has ended, one whose connection is gone.
  const failing = new Stream();
  const finished = new Stream();
  finished.writableEnded = true;
  const cut = new Stream();
  cut.destroyed = true;
  const alive = new Stream();
  taken(hub.add(failing));
  assert.equal(hub.add(finished), null, 'one whose answer has ended already is no stream');
  assert.equal(hub.add(cut), null, 'nor one whose connection is gone already');
  assert.equal(finished.status, null, 'and nothing was written to either');
  assert.equal(cut.status, null);
  taken(hub.add(alive));
  failing.unwritable = true;
  assert.equal(hub.size(), 2);
  assert.doesNotThrow(() => hub.publish('message.new', { channel: 'wecom', added: 1, conversationIds: [] }));
  assert.equal(hub.size(), 1, 'only the one that can still be written to');
  assert.equal(failing.written, RETRY);
  assert.equal(alive.written, RETRY + frame('message.new', { channel: 'wecom', added: 1, conversationIds: [] }));
  // One whose connection goes between the look and the first word: begun, and ended at once. It takes no place, and nothing more is written to it.
  const dead = new Stream();
  dead.unwritable = true;
  const gone = hub.add(dead);
  assert.ok(gone !== null, 'the hub does not take it back: an answer has begun, and the caller must not begin another');
  assert.equal(hub.size(), 1);
  assert.equal(dead.destroyed, true, 'the connection is ended');
  assert.doesNotThrow(() => gone.publish('sync.status', {}));
  assert.equal(dead.written, '', 'nothing was written to a connection that is gone');
});

test('close ends every stream and stops the timer; nothing is taken in or written after it', async () => {
  const { hub, timers } = kept();
  const streams = Array.from({ length: 3 }, () => new Stream());
  for (const stream of streams) hub.add(stream);
  assert.equal(timers.count(), 1);
  const closing = hub.close();
  assert.deepEqual(
    streams.map((stream) => stream.writableEnded),
    [true, true, true],
  );
  await closing;
  assert.equal(hub.size(), 0);
  assert.equal(timers.count(), 0);
  assert.doesNotThrow(() => hub.publish('message.new', { channel: 'wecom', added: 1, conversationIds: [] }));
  for (const stream of streams) assert.equal(stream.written, RETRY);
  assert.equal(hub.add(new Stream()), null, 'closed is closed');
  // A stream whose connection is already gone is no trouble.
  const { hub: other } = kept();
  const gone = new Stream();
  gone.endThrows = true;
  other.add(gone);
  await assert.doesNotReject(() => other.close());
  assert.equal(other.size(), 0);
});

test('closing is kept until every stream is gone from its connection too, so that whoever closes the server next does not wait on them', async () => {
  const { hub } = kept();
  const quick = new Stream();
  // A connection that takes a moment to say it is closed.
  const slow = new Stream();
  slow.end = function () {
    this.writableEnded = true;
  };
  hub.add(quick);
  hub.add(slow);
  let closed = false;
  const closing = hub.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false, 'one connection has not said so yet');
  slow.emit('close');
  await closing;
  assert.equal(closed, true);
});
