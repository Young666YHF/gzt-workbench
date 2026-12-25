import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemWatch } from '../../src/server/memwatch.js';

function watchWith(readings) {
  const events = { warn: [], exit: 0 };
  let i = 0;
  const watch = createMemWatch({
    warnMb: 150, exitMb: 250, consecutive: 3,
    onWarn: (mb) => events.warn.push(mb),
    onExit: () => { events.exit += 1; },
    readRssMb: () => readings[Math.min(i++, readings.length - 1)],
  });
  return { events, watch };
}

test('above 150MB it warns; three readings in a row above 250MB make it exit once', () => {
  const { events, watch } = watchWith([140, 160, 160, 260, 260, 100, 260, 260, 260, 260, 260]);
  assert.deepEqual(Array.from({ length: 11 }, () => watch.check()), ['ok', 'warn', 'warn', 'warn', 'warn', 'ok', 'warn', 'warn', 'exit', 'exit', 'exit']);
  assert.deepEqual(events.warn, [160, 260]);
  assert.equal(events.exit, 1);
  assert.equal(watch.state(), 'exiting');
});

test('the thresholds are strict: exactly 150MB does not warn and exactly 250MB never counts towards exiting', () => {
  const { events, watch } = watchWith([150, 250, 250, 250, 250, 250]);
  const results = Array.from({ length: 6 }, () => watch.check());
  assert.equal(results[0], 'ok');
  assert.deepEqual(events.warn, [250]);
  assert.equal(events.exit, 0);
  assert.equal(watch.state(), 'warn');
});
