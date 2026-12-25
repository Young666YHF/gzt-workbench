import test from 'node:test';
import assert from 'node:assert/strict';
import { groupSyncs } from '../../src/sync/group.js';

/**
 * Several channels' syncs held in one hand, with the ways of one: the workbench starts, stops and asks them together,
 * and the pages ask for each by its channel.
 */

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A sync that does nothing but remember what was asked of it. `first` is what its first run comes to. */
function fakeSync(channel, { runNow = true, throwOnStart = null } = {}) {
  const calls = { started: 0, stopped: 0, asked: 0 };
  let endFirst = null;
  const one = {
    channel,
    calls,
    start() {
      calls.started += 1;
      if (throwOnStart !== null) throw throwOnStart;
      return new Promise((resolve) => {
        endFirst = resolve;
      });
    },
    stop() {
      calls.stopped += 1;
      return new Promise((resolve) => setTimeout(resolve, 10));
    },
    state: () => ({ channel, status: 'ok' }),
    /** How its first run came out, when it has one. */
    end(outcome) {
      endFirst(outcome);
    },
  };
  if (runNow) {
    one.runNow = async () => {
      calls.asked += 1;
      return { status: 'ok', how: 'done', channel };
    };
  }
  return one;
}

test('every channel is started, and what is resolved is how each first run ended', async () => {
  const wecom = fakeSync('wecom');
  const qmx = fakeSync('qmx');
  const group = groupSyncs([wecom, qmx]);
  let resolved = false;
  const first = group.start().then((outcomes) => {
    resolved = true;
    return outcomes;
  });
  await tick();
  assert.deepEqual([resolved, wecom.calls.started, qmx.calls.started], [false, 1, 1], 'both are started at once, and nothing is resolved before both ended');
  qmx.end({ status: 'ok', how: 'done', written: 2 });
  await tick();
  assert.equal(resolved, false, 'not before the other ended too');
  wecom.end({ status: 'error', how: 'failed', error: 'locked' });
  assert.deepEqual(await first, [
    { status: 'error', how: 'failed', error: 'locked' },
    { status: 'ok', how: 'done', written: 2 },
  ], 'in the order the channels were given');
});

test('a channel that cannot be started is one channel’s loss: the others are started and can be stopped', async () => {
  const wecom = fakeSync('wecom');
  const broken = fakeSync('mail', { throwOnStart: new Error('the archive is locked "private words"') });
  const group = groupSyncs([wecom, broken]);
  const first = group.start();
  assert.equal(wecom.calls.started, 1, 'the one after the channel that threw is started all the same');
  wecom.end({ status: 'ok', how: 'done' });
  const outcomes = await first;
  assert.equal(outcomes[0].status, 'ok');
  assert.deepEqual([outcomes[1].status, outcomes[1].how, outcomes[1].conversations], ['error', 'not started', []]);
  // The words of the error as the log would keep them: without what stands between quotes, and cut.
  assert.equal(outcomes[1].error, 'the archive is locked ""');
  await group.stop();
  assert.deepEqual([wecom.calls.stopped, broken.calls.stopped], [1, 1]);
});

test('a channel that cannot be started is told at once to the one who asked, before the others have ended', async () => {
  const told = [];
  const wecom = fakeSync('wecom');
  const broken = fakeSync('mail', { throwOnStart: new Error('no thread today') });
  const first = groupSyncs([wecom, broken]).start((outcome, place) => told.push({ place, status: outcome.status, error: outcome.error }));
  await tick();
  // The WeCom channel has not ended its first run, and the one that asked already knows of the other.
  assert.deepEqual(told, [{ place: 1, status: 'error', error: 'no thread today' }]);
  wecom.end({ status: 'ok', how: 'done' });
  assert.deepEqual((await first).map((one) => one.status), ['ok', 'error']);
});

test('stop ends every channel, and resolves once every one has', async () => {
  const order = [];
  const slow = {
    channel: 'qmx',
    start: () => new Promise(() => {}),
    async stop() {
      await new Promise((resolve) => setTimeout(resolve, 40));
      order.push('slow');
    },
    state: () => ({ channel: 'qmx', status: 'stopped' }),
  };
  const quick = { ...slow, channel: 'wecom', stop: async () => order.push('quick') };
  await groupSyncs([slow, quick]).stop();
  assert.deepEqual(order, ['quick', 'slow'], 'asked at once, and each one is waited for');
});

test('runNow asks every channel that can, and says null for the others', async () => {
  const wecom = fakeSync('wecom');
  const qmx = fakeSync('qmx');
  const mail = { channel: 'mail', start: () => new Promise(() => {}), stop() {}, state: () => ({ channel: 'mail', status: 'idle' }) };
  assert.deepEqual(await groupSyncs([wecom, qmx, mail]).runNow(), [
    { status: 'ok', how: 'done', channel: 'wecom' },
    { status: 'ok', how: 'done', channel: 'qmx' },
    null,
  ]);
  assert.deepEqual([wecom.calls.asked, qmx.calls.asked], [1, 1]);
});

test('state names the channel asked for, wecom by default, and states gives all in order', () => {
  const wecom = fakeSync('wecom');
  const qmx = fakeSync('qmx');
  const group = groupSyncs([wecom, qmx]);
  assert.equal(group.state().channel, 'wecom');
  assert.equal(group.state('qmx').channel, 'qmx');
  assert.equal(group.get('mail'), null, 'a channel there is no sync of');
  assert.deepEqual(group.states().map((one) => one.channel), ['wecom', 'qmx']);
});
test('stop waits for every channel even when one fails, as it is called or after a moment: the others are stopped all the same, and then the failure is what is heard', async () => {
  const order = [];
  const failure = new Error('the thread would not end');
  const quiet = { start: () => new Promise(() => {}), state: () => ({}) };
  const slow = { ...quiet, async stop() { await new Promise((resolve) => setTimeout(resolve, 30)); order.push('slow'); } };
  for (const [how, stop] of [
    ['as it is called', () => { order.push('failed'); throw failure; }],
    ['after a moment', async () => { order.push('failed'); throw failure; }],
  ]) {
    order.length = 0;
    await assert.rejects(groupSyncs([{ ...quiet, stop }, slow]).stop(), (err) => err === failure, how);
    assert.deepEqual(order, ['failed', 'slow'], `${how}: the other is waited for before the failure is heard`);
  }
});
