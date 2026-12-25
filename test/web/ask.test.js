import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ApiError } from '../../web/src/lib/api.ts';
import {
  CHANNELS,
  DRAFT_WORDS,
  FALLBACK_NOT_FOUND,
  linesOf,
  lineKind,
  lookupTitle,
  MOST_QUESTION_CHARACTERS,
  NOT_A_LOOKUP,
  NOT_FOUND,
  PERIODS,
  periodRange,
  realDay,
  daysBetween,
  requestFor,
  scopeWords,
  sendsOnEnter,
  SPANS,
  summaryTitle,
  tooLong,
  copyText,
  usageWords,
  turnWords,
  waitingWords,
  failureWords,
  toldFor,
  shownLine,
  shownWhole,
  toDoWords,
  lookedAt,
  hadDayMiss,
  DAY_MISS_WORDS,
  refusalOf,
  INVALID_WORDS,
} from '../../web/src/lib/ask.ts';
import { backTo, cameFrom, readHash } from '../../web/src/lib/hashState.ts';
import { refusalWords } from '../../web/src/lib/todos.ts';
import { FIXED_NOW } from '../fixtures/ask-corpus.mjs';

// The asking page (2026-12-22): what it works out itself (times, words, what a turn is sent with), the address it
// leads from and back to, and the wiring of its parts read in the source. The look was walked through in a real browser.

const read = (path) => readFileSync(new URL(`../../web/src/${path}`, import.meta.url), 'utf8');
const text = (value) => ({ text: value });
const marks = (...numbers) => ({ marks: numbers });
/** The text a `YYYY-MM-DD` day is written with at a moment. */
const dayAt = (at) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

test('the choices of the page: the times a lookup may be narrowed to, the channels, and the periods of a summary', () => {
  assert.deepEqual(SPANS.map((one) => one.value), ['all', 'today', 'yesterday', 'week', 'lastWeek', 'month']);
  assert.deepEqual(SPANS.map((one) => one.label), ['不限', '今天', '昨天', '本周', '上周', '本月']);
  assert.deepEqual(CHANNELS.map((one) => [one.value, one.label]), [['all', '全部渠道'], ['wecom', '企微'], ['mail', '邮件'], ['qmx', '密信']]);
  assert.deepEqual(PERIODS.map((one) => one.label), ['今天', '昨天', '本周', '上周', '本月', '自定义']);
});

test('the days a period holds: this week is Monday to today, last week Monday to Sunday, a month begins on the first', () => {
  const custom = { since: '', until: '' };
  assert.deepEqual(periodRange('week', FIXED_NOW, custom), { since: '2026-12-14', until: '2026-12-17' });
  assert.deepEqual(periodRange('lastWeek', FIXED_NOW, custom), { since: '2026-12-07', until: '2026-12-13' });
  assert.deepEqual(periodRange('today', FIXED_NOW, custom), { since: '2026-12-17', until: '2026-12-17' });
  assert.deepEqual(periodRange('yesterday', FIXED_NOW, custom), { since: '2026-12-16', until: '2026-12-16' });
  assert.deepEqual(periodRange('month', FIXED_NOW, custom), { since: '2026-12-01', until: '2026-12-17' });
  // The week begins on Monday wherever today falls: on a Sunday it is six days, and on a Monday one.
  const sunday = new Date(2026, 11, 20).getTime();
  assert.deepEqual(periodRange('week', sunday, custom), { since: '2026-12-14', until: '2026-12-20' });
  const monday = new Date(2027, 0, 4).getTime();
  assert.deepEqual([periodRange('week', monday, custom), periodRange('lastWeek', monday, custom), periodRange('month', monday, custom)], [{ since: '2027-01-04', until: '2027-01-04' }, { since: '2026-12-28', until: '2027-01-03' }, { since: '2027-01-01', until: '2027-01-04' }]);
  // The custom time: two real days, the last no later than today, and sixty-two at the most.
  assert.deepEqual(periodRange('custom', FIXED_NOW, { since: '2026-12-01', until: '2026-12-10' }), { since: '2026-12-01', until: '2026-12-10' });
  assert.deepEqual(periodRange('custom', FIXED_NOW, { since: '2026-10-17', until: '2026-12-17' }), { since: '2026-10-17', until: '2026-12-17' }, 'sixty-two days');
  for (const wrong of [{ since: '2026-02-30', until: '2026-12-01' }, { since: '2026-10-16', until: '2026-12-17' }, { since: '2026-12-10', until: '2026-12-18' }, { since: '2026-12-10', until: '2026-12-05' }, { since: '', until: '2026-12-10' }]) {
    assert.equal(periodRange('custom', FIXED_NOW, wrong), null, JSON.stringify(wrong));
  }
  // Every period ends no later than today, whatever the clock.
  for (const one of PERIODS) if (one.value !== 'custom') assert.ok(periodRange(one.value, Date.now(), custom).until <= dayAt(Date.now()), one.value);
  assert.deepEqual([realDay('2026-12-17'), realDay('2026-02-30'), realDay('20261217'), realDay(''), realDay(20261217)], [true, false, false, false, false]);
  assert.deepEqual([daysBetween('2026-12-14', '2026-12-17'), daysBetween('2026-12-17', '2026-12-17'), daysBetween('2026-11-28', '2026-12-03')], [4, 1, 6]);
});

test('what a question is called: a summary by its time, a lookup by the first thirty of what was asked', () => {
  assert.equal(summaryTitle('2026-12-15', '2026-12-19'), '总结 12月15日到19日');
  assert.equal(summaryTitle('2026-12-15', '2026-12-15'), '总结 12月15日');
  assert.equal(summaryTitle('2026-11-28', '2026-12-03'), '总结 11月28日到12月3日');
  assert.equal(summaryTitle('2026-12-29', '2027-01-02'), '总结 12月29日到1月2日');
  assert.equal(lookupTitle('  周编造让我发什么给他？\n'), '周编造让我发什么给他？');
  assert.equal(lookupTitle('字'.repeat(40)), '字'.repeat(30));
  assert.equal(lookupTitle('一 二'), '一 二');
});

test('what stands over a turn: the first of a summary by its time, a revision and a lookup by what was typed', () => {
  const summary = { kind: 'summary', question: '', request: { kind: 'summary', since: '2026-12-21', until: '2026-12-22' } };
  assert.equal(turnWords(summary, true), '总结 12月21日到22日');
  // The workbench keeps the time of the first turn on a revision too; what was typed is what stands over a revision.
  assert.equal(turnWords({ ...summary, question: '再短一点' }), '再短一点');
  assert.equal(turnWords({ ...summary, question: '把报值班表这件事加进去' }), '把报值班表这件事加进去');
  // A note typed with the first draft is not shown either: the time is.
  assert.equal(turnWords({ ...summary, question: '给领导看' }, true), '总结 12月21日到22日');
  // A lookup: what was asked, first or not.
  const lookup = { kind: 'lookup', question: '周编造让我发什么给我？', request: { kind: 'lookup', channel: 'all', span: 'all' } };
  assert.deepEqual([turnWords(lookup, true), turnWords(lookup)], ['周编造让我发什么给我？', '周编造让我发什么给我？']);
  // The thread tells its first turn from the others.
  const thread = read('pages/ask/ThreadView.tsx');
  assert.match(thread, /turns\.map\(\(turn, at\) =>/u);
  assert.match(thread, /first=\{at === 0\}/u);
  assert.match(thread, /turnWords\(turn, first\)/u);
});

test('where the focus goes when a turn is sent: into the new box when a question is begun, into the box that stays when a turn is added to the question that is open, to the turn that is asked again', () => {
  const composer = read('pages/ask/Composer.tsx');
  // The box is asked for the focus when a question is begun (it is made anew then), and only then. Asked for a turn
  // added to the question that is open, the request waited for the next time a box was made and took the focus from
  // wherever the owner had put it (seen in the walk of 2026-12-22: the row of the history just opened). The box that
  // stays takes the focus itself: its button is disabled once the box is empty, and what is disabled loses the focus.
  assert.match(composer, /if \(begins\) askFocus\(\);\s+else box\.current\?\.focus\(\);/u);
  assert.equal((composer.match(/askFocus\(\);/gu) ?? []).length, 1);
  // Of the turns that were added, only one that asks a failed turn again is where the focus goes: the button that asked
  // for it is gone. A turn the owner sent from the box leaves the focus where the owner put it, in the box for the turn after.
  const page = read('pages/ask/AskPage.tsx');
  assert.match(page, /last\.retryOf !== undefined\) document\.getElementById\(`turn-\$\{last\.id\}`\)\?\.focus/u);
  assert.equal((page.match(/getElementById\(`turn-\$\{added\.at\(-1\)\?\.id\}`\)/gu) ?? []).length, 0);
});

test('where a question was looked for, in words: the channel, the time, and the day a stretch of days begins on', () => {
  assert.equal(scopeWords({ channel: 'all', span: 'week' }, FIXED_NOW), '找过的范围：全部渠道，本周（12 月 14 日起）');
  assert.equal(scopeWords({ channel: 'wecom', span: 'lastWeek' }, FIXED_NOW), '找过的范围：企微，上周（12 月 7 日起）');
  assert.equal(scopeWords({ channel: 'mail', span: 'month' }, FIXED_NOW), '找过的范围：邮件，本月（12 月 1 日起）');
  assert.equal(scopeWords({ channel: 'qmx', span: 'today' }, FIXED_NOW), '找过的范围：密信，今天');
  assert.equal(scopeWords({ channel: 'all', span: 'all' }, FIXED_NOW), '找过的范围：全部渠道，不限');
});

test('what is said while a turn waits, and when it fails', () => {
  assert.equal(waitingWords({ status: 'waiting', ahead: 2 }), '排队中，前面还有 2 轮。');
  assert.equal(waitingWords({ status: 'waiting', ahead: 0 }), '排队中，前面还有 1 轮。');
  assert.equal(waitingWords({ status: 'working', ahead: 0 }), '正在答，慢的模型要一两分钟。可以先离开，答完留在历史里。');
  assert.deepEqual([waitingWords({ status: 'done', ahead: 0 }), waitingWords({ status: 'failed', ahead: 0 })], [null, null]);
  assert.deepEqual(failureWords('restarted'), { text: '工作台重启了，这一轮没有答完。', again: true, link: null });
  assert.deepEqual(failureWords('failed'), { text: '几个模型都没答上，这一轮不占次数。', again: true, link: null });
  assert.deepEqual(failureWords('unreadable'), { text: '模型答的东西读不出来。', again: true, link: null });
  assert.deepEqual(failureWords('too long'), { text: '回答超出了模型的输出上限。把格式里的字数改小，或者把问题问得窄一点。', again: false, link: null });
  assert.deepEqual(failureWords('no model'), { text: '清单里没有管问答的模型。', again: false, link: 'system' });
  assert.deepEqual(failureWords('ask limit'), { text: '今天的问答额度用完了（轮数或 token）。明天再来，或者在问答设置里调高。', again: false, link: 'settings' });
  // One that is not known is said so, and may be asked again.
  assert.deepEqual(failureWords(''), { text: '这一轮没有答上。', again: true, link: null });
});

test('what a turn is sent with: a lookup with its channel and time; a summary with its time, or none at all where it revises the summary of its thread', () => {
  const choices = { channel: 'mail', span: 'week', period: 'custom', custom: { since: '2026-12-01', until: '2026-12-10' }, now: FIXED_NOW };
  assert.deepEqual(requestFor('lookup', choices, null), { kind: 'lookup', channel: 'mail', span: 'week' });
  // In the thread of a summary it is a revision: the time is the first turn's.
  assert.deepEqual(requestFor('summary', choices, { kind: 'summary' }), { kind: 'summary' });
  // Asked for in the thread of a lookup, or with no thread open, the summary brings its own time.
  assert.deepEqual(requestFor('summary', choices, { kind: 'lookup' }), { kind: 'summary', since: '2026-12-01', until: '2026-12-10' });
  assert.deepEqual(requestFor('summary', { ...choices, period: 'week' }, null), { kind: 'summary', since: '2026-12-14', until: '2026-12-17' });
  // A time that is not one is nothing to send.
  assert.equal(requestFor('summary', { ...choices, custom: { since: '2026-02-30', until: '2026-12-10' } }, null), null);
});

test('Enter sends where there is a mouse and a keyboard, and only the button does under a finger; a text is held to its length in characters', () => {
  assert.deepEqual([sendsOnEnter(true), sendsOnEnter(false)], [true, false]);
  assert.deepEqual([tooLong('字'.repeat(500), 500), tooLong('字'.repeat(501), 500), tooLong('', 1)], [false, true, false]);
  assert.equal(MOST_QUESTION_CHARACTERS, 500);
});

test('the refusals of the asking page in words', () => {
  assert.equal(refusalWords(new ApiError(409, 'ask busy')), '这一问的上一轮还没答完，等它答完再问。');
  assert.equal(refusalWords(new ApiError(409, 'ask limit')), '今天的问答额度用完了。明天再来，或者在问答设置里调高。');
  assert.equal(refusalWords(new ApiError(409, 'ask no model')), '清单里没有管问答的模型。');
  assert.equal(refusalWords(new ApiError(409, 'ask full')), '这一问已经 30 轮了，另起一问接着说。');
});

test('a conversation led to from the asking page comes back to it, at the question and the turn it left', () => {
  assert.equal(cameFrom({ from: '/ask' }), '/ask');
  assert.equal(backTo(readHash('#around=9&from=/ask&thread=12&turn=45')), '/ask#thread=12&turn=45');
  assert.equal(backTo(readHash('#around=9&from=/ask&thread=12')), '/ask#thread=12');
  // A page that is not one of these still leads back to the inbox.
  assert.equal(cameFrom({ from: '/system' }), null);
  assert.equal(backTo({ around: '77', from: '/system' }), '/inbox');
  // The question's own alone (the message it was led to, the page it was led from) is left out.
  assert.equal(backTo({ around: '9', from: '/ask' }), '/ask');
});

test('the usage of the day in words, against the allowance; a number and its 万 are not parted by the end of a line', () => {
  // On a phone the line is folded (walked on 2026-12-22): a space that does not break keeps 「50 万」 together.
  const tight = '\u00a0';
  assert.equal(usageWords({ asks: 7, tokens: 104_000 }, { dailyAsks: 50, dailyTokens: 500_000 }), `今天问了 7 轮（上限 50），用了 10.4${tight}万 token（上限 50${tight}万）`);
  assert.equal(usageWords({ asks: 0, tokens: 900 }, { dailyAsks: 20, dailyTokens: 50_000 }), `今天问了 0 轮（上限 20），用了 900 token（上限 5${tight}万）`);
  assert.equal(usageWords({ asks: 1, tokens: 1_234_567 }, { dailyAsks: 200, dailyTokens: 2_000_000 }), `今天问了 1 轮（上限 200），用了 123.5${tight}万 token（上限 200${tight}万）`);
  assert.ok(!/ \u4e07|\u4e07 token/u.test(usageWords({ asks: 1, tokens: 104_000 }, { dailyAsks: 50, dailyTokens: 500_000 }).replace(/10\.4\u00a0万/u, '')), 'no breakable space before 万');
});

test('the format of the summaries is a box of six rows, not a field of one line', () => {
  const settings = read('pages/ask/AskSettings.tsx');
  const box = settings.split('\n').find((line) => line.includes('<textarea'));
  // Walked on 2026-12-22: the box had the fixed height of a one-line field (44 on a phone, 36 otherwise) and two of its rows showed.
  assert.match(box, /rows=\{6\}/u);
  assert.match(box, /className=\{`\$\{BOX\} /u, 'the class of a box, not of a field');
  const declared = settings.split('\n').find((line) => line.startsWith('const BOX ='));
  assert.doesNotMatch(declared, /(?<![\w-])h-(?:11|9)(?![\w-])/u, 'no height fixed to one line');
  assert.match(declared, /md:min-h-9/u);
});

test('the sheet of the history on a phone closes when a question is opened from it', () => {
  // Walked on 2026-12-22 at 375: the question opened behind the sheet, which stayed and covered it.
  const page = read('pages/ask/AskPage.tsx');
  assert.match(page, /useEffect\(\(\) => \{\s+setHistoryOpen\(false\);\s+\}, \[location\.hash\]\);/u);
});

test('a summary is cut into its lines, and each line is known for what it is: a line that cites, a heading, the workbench’s own "nothing", or a line without a source', () => {
  const parts = [text('完成：核实了报表的合计数。'), marks(3), text('\n在做：提交整改报告。'), marks(9), text('\n下周计划：\n需要协调：')];
  const lines = linesOf(parts);
  assert.deepEqual(lines, [[text('完成：核实了报表的合计数。'), marks(3)], [text('在做：提交整改报告。'), marks(9)], [text('下周计划：')], [text('需要协调：')]]);
  assert.deepEqual(lines.map(lineKind), ['cited', 'cited', 'heading', 'heading']);
  // Two numbers in a row on one line, and a line that says nothing.
  assert.deepEqual(linesOf([marks(1), marks(2), text(' 都说了。'), text('\n\n后来：')]), [[marks(1), marks(2), text(' 都说了。')], [], [text('后来：')]]);
  assert.deepEqual([lineKind([]), lineKind([marks(1), marks(2), text(' 都说了。')]), lineKind([text('后来：')])], ['blank', 'cited', 'heading']);
  // A line that says something and cites nothing is left out of what is shown; the workbench's own "nothing" is shown, with its full stop or without.
  assert.deepEqual([lineKind([text('完成：核实了报表合计数。')]), lineKind([text('需要协调：这段时间没有。')]), lineKind([text('这段时间没有。')]), lineKind([text('下周计划：这段时间没有')]), lineKind([text('需要协调： 这段时间没有。')])], ['dropped', 'nothing', 'nothing', 'nothing', 'nothing']);
  // A line that begins with "nothing" and goes on is not the workbench's "nothing".
  assert.equal(lineKind([text('这段时间没有收到回复。')]), 'dropped');
  // A heading a model writes without its colon is a heading all the same: a few words alone, no mark of a sentence in
  // it, not an item of a list. A short line that says something is left out.
  assert.deepEqual(['完成', '一、下周要做的事', '下周计划（21 日起）'].map((words) => lineKind([text(words)])), ['heading', 'heading', 'heading']);
  assert.deepEqual(['总的来说这一周推进顺利。', '1. 整理了会议纪要', '核对了报表合计数，下周继续跟进', '整理了会议纪要并发给了林远审阅请他周五以前回复确认以后归档留底备查'].map((words) => lineKind([text(words)])), ['dropped', 'dropped', 'dropped', 'dropped']);
  // What is copied is what is shown, without the numbers: the line without a source is not copied.
  assert.equal(copyText(lines), '完成：核实了报表的合计数。\n在做：提交整改报告。\n下周计划：\n需要协调：');
  assert.equal(copyText(linesOf([text('完成：核实了报表的合计数。'), marks(3), text('\n在做：交了材料。'), text('\n需要协调：这段时间没有。')])), '完成：核实了报表的合计数。\n需要协调：这段时间没有。');
  // A summary where every line lacks its source copies nothing.
  assert.equal(copyText(linesOf([text('完成：核实了报表合计数。'), text('\n在做：交了材料。')])), '');
});

test('the sentences of the workbench’s own that an answer may be', () => {
  assert.equal(NOT_FOUND, '没找到相关的消息。换个说法，或者写上人名、文件名、项目名再试。');
  assert.match(FALLBACK_NOT_FOUND, /这次模型没有把问题拆成词/u);
  assert.equal(NOT_A_LOOKUP, '这个我只能在消息里查。');
  assert.match(DRAFT_WORDS, /这是草稿/u);
});

test('the page reads the overview and the open question, hears the events, and keeps the skeleton of the inbox', () => {
  const page = read('pages/ask/AskPage.tsx');
  assert.match(page, /useApi<AskOverview>\('\/api\/ask'\)/);
  assert.match(page, /\/api\/ask\/threads\//);
  assert.match(page, /useRefreshOn\('ask',/);
  assert.match(page, /useRefreshOn\(STREAM_OPENED,/);
  // As tall as the window: the turns scroll in their own column, and what is typed does not scroll.
  assert.match(page, /h-\[calc\(100dvh-5\.5rem-env\(safe-area-inset-bottom\)\)\]/);
  assert.match(page, /lg:h-\[calc\(100dvh-2\.5rem\)\]/);
  // Two columns from the content's own width (a container query), measured too, for what is drawn differently.
  assert.match(page, /className="@container /);
  assert.match(page, /@3xl:grid-cols-\[/);
  assert.match(page, /useWidth</);
  // An address that names a time to summarise only fills the page in; nothing is sent until the owner presses. The
  // effect of an arrival is exactly these two calls (2026-12-23: the pin before looked for two names that were never in the source).
  assert.match(page, /hash\.summary/);
  assert.match(page, /useEffect\(\(\) => \{\s+if \(summary === undefined\) return;\s+arriveSummary\(summary\);\s+refill\(\);\s+\}, \[summary, refill\]\);/u);
  assert.equal((page.match(/change\.run(?:<[^>]+>)?\('POST'/gu) ?? []).length, 1, 'the only POST of the page is a retry: a question is sent from the composer alone');
  // The question is in the address by its number alone; what was asked never is.
  assert.match(page, /thread: String\(/);
});

test('the navigation has the asking page as its fifth place, and six squares on a phone', () => {
  const shell = read('shell/AppShell.tsx');
  assert.match(shell, /\{ to: '\/ask', label: '问答', icon: 'ask' \}/);
  assert.match(shell, /grid-cols-6/);
  // The page is as tall as the window: it keeps no room at the foot for the navigation.
  assert.match(shell, /isAt\(location\.pathname, '\/ask'\) \? '' : 'pb-24 lg:pb-10'/);
  assert.match(read('App.tsx'), /<Route path="ask" element=\{<AskPage \/>\} \/>/);
  // What the other pages say there is, now says the asking page too.
  assert.match(read('pages/PlaceholderPage.tsx'), /看板、待办、信息、搜索、问答、分类、联系人和系统页/);
});

test('the box where a question is typed: nothing is filled in by the browser, the Enter of an input method is no Enter, and the button that sends waits while a turn is answered', () => {
  const composer = read('pages/ask/Composer.tsx');
  const inputs = composer.match(/<input\b[\s\S]*?\/>/g) ?? [];
  const areas = composer.match(/<textarea\b[\s\S]*?>/g) ?? [];
  assert.ok(inputs.length + areas.length >= 3, `${inputs.length + areas.length} fields take text`);
  for (const field of [...inputs, ...areas]) assert.match(field, /autoComplete="off"/);
  // Three guards: the composing itself, the flag of the event, and the Enter that follows the end of a composition at once.
  assert.match(composer, /onCompositionStart=/);
  assert.match(composer, /isComposing/);
  assert.match(composer, /COMPOSED_GRACE_MS = 100/);
  assert.match(composer, /aria-disabled=\{/);
  assert.equal(/<form|\bonSubmit=/u.test(composer), false, 'nothing is sent by the browser on its own');
  assert.equal(/\bstyle=/u.test(composer), false, 'nothing is styled inline');
});

test('an answer is plain text: no markup of the page is made of it, and no address in it is a link', () => {
  const view = read('pages/ask/ThreadView.tsx');
  assert.equal(/dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML/u.test(view), false);
  assert.equal(/<a\s+href=/u.test(view), false);
  assert.match(view, /whitespace-pre-wrap/);
  // The way to try again, and the places its failures lead to.
  assert.match(view, /再试一次/);
  assert.match(view, /删掉这一问/);
});

test('on a phone the copy button is forty-four wide and high like everything else that can be pressed, and the way back from a conversation puts the focus on the row it led from', () => {
  const view = read('pages/ask/ThreadView.tsx');
  // Measured in the walk of 2026-12-22 at 375 and at 390: the copy button was 40 by 16.
  assert.match(view, /className="-mx-2 -my-3 flex min-h-11 min-w-11 items-center justify-center shrink-0 px-2 py-3 text-xs text-muted hover:bg-active hover:text-ink md:mx-0 md:my-0 md:min-h-0 md:min-w-0 md:py-0"/u);
  // A row led away from is remembered by its question and its turn: the way back, which names the question and the turn alone (as the design writes it), puts the focus on that row.
  const sources = read('pages/ask/Sources.tsx');
  assert.match(sources, /onClick=\{\(\) => rowLedFrom\(turn\.threadId, turn\.id, row\.n\)\}/u);
  const page = read('pages/ask/AskPage.tsx');
  assert.match(page, /ledFromRow\(\)/u);
});

test('a number in an answer is a button, and a source is one whole row that leads to its conversation and back', () => {
  const sources = read('pages/ask/Sources.tsx');
  assert.match(sources, /aria-label=\{`出处 \$\{/);
  assert.match(sources, /<button\s+type="button"/);
  // No cross of the page's own closes anything here, and nothing is styled inline.
  assert.equal(/[✕✗×]/u.test(sources), false);
  assert.equal(/\bstyle=/u.test(sources), false);
  const links = [...sources.matchAll(/<Link\s+to=\{`([^`]+)`\}/g)].map((one) => one[1]);
  assert.ok(links.length >= 2, `${links.length} kinds of link`);
  for (const link of links) assert.match(link, /^\/(?:c\/|todos)/);
  assert.ok(links.some((link) => link.startsWith('/c/') && link.includes('from: \'/ask\'') && link.includes('thread') && link.includes('turn')));
  assert.ok(links.some((link) => link.startsWith('/todos#')));
});

test('a burst of the stream’s words: every word counts for the question that is open, not the last alone (2026-12-23)', () => {
  // Found in review on 2026-12-23: the end of a turn and the beginning of the next are said in the same instant; the page kept the last alone, and the open question went on saying 「正在答」 after its answer was written.
  const endOfA = { what: 'turn', thread: 1, turn: 10 };
  const startOfB = { what: 'turn', thread: 2, turn: 11 };
  assert.deepEqual([toldFor([endOfA, startOfB], 1), toldFor([endOfA, startOfB], 2), toldFor([startOfB], 1), toldFor([], 1), toldFor([endOfA, startOfB], null)], ['again', 'again', null, null, null]);
  assert.deepEqual([toldFor([{ what: 'removed', thread: 1 }, startOfB], 1), toldFor([endOfA, { what: 'removed', thread: 1 }], 1), toldFor([{ what: 'removed', thread: 2 }], 1)], ['gone', 'gone', null]);
  const page = read('pages/ask/AskPage.tsx');
  assert.match(page, /told\.current\.push\(data\);/u);
  assert.match(page, /const forOpen = toldFor\(burst, openNow\.current\);/u);
  assert.doesNotMatch(page, /told\.current = data;/u);
});

test('a turn added to the question that is open is read again the moment it is kept, as a turn asked again is (2026-12-23)', () => {
  // Found in review on 2026-12-23: the address was set to the one the page was already at, and nothing was read again; while another turn was answered, the new turn was not shown until that one ended.
  const page = read('pages/ask/AskPage.tsx');
  assert.match(page, /onSent=\{\(\) => \{\s+onSent\(\);[\s\S]{0,300}?read\.reload\(\);/u);
});

test('a draft where no line cites anything is shown whole, with the reminder above it, and is copied whole (2026-12-23)', () => {
  // Found in review on 2026-12-23: the design says such a draft is shown whole; the page replaced every line that says something by 「没有依据，已略去」, and copied nothing.
  const draft = linesOf([text('完成：核实了报表的合计数。'), text('\n在做：提交整改报告。'), text('\n需要协调：这段时间没有。')]);
  assert.deepEqual([draft.map((line) => shownLine(line, false)), draft.map((line) => shownLine(line, true))], [[false, false, true], [true, true, true]]);
  assert.equal(copyText(draft, true), '完成：核实了报表的合计数。\n在做：提交整改报告。\n需要协调：这段时间没有。');
  assert.equal(copyText(draft), '需要协调：这段时间没有。', 'where something is cited, a line without a source is left out as before');
  assert.deepEqual([shownWhole({ cited: [] }), shownWhole({ cited: [2] })], [true, false]);
  const view = read('pages/ask/ThreadView.tsx');
  assert.match(view, /if \(kind === 'dropped' && !whole\)/u);
  assert.match(view, /copyText\(linesOf\(turn\.parts\), shownWhole\(turn\.sources\)\)/u);
});

test('a to-do’s state is said in the page’s words (an expired or a merged one too), and where nothing is cited the messages that were looked at are listed, a follow-up’s included (2026-12-23)', () => {
  const row = (status) => ({ id: 1, title: '甲', status, dueText: '', assignee: '' });
  assert.deepEqual(['done', 'pending', 'active', 'snoozed', 'cancelled', 'expired', 'merged', 'dismissed'].map((status) => toDoWords(row(status))), ['已完成', '待确认', '开着', '延后', '已取消', '已过期', '已合并', '已忽略']);
  assert.equal(toDoWords({ ...row('active'), dueText: '周五前', assignee: '林远' }), '开着，截止 周五前，派给 林远');
  const message = (id) => ({ id, kind: 'message', n: id, conversationId: 1, channel: 'wecom', conversationTitle: '甲', convType: 'group', sender: '乙', sentAt: 0, text: '', revoked: false });
  assert.deepEqual(lookedAt({ messages: [], around: [], earlier: [message(4), message(5)], todos: [], none: true }).map((one) => one.id), [4, 5]);
  assert.deepEqual(lookedAt({ messages: [message(1), message(2)], around: [], earlier: [message(4)], todos: [], none: true }).map((one) => one.id), [1, 2, 4]);
  const sources = read('pages/ask/Sources.tsx');
  assert.match(sources, /lookedAt\(turn\.sources\)\.map\(\(row\) =>/u);
});

test('where the days the model named held nothing, the page says so of the messages that were found without them (2026-12-23)', () => {
  assert.deepEqual([hadDayMiss({ kind: 'lookup', channel: 'all', span: 'all', dayMiss: true }), hadDayMiss({ kind: 'lookup', channel: 'all', span: 'all' }), hadDayMiss({ kind: 'summary', since: '2026-12-14', until: '2026-12-17' })], [true, false, false]);
  assert.match(DAY_MISS_WORDS, /不限日子找到的消息/u);
  assert.match(read('pages/ask/Sources.tsx'), /hadDayMiss\(turn\.request\)/u);
});

test('what a refusal says: a request that is not as the workbench takes it is said so, with what may be wrong; and the day’s allowance is said alike wherever it stops a turn (2026-12-23)', () => {
  // Found in review on 2026-12-23: a key pasted into a question was answered by the bare 「工作台拒绝了这次请求」; and a turn stopped by the count said the token was gone.
  const refused = refusalOf(Object.assign(new Error('bad'), { code: 'invalid request' }), '工作台拒绝了这次请求');
  assert.deepEqual([refused.words, refused.link], [INVALID_WORDS, null]);
  assert.match(INVALID_WORDS, /问的话或选的范围不合要求/u);
  assert.deepEqual([failureWords('ask limit').text, failureWords('ask limit').link], ['今天的问答额度用完了（轮数或 token）。明天再来，或者在问答设置里调高。', 'settings']);
});
