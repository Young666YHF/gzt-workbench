import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { estimateTokens, fingerprintOf, KINDS, parseDue, scoreMessage, SEED } from '../../src/todo/rules.js';

/**
 * The rules that score a message, the first layer of finding to-dos (the spec's 8.1, and the decisions of 2026-12-09 in the design's
 * sixteenth section, items 11 and 15). The clock is fixed: Wednesday, 2026-12-09, ten in the morning.
 */

const NOW = new Date(2026, 11, 9, 10, 0).getTime();
/** A moment on the clock of these tests, as a number of milliseconds: a day of December 2026 unless another month or year is given. */
const at = (day, hour, minute = 0, month = 11, year = 2026) => new Date(year, month, day, hour, minute).getTime();

/** The book of rules as the database gives it: every seed word, switched on. */
const book = () =>
  Object.entries(SEED).flatMap(([kind, words]) => words.map((word, index) => ({ id: index + 1 + KINDS.indexOf(kind) * 1000, kind, pattern: word, enabled: 1 })));
const RULES = book();
/** The score of words said in a single chat (so: said straight to the owner), unless the test says otherwise. */
const score = (text, options = {}) => scoreMessage({ type: 'text', text, attachments: [] }, { rules: RULES, direct: true, now: NOW, ...options });
const sha1 = (words) => createHash('sha1').update(words).digest('hex');
/** A sum of the spec's tenths and hundredths, rounded as the score is rounded. */
const sum = (...parts) => Math.round(parts.reduce((total, part) => total + part, 0) * 100) / 100;

test('the book has four kinds, each with words, none twice under its kind', () => {
  assert.deepEqual(KINDS, ['time', 'action', 'negation', 'ack']);
  assert.deepEqual(Object.keys(SEED).sort(), [...KINDS].sort());
  for (const words of Object.values(SEED)) {
    assert.ok(words.length > 0);
    assert.equal(new Set(words).size, words.length);
  }
});

test('a message with a time clue and an action word is a candidate; one with neither is not', () => {
  const candidate = score('请于本周五前提交安全生产报表');
  assert.deepEqual([candidate.clue, candidate.score > 0.5], [true, true]);
  assert.deepEqual(
    candidate.hits.map((hit) => [hit.kind, hit.pattern]).sort(),
    [
      ['action', '请'],
      ['action', '提交'],
      ['time', '本周'],
      ['time', '周五'],
    ].sort(),
  );
  // A time clue alone is a clue, though a weak one.
  const onlyTime = score('会议改到下周三');
  assert.deepEqual([onlyTime.clue, onlyTime.score, onlyTime.hits.map((hit) => hit.pattern)], [true, 0.5, ['下周', '周三']]);
  // An action word alone is a clue too.
  const onlyAction = score('请查收附件');
  assert.deepEqual([onlyAction.clue, onlyAction.score], [true, sum(0.3, 0.15)]);
  // Neither: not a candidate, whatever else is true of it.
  for (const text of ['这张照片拍得不错', '会议纪要见附件', '']) {
    const nothing = score(text, { atMe: true, pinned: true, withFile: true });
    assert.deepEqual([nothing.clue, nothing.score, nothing.hits.length], [false, 0, 0], text);
  }
  // A clock time, a date and a span are time clues too, though no time word is there.
  assert.deepEqual([score('请17:00前反馈').clue, score('请12月15号前反馈').clue, score('请3日内反馈').clue], [true, true, true]);
  // What the rules read of the time comes with the score.
  assert.deepEqual(score('请今天17:00前反馈').due, { at: at(9, 17), text: '今天 17:00' });
  // A deadline word of the book is a time clue though no day is named.
  const deadline = score('请限期完成整改');
  assert.deepEqual([deadline.clue, deadline.score, deadline.due], [true, sum(0.35, 0.4, 0.15), null]);
});

test('the score is what the spec adds up: at me, direct to me, pinned, with a file; against a mass message and a sender who often cries wolf', () => {
  // A time clue (0.35) and one action word (0.3): 0.65 before what the place and the sender add.
  const words = '请今天下班前把报表发我';
  assert.equal(score(words, { direct: false }).score, 0.45, 'in a group, to everybody: 0.65 less 0.2 for a mass message');
  assert.equal(score(words, { direct: false, atMe: true }).score, 0.8, 'at the owner in a group: no mass message, and 0.15 for it');
  assert.equal(score(words, { direct: true }).score, 0.8, 'said straight to the owner: 0.15');
  assert.equal(score(words, { direct: true, atMe: true }).score, 0.95, 'both are had');
  assert.equal(score(words, { direct: true, pinned: true }).score, 0.9, 'a pinned conversation or person: 0.1');
  assert.equal(score(words, { direct: true, withFile: true }).score, 0.85, 'with a file: 0.05');
  assert.equal(score(words, { direct: true, pinned: true, withFile: true, atMe: true }).score, 1, 'and never more than one');
  // Every action word after the first is worth 0.1 more, twice at the most.
  assert.equal(score('请今天务必反馈', { direct: false }).hits.filter((hit) => hit.kind === 'action').length, 3);
  assert.equal(score('请今天务必反馈', { direct: false }).score, 0.65, 'three action words: 0.3 and 0.2');
  assert.equal(score('请今天务必及时反馈核对提交', { direct: false }).score, 0.65, 'a fourth and a fifth add nothing');
  assert.equal(score('今天务必反馈', { direct: false }).score, 0.55, 'two: 0.3 and 0.1');
  // A sender who was said to cry wolf: three false alarms at least, and more than twice what was confirmed.
  assert.equal(score(words, { direct: true, senderFalseAlarms: 3, senderConfirmed: 1 }).score, 0.65);
  assert.equal(score(words, { direct: true, senderFalseAlarms: 2, senderConfirmed: 0 }).score, 0.8, 'two are not three');
  assert.equal(score(words, { direct: true, senderFalseAlarms: 4, senderConfirmed: 2 }).score, 0.8, 'four are not more than twice two');
  assert.equal(score(words, { direct: false, senderFalseAlarms: 3, senderConfirmed: 0 }).score, 0.3, 'and it is had besides the mass message');
  // A word switched off is not looked for.
  const without = (pattern) => RULES.filter((rule) => rule.pattern !== pattern);
  assert.equal(scoreMessage({ type: 'text', text: '务必反馈' }, { rules: without('务必'), direct: true, now: NOW }).score, 0.45);
  const switchedOff = RULES.map((rule) => (rule.pattern === '务必' ? { ...rule, enabled: 0 } : rule));
  assert.equal(scoreMessage({ type: 'text', text: '务必反馈' }, { rules: switchedOff, direct: true, now: NOW }).score, 0.45);
  // Nothing below zero.
  assert.equal(score('本周五前反馈周报简报', { direct: false, senderFalseAlarms: 9, senderConfirmed: 0 }).score, 0, '0.35 and 0.3 less 0.2, 0.15 and 0.6');
});

test('an answer such as "收到" is nothing, and a notice it says is no to-do loses by it', () => {
  for (const said of ['收到', '收到，谢谢！', '好的收到', 'OK', '嗯嗯，明白了', '不客气']) {
    const answer = score(said);
    assert.deepEqual([answer.clue, answer.score, answer.hits.length], [false, 0, 0], said);
  }
  // Words of an answer with something else said are an answer no longer.
  assert.equal(score('收到，明天交').clue, true);
  assert.equal(score('收到'.repeat(7)).clue, false, 'an answer goes by its words, however often they are said');
  assert.equal(score('收到，请知悉本周五前反馈').clue, true);
  assert.equal(score('好的，我周五回复您，麻烦把材料先发我一份谢谢').clue, true);
  // A negation costs 0.3 each.
  assert.equal(score('本周五前提交周报').score, sum(0.35, 0.3, 0.15, -0.3));
  assert.equal(score('本周五前提交月报简报').score, sum(0.35, 0.3, 0.15, -0.6));
  assert.equal(score('本周五前提交周报').hits.filter((hit) => hit.kind === 'negation').map((hit) => hit.pattern).join(), '周报');
  // A word of acknowledgement the owner adds is read like the built-in ones, and only while it is switched on.
  // (The built-in ones never carry a clue of their own, so only an added word can show the rule at work.)
  const custom = [...RULES, { id: 9001, kind: 'ack', pattern: '无需回复', enabled: 1 }];
  const notAThing = scoreMessage({ type: 'text', text: '无需回复' }, { rules: custom, direct: true, now: NOW });
  assert.deepEqual([notAThing.clue, notAThing.score], [false, 0]);
  const switched = custom.map((rule) => (rule.id === 9001 ? { ...rule, enabled: 0 } : rule));
  const read = scoreMessage({ type: 'text', text: '无需回复' }, { rules: switched, direct: true, now: NOW });
  assert.deepEqual([read.clue, read.score], [true, sum(0.3, 0.15)]);
  // A word of acknowledgement with more said after it is an answer no longer.
  assert.equal(scoreMessage({ type: 'text', text: '无需回复，周五前反馈' }, { rules: custom, direct: true, now: NOW }).clue, true);
});

test('due times in words: today, tomorrow, this Friday, a clock time, a date, the end of the month, before the end of the day, within three days; and what cannot be read is null', () => {
  const due = (text, now = NOW) => parseDue(text, now);
  const said = (text, now) => {
    const read = due(text, now);
    return read === null ? null : [read.at, read.text];
  };
  assert.deepEqual(said('请今天17:00前提交'), [at(9, 17), '今天 17:00'], 'a day and a clock time');
  assert.deepEqual(said('请今天 17：00 前提交'), [at(9, 17), '今天 17:00'], 'a colon of either width');
  assert.deepEqual(said('明天交'), [at(10, 17, 30), '明天'], 'a day without a time is due at the end of the working day');
  assert.deepEqual(said('今天交', at(9, 18)), [at(9, 23, 59), '今天'], 'and at the end of the day once the working day is over');
  assert.deepEqual(said('后天上午9点前报到'), [at(11, 9), '后天 上午9点']);
  assert.deepEqual(said('本周五之前反馈'), [at(11, 17, 30), '本周五']);
  assert.deepEqual(said('本周内反馈'), [at(11, 17, 30), '本周'], 'a week without a day ends on its Friday');
  assert.deepEqual(said('这周五下班前反馈'), [at(11, 17, 30), '这周五 下班前'], 'before the end of the day is half past five');
  assert.deepEqual(said('周五下午3点半前反馈'), [at(11, 15, 30), '周五 下午3点半'], 'the Friday coming');
  assert.deepEqual(said('下周一上午10点开会'), [at(14, 10), '下周一 上午10点']);
  assert.deepEqual(said('下周前反馈'), [at(18, 17, 30), '下周'], 'next week ends on its Friday');
  assert.deepEqual(said('周三前反馈'), [at(9, 17, 30), '周三'], 'the weekday that is today is today, while its day is not over');
  assert.deepEqual(said('周三前反馈', at(9, 18)), [at(16, 17, 30), '周三'], 'and the one coming once it is');
  assert.deepEqual(said('星期三 12点前反馈'), [at(9, 12), '星期三 12点']);
  assert.deepEqual(said('请12月15日上午9点前交'), [at(15, 9), '12月15日 上午9点']);
  assert.deepEqual(said('请12月15号前交'), [at(15, 17, 30), '12月15号']);
  assert.deepEqual(said('截止12月20日'), [at(20, 17, 30), '12月20日'], 'a deadline may be said before its day');
  assert.deepEqual(said('12月20日截止'), [at(20, 17, 30), '12月20日'], 'or after it');
  assert.deepEqual(said('2027年1月5号前交'), [at(5, 17, 30, 0, 2027), '2027年1月5号'], 'with the year');
  assert.deepEqual(said('请1月5日前交'), [new Date(2027, 0, 5, 17, 30).getTime(), '1月5日'], 'a day of a month that is over is of the year coming');
  assert.deepEqual(said('月底前上报'), [at(31, 17, 30), '月底']);
  assert.deepEqual(said('季度末前上报'), [at(31, 17, 30), '季度末']);
  assert.deepEqual(said('年底前完成整改'), [at(31, 17, 30), '年底']);
  assert.deepEqual(said('下班前发我'), [at(9, 17, 30), '下班前']);
  assert.deepEqual(said('请3日内反馈'), [at(12, 17, 30), '3日内'], 'three days from now, to the end of the third');
  assert.deepEqual(said('两个工作日内回复', at(11, 10)), [at(15, 17, 30), '两个工作日内'], 'working days step over a weekend');
  assert.deepEqual(said('5小时内回复'), [at(9, 15), '5小时内']);
  assert.deepEqual(said('两周内反馈'), [at(23, 17, 30), '两周内']);
  assert.deepEqual(said('请17:00前反馈'), [at(9, 17), '17:00'], 'a clock time alone is today');
  assert.deepEqual(said('请19:00前反馈'), [at(9, 19), '19:00']);
  assert.deepEqual(said('请5点前反馈'), [at(9, 17), '5点'], 'a small hour that has gone by, said bare, is its evening twin');
  assert.deepEqual(said('请5点前反馈', at(9, 4)), [at(9, 5), '5点'], 'while it is still ahead it is itself');
  assert.deepEqual(said('今晚8点前反馈'), [at(9, 20), '今晚8点'], 'tonight is today, in the evening');
  assert.deepEqual(said('明天9点30分前交'), [at(10, 9, 30), '明天 9点30分'], 'minutes in words');
  assert.deepEqual(said('明天9点一刻前交'), [at(10, 9, 15), '明天 9点一刻']);
  assert.deepEqual(said('请晚上11点前反馈'), [at(9, 23), '晚上11点']);
  assert.deepEqual(said('明早9点前交'), [at(10, 9), '明早9点'], 'tomorrow morning is tomorrow');
  assert.deepEqual(said('月底前上报', at(31, 18)), [at(31, 17, 30, 0, 2027), '月底'], 'the end of a month that is over is the end of the one coming');
  // What cannot be read says nothing, and is never guessed.
  for (const text of [
    '请查收',
    '之前说过的报表麻烦再看一下',
    '去年的报表',
    '三年前的情况',
    '申请日期：12月3日',
    '会议时间是10点',
    '第3点前半句',
    '请13月40日前交',
    '',
    '    ',
    '请12月10日18:70前交',
  ]) {
    assert.equal(due(text), null, text);
  }
  // What the message said of it is part of the reading: the owner sees the words beside the time.
  assert.equal(due('请本周五 17:00 前提交').text, '本周五 17:00');
  // The reading depends on the clock it is read at.
  assert.deepEqual([due('周五前').at, due('周五前', at(12, 10)).at], [at(11, 17, 30), at(18, 17, 30)]);
});

test('a fingerprint is the same for the same words with other spacing, punctuation and a signature', () => {
  const words = '请于本周五17:00前把安全生产报表发至办公室';
  const same = [
    '请于本周五 17:00 前把安全生产报表发至办公室！',
    `  请于本周五17:00前，把安全生产报表发至办公室。\n\n`,
    `${words}。谢谢！`,
    `${words}\n——张三`,
    `${words}。\n综合部\n联系电话：1234`,
    `${words}\n李四`,
    `${words} @张三 @所有人`,
    `${words} 😀😀`,
  ];
  for (const other of same) {
    assert.equal(fingerprintOf(other), fingerprintOf(words), other);
  }
  // The last line of what was asked is not a signature, though it ends like one.
  assert.equal(fingerprintOf('请于本周五前提交报表\n发给办公室'), fingerprintOf('请于本周五前提交报表发给办公室'));
  // Other words are another fingerprint.
  assert.notEqual(fingerprintOf('请于本周五17:00前把安全月报发至办公室'), fingerprintOf(words));
  assert.notEqual(fingerprintOf('请于本周四17:00前把安全生产报表发至办公室'), fingerprintOf(words));
  assert.equal(fingerprintOf('请于本周五前提交报表\n请于下周一前把安全月报发至办公室'), fingerprintOf('请于本周五前提交报表请于下周一前把安全月报发至办公室'), 'a second thing asked on the last line is words');
  // What comes after a quoted history does not count; the words before it do.
  assert.equal(fingerprintOf(`${words}——原文：上周也说过了`), fingerprintOf(words));
  assert.equal(fingerprintOf(''), sha1(''));
  assert.match(fingerprintOf(words), /^[0-9a-f]{40}$/);
  assert.equal(fingerprintOf(undefined), sha1(''));
});

test('tokens are counted one a Chinese character, one to four of the rest', () => {
  assert.equal(estimateTokens('请查收'), 3);
  assert.equal(estimateTokens('请查收。'), 4, 'a full-width sign counts as one');
  assert.equal(estimateTokens('report'), 2);
  assert.equal(estimateTokens('报表 report'), 2 + 2);
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens(undefined), 0);
});
