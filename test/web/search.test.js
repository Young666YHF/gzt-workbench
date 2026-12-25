import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ApiError } from '../../web/src/lib/api.ts';
import { cjkCount, groupResults, highlightParts, hitWords, keywordsOf, searchNotice, truncatedNote } from '../../web/src/lib/search.ts';

test('the words of a search and how many Chinese characters they hold', () => {
  assert.deepEqual(keywordsOf('安全! 通知 / Report2026'), ['安全', '通知', 'report2026']);
  assert.equal(cjkCount('安全生产通知'), 6);
  assert.equal(cjkCount('report 2026'), 0);
  // Letters and digits that are not Chinese are words too, each run of them one word; what is neither is no part of a word.
  assert.deepEqual(keywordsOf('  报表_v2　x.y　Ⅲ①  '), ['报表', 'v2', 'x', 'y', 'ⅲ①']);
  assert.deepEqual(keywordsOf('!!! 。。。'), []);
  // The four ranges the index spaces: Chinese, the ones compatibility leaves apart, kana, and Korean syllables.
  assert.equal(cjkCount('生产'), 2);
  assert.equal(cjkCount(String.fromCodePoint(0xf900, 0x3042, 0xac00)), 3);
  assert.equal(cjkCount('カタカナ'), 4);
  assert.equal(cjkCount('한글'), 2);
  assert.equal(cjkCount('é à ñ ½ ㎡'), 0);
  // A character beyond what a string's units reach is one character.
  assert.equal(cjkCount('😀生'), 1);
});

test('a text is cut around its words, and put together is the text again', () => {
  assert.deepEqual(highlightParts('安全生产检查 report', ['安全', 'REPORT']), [
    { text: '安全', hit: true },
    { text: '生产检查 ', hit: false },
    { text: 'report', hit: true },
  ]);
  assert.deepEqual(highlightParts('没有命中', ['安全']), [{ text: '没有命中', hit: false }]);
  assert.deepEqual(highlightParts('安全', []), [{ text: '安全', hit: false }]);
  // Next to each other, and one inside another: each place a word is written is its own part.
  assert.deepEqual(highlightParts('安全安全生产', ['安全']), [
    { text: '安全', hit: true },
    { text: '安全', hit: true },
    { text: '生产', hit: false },
  ]);
  assert.deepEqual(highlightParts('报表表', ['报表', '表表']), [
    { text: '报表', hit: true },
    { text: '表', hit: false },
  ]);
  // Of words that start alike, the longest is taken, whatever order they came in.
  assert.deepEqual(highlightParts('安全生产线', ['安全', '安全生产']), [
    { text: '安全生产', hit: true },
    { text: '线', hit: false },
  ]);
  assert.deepEqual(highlightParts('安全生产线', ['安全生产', '安全']), [
    { text: '安全生产', hit: true },
    { text: '线', hit: false },
  ]);
  // The words are read as the workbench reads them: in small letters, and nothing in them that is not a letter or a digit. The text keeps its own case.
  assert.deepEqual(highlightParts('A.B axb', ['a.b']), [
    { text: 'A', hit: true },
    { text: '.', hit: false },
    { text: 'B', hit: true },
    { text: ' ', hit: false },
    { text: 'a', hit: true },
    { text: 'x', hit: false },
    { text: 'b', hit: true },
  ]);
  assert.deepEqual(highlightParts('（通知）', ['通知']), [
    { text: '（', hit: false },
    { text: '通知', hit: true },
    { text: '）', hit: false },
  ]);
  // Whatever is cut, put together is the text again, with no empty part that is not a hit.
  const text = '安全Report 安全 reportREPORT （安全）';
  const parts = highlightParts(text, ['安全', 'report', '（']);
  assert.equal(parts.map((one) => one.text).join(''), text);
  assert.equal(parts.filter((one) => one.hit).length, 6);
  assert.equal(parts.some((one) => one.hit ? one.text === '' : false), false);
});

test('words with marks of their own, letters beyond a string\'s units, lone surrogates and the empty text cut nothing wrong and throw nothing', () => {
  // Run once before this test was written, and written down here: what a person using another script than the workbench's own may type.
  const cases = [
    // A letter whose accent is a mark of its own (the mark is no letter: the word is the letters), a syllable of three jamo, a word with its vowel signs.
    ['café au lait', ['café']],
    ['각', ['각']],
    ['किताब', ['किताब']],
    // Letters beyond what a string's units reach (Deseret, Adlam).
    ['\u{10400}\u{10401} \u{10402}', ['\u{10401}']],
    ['\u{1E900}\u{1E901}', ['\u{1E901}']],
    // A surrogate on its own on either side of a word, and nothing at all.
    ['\ud800a\ud801', ['a']],
    ['', ['a']],
  ];
  for (const [text, words] of cases) {
    const parts = highlightParts(text, words);
    // Whatever is cut, put together is the text again; a hit is never empty.
    assert.equal(parts.map((one) => one.text).join(''), text);
    assert.equal(parts.some((one) => one.hit && one.text === ''), false);
  }
  assert.deepEqual(highlightParts('\u{10400}\u{10401} \u{10402}', ['\u{10401}']), [
    { text: '\u{10400}', hit: false },
    { text: '\u{10401}', hit: true },
    { text: ' \u{10402}', hit: false },
  ]);
  assert.deepEqual(highlightParts('café au lait', ['café']), [
    { text: 'cafe', hit: true },
    { text: '́ au lait', hit: false },
  ]);
});

test('results stand under their conversation, in the order they were found', () => {
  const item = (id, cid) => ({ message: { id }, conversation: { id: cid, channel: 'wecom', type: 'group', title: `c${cid}` }, hits: [] });
  const grouped = groupResults([item(1, 9), item(2, 4), item(3, 9)]);
  assert.deepEqual(
    grouped.map((one) => [one.conversation.id, one.items.map((x) => x.message.id)]),
    [
      [9, [1, 3]],
      [4, [2]],
    ],
  );
  // The conversation of a group is the one its first result names; nothing in, nothing out.
  assert.equal(grouped[0].conversation.title, 'c9');
  assert.deepEqual(groupResults([]), []);
  // Two conversations are two, whatever they are called.
  const twins = [item(5, 7), item(6, 8)].map((one) => ({ ...one, conversation: { ...one.conversation, title: '同一个名字' } }));
  assert.deepEqual(groupResults(twins).map((one) => one.conversation.id), [7, 8]);
});

test('where the words were found is said in Chinese, and so is a refusal', () => {
  assert.equal(hitWords(['text', 'attachment']), '正文、附件名');
  assert.equal(hitWords([]), '');
  assert.equal(hitWords(['transcript', 'quote', 'sender', 'conversation']), '语音转写、引用、发送人、会话名');
  // A place the page does not know is not said.
  assert.equal(hitWords(['text', 'elsewhere']), '正文');
  // What the workbench counts as a picture's text is what was read off the picture (one picture in twenty-five of this archive carries some): said so, for the picture is what the row shows.
  assert.equal(hitWords(['text'], 'image'), '图片里的字');
  assert.equal(hitWords(['text', 'attachment'], 'image'), '图片里的字、附件名');
  // Of any other kind of message the text is its own.
  assert.equal(hitWords(['text'], 'file'), '正文');
  assert.equal(hitWords(['text']), '正文');
  // A search that stopped at two hundred matches says which two hundred it saw: the newest, or the most relevant (as the workbench ranks them).
  assert.equal(truncatedNote('time'), '只看最近的两百条');
  assert.equal(truncatedNote('rank'), '只看最相关的两百条');
  assert.match(searchNotice(new ApiError(400, 'invalid request')), /12 个/);
  assert.match(searchNotice(new ApiError(429, 'rate limited', 42)), /42 秒/);
  assert.equal(searchNotice(new ApiError(429, 'rate limited', 42)), '请求太频繁，42 秒后再试。');
  assert.match(searchNotice(new ApiError(403, 'access denied')), /拒绝/);
  assert.match(searchNotice(new TypeError('Failed to fetch')), /没能连上/);
  assert.equal(searchNotice(new ApiError(429, 'rate limited')), '请求太频繁，一分钟后再试。');
  assert.equal(searchNotice(new ApiError(500, 'internal error')), '工作台出了问题，请稍后再试。');
});

test('the dropdown of time on the page of search offers the two times of every list, and not the inbox’s "one day"', () => {
  const page = readFileSync(new URL('../../web/src/pages/SearchPage.tsx', import.meta.url), 'utf8');
  assert.match(page, /<Pick label="时间" value=\{time\} options=\{TIMES\.map\(\(one\) => \(\{ value: one\.value, label: one\.label \}\)\)\} onChange=\{\(value\) => setHash\(\{ time: value \}\)\} \/>/);
  assert.equal(page.includes('指定的一天'), false);
  // “Without the notices” is the calendar’s own exclusion, led to the inbox with: the search leaves it out of what it takes from the address and shows nothing of it (found in review: it was sent, unseen).
  assert.match(page, /const \{ noNotices, \.\.\.rest \} = fromHash\('all', hash\) as FeedFilters;\s*void noNotices;\s*return rest;/);
});
