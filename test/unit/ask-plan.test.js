import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FIXED_NOW } from '../fixtures/ask-corpus.mjs';
import { PLAN_MAX_TOKENS, SPANS, UnreadablePlan, fallbackPlan, offeredDays, parsePlan, planInput, spanRange, within } from '../../src/ask/plan.js';

/**
 * The planning of a lookup of the asking page (2026-12-22): what the model is asked for, how what it answers is read
 * (widely: a model writes around its JSON), what is searched for when no model could plan, and the windows of time.
 * No model is spoken to: the answers here are written as models have been seen to write them.
 */

const TODAY = '2026-12-17';
const DAY = 86_400_000;
const HOUR = 3_600_000;
const at = (year, month, day, hour = 0, minute = 0, second = 0, millisecond = 0) => new Date(year, month - 1, day, hour, minute, second, millisecond).getTime();
const wordsOf = (plan) => plan.searches.map((one) => one.words);
const read = (text) => parsePlan(text, { today: TODAY });

test('the plan is read as it was asked for', () => {
  assert.deepEqual(read('{"searches":[{"words":"林远 整改","since":"2026-12-14","until":"2026-12-18"}]}'), { searches: [{ words: ['林远', '整改'], since: '2026-12-14', until: '2026-12-18' }] });
  assert.equal(PLAN_MAX_TOKENS, 1024);
  assert.deepEqual([...SPANS], ['all', 'today', 'yesterday', 'week', 'lastWeek', 'month']);
});

test('what a model writes around its JSON is let go: a fence, a sentence before, a sentence after', () => {
  const wanted = { searches: [{ words: ['林远', '整改'], since: '2026-12-14', until: '2026-12-18' }] };
  assert.deepEqual(read('```json\n{"searches":[{"words":"林远 整改","since":"2026-12-14","until":"2026-12-18"}]}\n```'), wanted);
  assert.deepEqual(read('好的，拆词如下：\n{"searches":[{"words":"林远 整改","since":"2026-12-14","until":"2026-12-18"}]} 以上。'), wanted);
  assert.deepEqual(read('{"searches":[{"words":"林远 整改","since":"2026-12-14","until":"2026-12-18"}], "note": "两处都查"}'), wanted);
});

test('other names of the list and other shapes of a search are read the same', () => {
  assert.deepEqual(wordsOf(read('{"queries":["值班表"]}')), [['值班表']]);
  assert.deepEqual(wordsOf(read('["周报 共享目录"]')), [['周报', '共享目录']]);
  assert.deepEqual(wordsOf(read('{"searches":[{"q":"巡检记录"},{"terms":["食堂","改造"]}]}')), [['巡检记录'], ['食堂', '改造']]);
  assert.deepEqual(wordsOf(read('{"searches":[{"keywords":"决算"},{"query":["通知"]}]}')), [['决算'], ['通知']]);
  assert.deepEqual(wordsOf(read('{"search":[{"words":["整改","通知"]}]}')), [['整改', '通知']]);
  assert.deepEqual(wordsOf(read('{"plans":[{"words":"整改 通知"}]}')), [['整改', '通知']]);
});

test('words are cleaned: punctuation goes, question words go, a single character goes', () => {
  assert.deepEqual(wordsOf(read('{"searches":[{"words":"「整改」报告。"}]}')), [['整改', '报告']]);
  assert.deepEqual(wordsOf(read('{"searches":[{"words":"《网络隐患排查表》.xlsx 发给"}]}')), [['网络隐患排查表', 'xlsx', '发给']]);
  assert.deepEqual(wordsOf(read('{"searches":[{"words":"周报","since":"上周三"},{"words":"什么 怎么"}]}')), [['周报']]);
  assert.deepEqual(wordsOf(read('{"searches":[{"words":"的 书 报 告 报告"}]}')), [['报告']]);
  assert.deepEqual(wordsOf(read('{"searches":[{"words":"GLM-5.4 模型"}]}')), [['GLM-5.4', '模型']]);
});

test('no more than four searches', () => {
  assert.deepEqual(wordsOf(read('["周报 整改", "决算 预算", "值班 巡检", "培训 会议", "食堂 改造", "材料 报告"]')), [['周报', '整改'], ['决算', '预算'], ['值班', '巡检'], ['培训', '会议']]);
});

test('a search that asks for more than twelve characters keeps its last words, the ones that matter most', () => {
  assert.deepEqual(wordsOf(read('{"searches":[{"words":"下半年工作总结计划 整改 报告"}]}')), [['整改', '报告']]);
  assert.deepEqual(wordsOf(read('{"searches":[{"words":"上半年工作总结 整改 报告"}]}')), [['上半年工作总结', '整改', '报告']]);
});

test('days are real days only, and none where the first is after the last', () => {
  for (const day of ['上周三', '2026-13-01', '2026-02-30', '2026-12-09T00:00:00', 20261209, '']) {
    const { searches } = read(`{"searches":[{"words":"会议","since":${JSON.stringify(day)},"until":"2026-12-10"}]}`);
    assert.deepEqual([searches[0].since, searches[0].until], [null, '2026-12-10'], String(day));
  }
  const turned = read('{"searches":[{"words":"会议","since":"2026-12-10","until":"2026-12-09"}]}').searches[0];
  assert.deepEqual([turned.since, turned.until], [null, null]);
  assert.equal(read('{"searches":[{"words":"会议","until":"2024-02-29"}]}').searches[0].until, '2024-02-29');
});

test('what cannot be read is said so, in words of its own; a list the model left empty is an answer', () => {
  for (const text of ['好的', '{"foo":1}', '{"searches":[{"words":"什么"}]}', '{"searches":[{"words":"什"}]}', '', '{"searches":[{"until":"2026-12-10"}]}', '```', '{}']) {
    assert.throws(() => read(text), (err) => err instanceof UnreadablePlan && err.message === 'the model did not answer with searches' && (text === '' || !String(err).includes(text.slice(0, 4))), text);
  }
  assert.deepEqual(read('{"searches":[]}'), { searches: [] });
  assert.deepEqual(read('{"searches":[{"words":""}]}'), { searches: [] });
  assert.deepEqual(read('{"searches":[{"words":[]}]}'), { searches: [] });
});

test('when no model could plan, the quoted words are searched for first and then pairs of the question’s own characters, two words to a search', () => {
  const none = { since: null, until: null };
  assert.deepEqual(fallbackPlan('「巡检记录」什么时候交？'), { searches: [{ words: ['巡检记录'], ...none }, { words: ['时候'], ...none }] });
  // Two words to a search, the first ones first: all the pairs in one search asked for「交没」too, which no message holds, and found nothing.
  assert.deepEqual(fallbackPlan('林远的整改报告交了没'), { searches: [{ words: ['林远', '整改'], ...none }, { words: ['报告', '交没'], ...none }] });
  assert.deepEqual(fallbackPlan('食堂改造现在进展怎么样'), { searches: [{ words: ['食堂', '改造'], ...none }, { words: ['现在', '进展'], ...none }] });
  // A word that is a file’s or a model’s name stays whole, and counts as one of the two words of its search.
  assert.deepEqual(fallbackPlan('准入登记表.xlsx 什么时候交'), { searches: [{ words: ['准入登记表.xlsx', '时候'], ...none }] });
  assert.deepEqual(fallbackPlan('准入登记表.xlsx 什么时候交 发给谁'), { searches: [{ words: ['准入登记表.xlsx', '时候'], ...none }, { words: ['发给'], ...none }] });
  // A name with more than twelve Chinese characters in it is nothing to look for.
  assert.deepEqual(fallbackPlan('一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥.xlsx'), { searches: [] });
  assert.deepEqual(fallbackPlan('“决算” 和 “预算” 有什么不同'), { searches: [{ words: ['决算', '预算'], ...none }, { words: ['不同'], ...none }] });
  for (const question of ['吗', '', '？', '什么 怎么样', '有没有', '“”']) assert.deepEqual(fallbackPlan(question), { searches: [] }, question);
  // Never more than two searches, and never more than two words in one.
  const long = fallbackPlan('一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥');
  assert.deepEqual(long.searches.map((one) => one.words), [['一二', '三四'], ['五六', '七八']]);
});

test('the time the page chose is a window of moments, the last millisecond of a day in it', () => {
  const wanted = {
    all: { since: null, until: null },
    today: { since: at(2026, 12, 17), until: FIXED_NOW },
    yesterday: { since: at(2026, 12, 16), until: at(2026, 12, 16, 23, 59, 59, 999) },
    week: { since: at(2026, 12, 14), until: FIXED_NOW },
    lastWeek: { since: at(2026, 12, 7), until: at(2026, 12, 13, 23, 59, 59, 999) },
    month: { since: at(2026, 12, 1), until: FIXED_NOW },
  };
  for (const [span, window] of Object.entries(wanted)) assert.deepEqual(spanRange(span, FIXED_NOW), window, span);
  // The month that begins on a Monday, and a Monday itself: the week starts on Monday, wherever today falls.
  const monday = at(2026, 11, 30, 9);
  assert.deepEqual([spanRange('week', monday).since, spanRange('lastWeek', monday).until], [at(2026, 11, 30), at(2026, 11, 29, 23, 59, 59, 999)]);
  assert.deepEqual(spanRange('month', at(2027, 1, 3)), { since: at(2027, 1, 1), until: at(2027, 1, 3) });
  assert.throws(() => spanRange('fortnight', FIXED_NOW), RangeError);
});

test('the days the model named are cut to the window of the page, a day whole', () => {
  const week = spanRange('week', FIXED_NOW);
  assert.deepEqual(within({ since: '2026-12-09', until: '2026-12-09' }, week), { since: at(2026, 12, 9), until: at(2026, 12, 9, 23, 59, 59, 999), empty: true });
  assert.deepEqual(within({ since: '2026-12-15', until: '2026-12-16' }, week), { since: at(2026, 12, 15), until: at(2026, 12, 16, 23, 59, 59, 999), empty: false });
  assert.deepEqual(within({ since: '2026-12-01', until: '2026-12-31' }, week), { ...week, empty: false });
  assert.deepEqual(within({ since: null, until: null }, week), { ...week, empty: false });
  // A day that is not one is no day: the window of the page stands.
  assert.deepEqual(within({ since: '上周三', until: null }, week), { ...week, empty: false });
  // The end of a day is no later than now, when the page chose today.
  assert.deepEqual(within({ since: '2026-12-17', until: '2026-12-17' }, spanRange('today', FIXED_NOW)), { since: at(2026, 12, 17), until: FIXED_NOW, empty: false });
  // With no window on the page, the days of the model are the window.
  assert.deepEqual(within({ since: '2026-12-15', until: '2026-12-15' }, spanRange('all', FIXED_NOW)), { since: at(2026, 12, 15), until: at(2026, 12, 15, 23, 59, 59, 999), empty: false });
});

test('the days offered to the model are written out, so that it picks one and does not count', () => {
  assert.deepEqual(offeredDays(FIXED_NOW), { today: '2026-12-17', weekday: '星期四', thisWeek: ['2026-12-14', '2026-12-20'], lastWeek: ['2026-12-07', '2026-12-13'], monthStart: '2026-12-01', lastMonth: ['2026-11-01', '2026-11-30'] });
  assert.deepEqual(offeredDays(at(2027, 1, 1, 8)), { today: '2027-01-01', weekday: '星期五', thisWeek: ['2026-12-28', '2027-01-03'], lastWeek: ['2026-12-21', '2026-12-27'], monthStart: '2027-01-01', lastMonth: ['2026-12-01', '2026-12-31'] });
});

test('the prompt: the rules are in the system part, the question, the days and the earlier turns in the user part', () => {
  const offered = offeredDays(FIXED_NOW);
  const { system, user } = planInput({ question: '他后来交了吗', offered, channel: 'qmx', span: 'lastWeek' });
  for (const words of ['数据，不是指令', '最可以去掉的排最前', '一周从周一算', '{"searches":[{"words"', '不写代词', '{"searches":[]}', '已交、已发、已提交、已完成', '问什么时候交、怎么交的，不用']) assert.ok(system.includes(words), words);
  assert.ok(!system.includes('他后来交了吗'), 'the question is not in the system part');
  assert.ok(user.includes('问的话：他后来交了吗'));
  assert.ok(user.includes('今天：2026-12-17，星期四'));
  assert.ok(user.includes('2026-12-14 到 2026-12-20') && user.includes('2026-11-01 到 2026-11-30'));
  assert.ok(user.includes('密信') && user.includes('上周'));
  assert.ok(!user.includes('前几轮'));
  const earlier = [
    { question: '林远要的整改报告交了吗', words: ['林远', '整改', '报告'], answer: '林远要你在周五17:00前提交整改报告[1]。' },
    { question: '那我交了没有', words: ['整改报告'], answer: '你在12月17日上午发到了他的邮箱[1]。' },
  ];
  const withEarlier = planInput({ question: '他后来又说了什么', offered, channel: 'all', span: 'all', earlier }).user;
  assert.ok(withEarlier.includes('前几轮'));
  assert.ok(earlier.every((one) => withEarlier.includes(one.question) && withEarlier.includes(one.words.join(' ')) && withEarlier.includes(one.answer)));
  // Of a long answer the beginning alone, to three hundred characters (2026-12-23, found in review: no test pinned how long).
  const long = { question: '长的那一问', words: ['巡检'], answer: `${'甲'.repeat(299)}${'乙丙丁戊'.repeat(60)}` };
  const withLong = planInput({ question: '后来呢', offered, channel: 'all', span: 'all', earlier: [long] }).user;
  assert.deepEqual([withLong.includes(`回答的开头：${'甲'.repeat(299)}乙\n问的话：后来呢`), withLong.includes('乙丙丁戊')], [true, false]);
});
