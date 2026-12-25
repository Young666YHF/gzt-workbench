import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../../web/src/lib/api.ts';
import { CATEGORY_COLORS, canDelete, categoryWords, colourWord, coloursOffered, isColor } from '../../web/src/lib/topics.ts';

test('the seven the workbench came with may be changed and not deleted', () => {
  assert.equal(canDelete({ id: 1, builtin: 1 }), false);
  assert.equal(canDelete({ id: 8, builtin: 0 }), true);
});

test('each colour offered is named for whoever hears the page, and one that is not offered is said as it is written', () => {
  assert.equal(colourWord(''), '不设颜色');
  for (const color of CATEGORY_COLORS.slice(1)) assert.equal(/^[^\s#]+$/.test(colourWord(color)), true, color);
  assert.equal(new Set(CATEGORY_COLORS.map(colourWord)).size, CATEGORY_COLORS.length);
  assert.equal(colourWord('#1D5FBF'), '#1D5FBF');
});

test('the colours offered to a category are the seven, with the one it already has first when that is not among them, so that it is seen as chosen', () => {
  assert.deepEqual(coloursOffered(''), CATEGORY_COLORS);
  assert.deepEqual(coloursOffered('#7a2740'), CATEGORY_COLORS);
  assert.deepEqual(coloursOffered('#1D5FBF'), ['#1D5FBF', ...CATEGORY_COLORS]);
  // A colour that is none of the workbench's is not drawn as one.
  assert.deepEqual(coloursOffered('#fff'), CATEGORY_COLORS);
});

test('a colour is none, or six hex digits after a hash', () => {
  for (const good of ['', '#1d5fbf', '#1D5FBF']) assert.equal(isColor(good), true, good);
  for (const bad of ['#fff', '1d5fbf', '#1d5fb', '#gggggg', null, 5]) assert.equal(isColor(bad), false, String(bad));
});

test('what cannot be done to a category is said in words, and anything else as any failed call', () => {
  assert.equal(categoryWords(new ApiError(409, 'duplicate name')), '已经有同名的分类了。');
  assert.equal(categoryWords(new ApiError(409, 'builtin')), '预置的分类不能删。');
  assert.equal(categoryWords(new ApiError(404, 'not found')), '没有找到它，可能已经不在了。');
  assert.match(categoryWords(new TypeError('Failed to fetch')), /没能连上/);
  // The colours a category may be given are ones the workbench takes, and none of them is the blue of data.
  for (const color of CATEGORY_COLORS) assert.equal(isColor(color), true, color);
  assert.equal(CATEGORY_COLORS.includes(''), true);
  assert.equal(CATEGORY_COLORS.includes('#1d5fbf'), false);
});
