import test from 'node:test';
import assert from 'node:assert/strict';
import { parseJson } from '../../src/sync/json.js';

test('an integer beyond what a JavaScript number keeps exact comes back as text, exactly', () => {
  const parsed = parseJson('{"user_id":16812345678901234567,"a":1,"f":1.5,"neg":-27182818284590452}');
  assert.equal(parsed.user_id, '16812345678901234567');
  assert.equal(parsed.a, 1);
  assert.equal(parsed.f, 1.5);
  assert.equal(parsed.neg, '-27182818284590452');
  // JSON.parse on its own would have made it 168123456789012368.
  assert.notEqual(JSON.parse('{"v":16812345678901234567}').v.toString(), parsed.user_id);
});

test('numbers that a number keeps exact stay numbers', () => {
  const parsed = parseJson('{"edge":9007199254740991,"below":-9007199254740991,"over":9007199254740992,"exp":1e21,"small":123456789012345}');
  assert.equal(parsed.edge, 9007199254740991);
  assert.equal(parsed.below, -9007199254740991);
  assert.equal(parsed.over, '9007199254740992');
  assert.equal(parsed.exp, 1e21);
  assert.equal(parsed.small, 123456789012345);
});

test('digits inside strings are not touched, nor after an escaped quote', () => {
  const parsed = parseJson('{"name":"2023010112000012345678.xlsx","say":"he said \\"16812345678901234567\\"","list":[{"id":27182818284590452,"n":7},[16812345678901234567]]}');
  assert.equal(parsed.name, '2023010112000012345678.xlsx');
  assert.equal(parsed.say, 'he said "16812345678901234567"');
  assert.deepEqual(parsed.list, [{ id: '27182818284590452', n: 7 }, ['16812345678901234567']]);
});

test('an empty column is nothing, and a broken one is still an error', () => {
  assert.equal(parseJson(''), null);
  assert.equal(parseJson('[{"user_id":5}]')[0].user_id, 5);
  assert.throws(() => parseJson('{bad'), SyntaxError);
});

test('the digits of a fraction or of an exponent are a number\'s own, and are not read as an integer of their own', () => {
  for (const text of ['{"v":0.9523809523809523}', '{"v":-0.9523809523809523}', '{"v":1.9007199254740992}', '{"v":12.16812345678901234567}', '{"v":1e+9007199254740992}', '{"v":1e-9007199254740992}', '{"v":1E16812345678901234567}']) {
    assert.equal(parseJson(text).v, JSON.parse(text).v, text);
  }
  // And a large integer next to them in the same column is still read as text.
  assert.deepEqual(parseJson('{"id":16812345678901234567,"f":0.9523809523809523}'), { id: '16812345678901234567', f: 0.9523809523809523 });
});
