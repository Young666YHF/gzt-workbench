import test from 'node:test';
import assert from 'node:assert/strict';
import { cameOf, nothingToAdd, syncNowWords, wentWrong } from '../../web/src/lib/syncNow.ts';

test('what is said after "sync now" is asked', () => {
  assert.equal(syncNowWords({ done: true }), '已同步。');
  assert.equal(syncNowWords({ busy: true }), '已经在同步了，结束后这里会自己更新。');
  assert.equal(syncNowWords({ unavailable: true }), '现在不能同步。');
  assert.equal(syncNowWords({ lost: true }), '没有等到结果，状态未知；过一会儿会自己更新。');
});

test('what the answer came to, from its status and its code: a run that ended, one already going, a workbench that cannot sync now, and anything else as no answer that says', () => {
  assert.deepEqual(cameOf(200, ''), { done: true });
  assert.deepEqual(cameOf(409, 'sync busy'), { busy: true });
  assert.deepEqual(cameOf(503, 'sync unavailable'), { unavailable: true });
  // Another refusal, a throttle, a fault: nothing says how the channel stands.
  assert.deepEqual(cameOf(409, 'other'), { lost: true });
  assert.deepEqual(cameOf(503, 'events unavailable'), { lost: true });
  assert.deepEqual(cameOf(500, 'internal error'), { lost: true });
  assert.deepEqual(cameOf(429, 'rate limited'), { lost: true });
  // No answer at all.
  assert.deepEqual(cameOf(null, ''), { lost: true });
});
const fine = (channel) => ({ channel, status: 'ok', lastRunAt: 1, lastOkAt: 1, lastError: '', progress: 1, counts: null, archiveAgeMin: null });
const failed = (channel) => ({ ...fine(channel), status: 'error', lastOkAt: 0, lastError: 'the QMX archive is not at X' });
const going = (channel) => ({ ...fine(channel), status: 'running', progress: 0.2 });

test('when the run of a channel fails, what is said names it, and does not say that everything is synced', () => {
  assert.equal(syncNowWords({ done: true }, { channels: [fine('wecom'), fine('qmx')] }), '已同步。');
  assert.equal(syncNowWords({ done: true }, { channels: [fine('wecom'), failed('qmx')] }), '量子密信同步出错，原因见下；其余已同步。');
  assert.equal(syncNowWords({ done: true }, { channels: [failed('qmx')] }), '量子密信同步出错，原因见下。');
  assert.equal(syncNowWords({ done: true }, { channels: [failed('wecom'), failed('qmx')] }), '企业微信、量子密信同步出错，原因见下。');
  // Without the answer in hand the asking came to its end, and that is all that is said.
  assert.equal(syncNowWords({ done: true }), '已同步。');
  // Said in the negative colour when a run failed, as when nothing came that says; not when one was going on already.
  assert.deepEqual([wentWrong({ done: true }, { channels: [fine('wecom')] }), wentWrong({ done: true }, { channels: [fine('wecom'), failed('qmx')] }), wentWrong({ busy: true }), wentWrong({ unavailable: true }), wentWrong({ lost: true })], [false, true, false, true, true]);
});

test('"sync now" has nothing to add only while every channel that has a sync is going on already', () => {
  assert.equal(nothingToAdd([going('wecom'), going('qmx')]), true);
  assert.equal(nothingToAdd([going('wecom'), fine('qmx')]), false, 'one channel is free: it is run');
  assert.equal(nothingToAdd([going('wecom'), failed('qmx')]), false, 'a channel in trouble can be asked all the same');
  assert.equal(nothingToAdd([going('wecom'), null]), true, 'a channel without a sync is left out of the count');
  assert.equal(nothingToAdd([]), false);
  assert.equal(nothingToAdd([null]), false);
});
test('when a channel was going on already, or did not run, that is said too: all is not called synced', () => {
  const halted = (channel) => ({ ...fine(channel), status: 'stopped', lastError: '' });
  assert.equal(syncNowWords({ done: true }, { channels: [fine('wecom'), going('qmx')] }), '量子密信正在同步，结束后这里会自己更新；其余已同步。');
  assert.equal(syncNowWords({ done: true }, { channels: [going('wecom'), going('qmx')] }), '企业微信、量子密信正在同步，结束后这里会自己更新。');
  assert.equal(syncNowWords({ done: true }, { channels: [fine('wecom'), halted('qmx')] }), '量子密信没有在同步，原因见下；其余已同步。');
  assert.equal(syncNowWords({ done: true }, { channels: [going('wecom'), failed('qmx')] }), '量子密信同步出错，原因见下；企业微信正在同步，结束后这里会自己更新。');
  // A channel still going on is no trouble; one that did not run is.
  assert.deepEqual([wentWrong({ done: true }, { channels: [fine('wecom'), going('qmx')] }), wentWrong({ done: true }, { channels: [fine('wecom'), halted('qmx')] })], [false, true]);
});
