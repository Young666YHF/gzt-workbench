import test from 'node:test';
import assert from 'node:assert/strict';
import { searchExpression, spaceCjk, TooLongSearch } from '../../src/db/fts.js';
import { migrated } from '../helpers.js';

test('every Chinese character stands on its own, and an English word or a number stays whole', () => {
  assert.equal(spaceCjk('安全生产检查 report2026，通知'), '安 全 生 产 检 查 report2026， 通 知');
  assert.equal(spaceCjk('  東京   2026年\r\n计划  '), '東 京 2026 年 计 划');
  assert.equal(spaceCjk('カタカナ 한글 x'), 'カ タ カ ナ 한 글 x');
  assert.equal(spaceCjk(''), '');
  assert.equal(spaceCjk('ok'), 'ok');
});

test('each keyword of a search is a phrase, and the keywords all have to be there', () => {
  assert.equal(searchExpression('安全 通知'), '"安 全" AND "通 知"');
  assert.equal(searchExpression('  report2026   '), '"report2026"');
  assert.equal(searchExpression('安全生产，检查'), '"安 全 生 产 ， 检 查"');
  assert.equal(searchExpression('说"好"'), '"说 "" 好 """');
});

test('a keyword that holds no letter or number is dropped, and an empty search is no expression', () => {
  assert.equal(searchExpression('！'), '');
  assert.equal(searchExpression('   '), '');
  assert.equal(searchExpression('安全  ！  。'), '"安 全"');
  assert.equal(searchExpression(undefined), '');
});

test('against the index itself: a two-character word is found whole, not as two characters apart', () => {
  const db = migrated();
  const put = db.prepare('INSERT INTO messages_fts (rowid, body) VALUES (?, ?)');
  put.run(1, spaceCjk('安全生产检查'));
  put.run(2, spaceCjk('安排完成'));
  put.run(3, spaceCjk('关于安全的通知 report2026'));
  const hit = (text) => {
    const expression = searchExpression(text);
    if (expression === '') return [];
    return db.prepare('SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? ORDER BY rowid').all(expression).map((r) => r.rowid);
  };
  assert.deepEqual(hit('安全'), [1, 3]);
  assert.deepEqual(hit('安全 通知'), [3]);
  // An English word or a number is one token whatever its case, and only whole: a part of it is not a term of the index.
  assert.deepEqual(hit('REPORT2026'), [3]);
  assert.deepEqual(hit('report'), []);
  assert.deepEqual(hit('！'), []);
  db.close();
});

test('a search does not look for more than twelve Chinese characters in all: a long phrase of common characters would hold every page for seconds', () => {
  // English words and numbers are whole terms whatever their length, and cheap to look for.
  assert.ok(searchExpression(`report2026 final ${'a'.repeat(100)}`).startsWith('"report2026"'));
  assert.equal(searchExpression('的'.repeat(12)), `"${'的 '.repeat(11)}的"`);
  assert.throws(() => searchExpression('的'.repeat(13)), (err) => err instanceof TooLongSearch);
  // Counted over all the words.
  assert.doesNotThrow(() => searchExpression('安全生产 通知 报表'));
  assert.doesNotThrow(() => searchExpression('安全生产 通知 报表 值班 检查'));
  assert.throws(() => searchExpression('安全生产 通知 报表 值班 检查 整改'), TooLongSearch);
  // What holds no letter or digit is no word, and is not counted.
  assert.doesNotThrow(() => searchExpression('！'.repeat(50)));
});
