import test from 'node:test';
import assert from 'node:assert/strict';
import { channelView } from '../../src/server/routes/system.js';

// A quarter past three in the afternoon, local time.
const NOW = new Date(2026, 11, 10, 15, 17).getTime();
const mail = (patch) => ({ channel: 'mail', status: 'error', lastRunAt: NOW - 60000, lastOkAt: NOW - 3600000, lastError: 'mailbox connection is in backoff', progress: 0, detail: {}, ...patch });

test('of the mail the view says until when a failed connection is waited out, and whether the password was refused for good; of the other channels it says neither', () => {
  const until = NOW + 25 * 60000;
  const waiting = channelView(mail({ cursor: { backoffUntil: until, backoffMs: 1800000 } }), () => NOW);
  assert.equal(waiting.backoffUntil, until);
  assert.equal(waiting.authStopped, false);
  assert.equal(channelView(mail({ authStopped: true }), () => NOW).authStopped, true);
  assert.equal(channelView(mail({ authStopped: 'yes' }), () => NOW).authStopped, false, 'only the truth is taken as the truth');
  // Nothing to wait out, or nothing that reads as a moment: null.
  assert.equal(channelView(mail(), () => NOW).backoffUntil, null);
  for (const bad of [0, -5, 'soon', null, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
    assert.equal(channelView(mail({ cursor: { backoffUntil: bad } }), () => NOW).backoffUntil, null, String(bad));
  }
  assert.equal(channelView(mail({ status: 'ok', lastError: '', cursor: {} }), () => NOW).backoffUntil, null);
  // A moment that has passed is given as it is: the page tells it against now.
  assert.equal(channelView(mail({ cursor: { backoffUntil: NOW - 1000 } }), () => NOW).backoffUntil, NOW - 1000);
  for (const channel of ['wecom', 'qmx']) {
    const view = channelView({ channel, status: 'ok', lastRunAt: NOW, lastOkAt: NOW, lastError: '', progress: 1, detail: {}, cursor: { backoffUntil: until }, authStopped: true }, () => NOW);
    assert.equal(Object.hasOwn(view, 'backoffUntil'), false, channel);
    assert.equal(Object.hasOwn(view, 'authStopped'), false, channel);
  }
});
