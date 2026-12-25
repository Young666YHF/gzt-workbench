import test from 'node:test';
import assert from 'node:assert/strict';
import { avatarOf } from '../../web/src/lib/avatar.ts';

test('a person is their first character on a tint of their own, the same every time', () => {
  assert.deepEqual(avatarOf(7, '张三'), { initial: '张', tint: 1 });
  assert.deepEqual(avatarOf(6, 'bob stone'), { initial: 'B', tint: 0 });
  // Around the name: nothing.
  assert.deepEqual(avatarOf(12, '  李四 '), { initial: '李', tint: 0 });
  assert.deepEqual(avatarOf(0, ''), { initial: '#', tint: 0 });
});

test('a tint comes from the number alone, and from the name only when there is no number', () => {
  assert.equal(avatarOf(8, '李四').tint, avatarOf(8, '别人').tint);
  assert.equal(avatarOf(-1, '李四').tint, avatarOf(0, '李四').tint);
  // By the code points of the name, so that two people without a number do not share a tint.
  assert.deepEqual([avatarOf(0, '李四').tint, avatarOf(0, '赵六').tint], [3, 4]);
});
