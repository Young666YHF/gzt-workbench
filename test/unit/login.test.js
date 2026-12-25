import test from 'node:test';
import assert from 'node:assert/strict';
import { createLoginGate, LoginDelayedError } from '../../src/server/auth/login.js';

function gateAt() {
  const clock = { now: 0 };
  return { clock, gate: createLoginGate({ now: () => clock.now }) };
}

test('each failure doubles the delay: 1s, 2s, 4s, capped at 5 minutes', () => {
  const { clock, gate } = gateAt();
  assert.equal(gate.registerFailure(), 1000);
  assert.equal(gate.registerFailure(), 2000);
  assert.equal(gate.registerFailure(), 4000);
  for (let i = 0; i < 10; i += 1) { clock.now += 300_000; gate.registerFailure(); }
  assert.equal(gate.registerFailure(), 300000);
});

test('a request inside the delay is refused with the time still to wait', () => {
  const { clock, gate } = gateAt();
  gate.registerFailure();
  clock.now = 400;
  assert.throws(() => gate.assertAllowed(), (e) => e instanceof LoginDelayedError && e.retryAfterMs === 600);
  assert.equal(gate.delayMs(), 600);
  clock.now = 1000;
  gate.assertAllowed();
});

test('15 minutes without a failure, or one success, resets the count', () => {
  const a = gateAt();
  a.gate.registerFailure();
  a.gate.registerFailure();
  a.clock.now = 900_000;
  assert.equal(a.gate.delayMs(), 0);
  assert.equal(a.gate.registerFailure(), 1000);
  const b = gateAt();
  b.gate.registerFailure();
  b.clock.now = 1000;
  b.gate.registerSuccess();
  b.clock.now += 5000;
  assert.equal(b.gate.registerFailure(), 1000);
});
