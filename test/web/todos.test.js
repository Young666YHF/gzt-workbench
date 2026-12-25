import test from 'node:test';
import assert from 'node:assert/strict';
import { dueWords, evidenceWords, finishWords, givenLine, evidenceNotice, givenEntry, givenWords, isGiven, isWaiting, judgedWords, mergeChoices, mergeLabel, nextNotice, REASONS, refusalNeedsReload, refusalWords, failedListFailure, postponedWords, reasonWords, scopeChange, SNOOZE, statusOf, STATUS_WORDS, tierWords, whoWords } from '../../web/src/lib/todos.ts';

/** The words of a to-do. The clock is Wednesday, 2026-12-09, ten in the morning. */

const NOW = new Date(2026, 11, 9, 10, 0).getTime();
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

test('a refusal of the to-do addresses is said in words of its own, not as a fault of the workbench', () => {
  const refused = (status, code) => ({ status, code });
  assert.equal(refusalWords(refused(409, 'wrong state')), '这一条现在的状态做不了这个操作，列表已经更新。');
  assert.equal(refusalWords(refused(409, 'too late')), '过了三十天，不能重开或撤销。');
  assert.equal(refusalWords(refused(409, 'duplicate')), '这个词已经有了。');
  assert.equal(refusalWords(refused(409, 'builtin')), '内置的词只能关掉，不能改，也不能删。');
  assert.equal(refusalWords(refused(409, 'todo busy')), '识别正在跑一轮，等它结束再试。');
  assert.equal(refusalWords(refused(404, 'not found')), '它已经不在了，列表已经更新。');
  // Anything else keeps the words its failure already has: a fault, a lost connection, a request that was not valid.
  assert.equal(refusalWords(refused(500, 'internal error')), null);
  assert.equal(refusalWords(refused(400, 'invalid request')), null);
  assert.equal(refusalWords(new TypeError('fetch failed')), null);
  assert.equal(refusalWords(null), null);
  // Only the two refusals whose words say the list was updated require a reload.
  assert.equal(refusalNeedsReload(refused(409, 'wrong state')), true);
  assert.equal(refusalNeedsReload(refused(404, 'not found')), true);
  assert.equal(refusalNeedsReload(refused(409, 'duplicate')), false);
  assert.equal(refusalNeedsReload(refused(409, 'todo busy')), false);
  assert.equal(refusalNeedsReload(new TypeError('fetch failed')), false);
});

test('a due time is said in words, with what the message said of it, and in the colour of how far it is', () => {
  assert.deepEqual(dueWords(new Date(2026, 11, 9, 17, 0).getTime(), '今天17:00前', NOW), { words: '今天 17:00（今天17:00前）', tone: 'soon' });
  assert.deepEqual(dueWords(new Date(2026, 11, 10, 17, 30).getTime(), '明天', NOW), { words: '明天 17:30（明天）', tone: 'ok' });
  assert.equal(dueWords(new Date(2026, 11, 10, 9, 0).getTime(), '', NOW).tone, 'soon', 'tomorrow morning is within a day');
  assert.deepEqual(dueWords(new Date(2026, 11, 11, 17, 0).getTime(), '本周五 17:00 前', NOW), { words: '12月11日 17:00（本周五 17:00 前）', tone: 'ok' });
  assert.equal(dueWords(new Date(2027, 0, 5, 17, 30).getTime(), '', NOW).words, '2027年1月5日 17:30', 'another year is named');
  assert.deepEqual(dueWords(NOW - 2 * DAY - HOUR, '上周五', NOW), { words: '逾期 2 天（上周五）', tone: 'overdue' });
  assert.deepEqual(dueWords(NOW - 3 * HOUR, '', NOW), { words: '逾期 3 小时', tone: 'overdue' });
  assert.deepEqual(dueWords(NOW - 60000, '', NOW), { words: '已逾期', tone: 'overdue' });
  assert.deepEqual(dueWords(null, '', NOW), { words: '未写截止', tone: 'none' });
  assert.equal(dueWords(NOW + HOUR, '', NOW).tone, 'soon');
});

test('when a postponed to-do comes back is said in words, and one that is not postponed says nothing of it', () => {
  // A postponed to-do is one of the owner's to-dos still: it stands among them with this said of it, not apart.
  assert.equal(postponedWords({ status: 'active', snoozeUntil: null }, NOW), '');
  assert.equal(postponedWords({ status: 'pending', snoozeUntil: null }, NOW), '', 'one waiting to be confirmed is not postponed');
  assert.equal(postponedWords({ status: 'snoozed', snoozeUntil: null }, NOW), '已延后', 'postponed without a time said');
  assert.equal(postponedWords({ status: 'snoozed', snoozeUntil: NOW - 1000 }, NOW), '延后的时间已到', 'the time it was postponed to has passed');
  assert.equal(postponedWords({ status: 'snoozed', snoozeUntil: new Date(2026, 11, 9, 20, 0).getTime() }, NOW), '延后到今天 20:00');
  assert.equal(postponedWords({ status: 'snoozed', snoozeUntil: new Date(2026, 11, 10, 9, 0).getTime() }, NOW), '延后到明天 09:00');
  assert.equal(postponedWords({ status: 'snoozed', snoozeUntil: new Date(2026, 11, 18, 9, 0).getTime() }, NOW), '延后到12月18日 09:00');
  assert.equal(postponedWords({ status: 'snoozed', snoozeUntil: new Date(2027, 0, 5, 9, 0).getTime() }, NOW), '延后到2027年1月5日 09:00', 'another year is named');
});

test('what is said of a reading that failed: rows of the time before still on screen say so, and none say what went wrong', () => {
  const gone = { kind: 'network', title: '连不上工作台', detail: '工作台进程可能没有在运行。' };
  assert.deepEqual(failedListFailure({ data: null, failure: gone }), gone, 'nothing on screen: the cause, in its own words');
  assert.deepEqual(failedListFailure({ data: [], failure: gone }), gone, 'an empty list of the time before is no rows to keep');
  assert.deepEqual(failedListFailure({ data: null, failure: null }), { kind: 'broken', title: '没读到待办', detail: '可以再试一次。' });
  // With rows still on screen the cause is not the point: that they are old is, and the way to try again.
  assert.deepEqual(failedListFailure({ data: [{ id: 1 }], failure: gone }), { kind: 'broken', title: '待办没有刷新成功，下面还是上次的内容', detail: '可以再试一次。' });
});

test('how sure the workbench is, in a few words', () => {
  assert.equal(tierWords({ tier: 'high', ruleScore: 0.85, confidence: 0.92 }), '规则 0.85 · 模型 0.92');
  assert.equal(tierWords({ tier: 'rule', ruleScore: 0.8, confidence: 0 }), '规则待办');
  assert.equal(tierWords({ tier: 'manual', ruleScore: 0, confidence: 0 }), '手工建的');
});

test('a postponed to-do whose time has come counts as running; the choices are the ones of the spec', () => {
  assert.equal(statusOf({ status: 'snoozed', snoozeUntil: NOW - 1000 }, NOW), 'active');
  assert.equal(statusOf({ status: 'snoozed', snoozeUntil: NOW + 1000 }, NOW), 'snoozed');
  assert.equal(statusOf({ status: 'snoozed', snoozeUntil: null }, NOW), 'snoozed');
  assert.equal(statusOf({ status: 'pending', snoozeUntil: null }, NOW), 'pending');
  assert.deepEqual(SNOOZE.map((one) => one.value), ['1h', 'tonight', 'tomorrow', 'pick']);
  assert.deepEqual(REASONS.map((one) => one.value), ['notice', 'done', 'duplicate', 'not_mine', 'unrelated']);
  assert.equal(reasonWords('not_mine'), '不归我');
  assert.equal(STATUS_WORDS.pending, '待确认');
  assert.equal(STATUS_WORDS.expired, '已过期');
});
test('the scope change a page sends is a delta, so two open tabs do not erase each other', () => {
  assert.deepEqual(scopeChange([1], [1, 2]), { exclude: [2], include: [] });
  assert.deepEqual(scopeChange([1, 2], [2]), { exclude: [], include: [1] });
  assert.deepEqual(scopeChange([1, 2], [2, 3]), { exclude: [3], include: [1] });
  assert.deepEqual(scopeChange([1], [1]), { exclude: [], include: [] });
});

test('work given out is said in words: whom it was given to, that the other side said it is done, and what closes it', () => {
  const mine = { status: 'active', assignee: '', evidenceAt: null, confirmed: true };
  const waiting = { status: 'pending', assignee: '张三', evidenceAt: null, confirmed: false };
  const running = { status: 'active', assignee: '张三', evidenceAt: null, confirmed: true };
  const answered = { status: 'snoozed', assignee: '李四', evidenceAt: NOW, confirmed: true };
  // Put off before the owner said yes: still his to say yes to, and it says so.
  const putOffWaiting = { status: 'snoozed', assignee: '王五', evidenceAt: null, confirmed: false };
  assert.deepEqual([isGiven(mine), isGiven(waiting), isGiven(running), isGiven(answered), isGiven(putOffWaiting)], [false, true, true, true, true]);
  assert.deepEqual([givenWords(mine), givenWords(waiting), givenWords(running), givenWords(answered), givenWords(putOffWaiting)], ['', '我派的 · 交给张三', '交给张三', '交给李四', '我派的 · 交给王五']);
  assert.deepEqual([evidenceWords(mine), evidenceWords(waiting), evidenceWords(running), evidenceWords(answered)], ['', '', '', '对方说已完成，等你确认闭环']);
  // The owner's word closes it, like any to-do; where work was given out that word is called closing the loop.
  assert.deepEqual([finishWords(mine), finishWords(waiting), finishWords(running)], ['完成', '已闭环', '已闭环']);
});

test('a to-do carries the last thing the other side said of work given out, and the shell says it as it arrives: who, of what, and what was said', () => {
  const file = { status: 'active', assignee: '张三', evidenceAt: NOW, evidenceReason: '对方发来了文件' };
  const said = { status: 'active', assignee: '张三', evidenceAt: NOW, evidenceReason: '对方说已完成' };
  // What was said is not known (a reading from before): it is said as it always was.
  const bare = { status: 'active', assignee: '张三', evidenceAt: NOW };
  assert.deepEqual([evidenceWords(file), evidenceWords(said), evidenceWords(bare)], ['对方发来了文件，等你确认闭环', '对方说已完成，等你确认闭环', '对方说已完成，等你确认闭环']);
  assert.equal(evidenceNotice({ id: 1, title: '提交整改报告', assignee: '张三', reason: '对方说已完成' }), '张三说「提交整改报告」已完成，等你确认闭环。');
  // A file may have come for a piece still waiting in 待确认: the notice names the page, not one list of it (found in review).
  assert.equal(evidenceNotice({ id: 1, title: '提交整改报告', assignee: '张三', reason: '对方发来了文件' }), '张三发来了「提交整改报告」的文件，去待办页看一眼。');
  // Nothing is invented where nothing is said: no name, no title.
  assert.equal(evidenceNotice({ id: 1, reason: '对方说已完成' }), '对方说一件你派出去的活已完成，等你确认闭环。');
  assert.equal(evidenceNotice({ id: 1, reason: '对方发来了文件' }), '对方发来了一个文件，去待办页看一眼。');
});

test('the line of work given out on the today page says how many are not closed, and how many of those are due by today; nothing when there are none', () => {
  const line = (delegated, delegatedDue) => givenLine({ delegated, delegatedDue });
  assert.equal(line(0, 0), '');
  assert.equal(line(3, 0), '我派出去的还有 3 件没闭环');
  assert.equal(line(3, 2), '我派出去的还有 3 件没闭环，其中 2 件今天到期或已过期');
});

test('what the system page says of a message judged to be somebody else’s task names whom it was given to', () => {
  assert.equal(judgedWords({ assignee: '张三', title: '张三提交报表', reason: '交给张三' }), '模型说这是交给张三的事：张三提交报表（交给张三）');
  assert.equal(judgedWords({ assignee: '张三', title: '', reason: '' }), '模型说这是交给张三的事');
});

test('what is sent to enter work given out by hand carries a due time only where one was given: the address refuses a null one', () => {
  assert.deepEqual(givenEntry({ assignee: ' 钱八 ', title: ' 核对演练台账 ', due: '' }), { title: '核对演练台账', assignee: '钱八' });
  assert.deepEqual(givenEntry({ assignee: '钱八', title: '核对演练台账', due: '2026-12-24T17:00' }), { title: '核对演练台账', assignee: '钱八', dueAt: new Date('2026-12-24T17:00').getTime(), dueText: '' });
});

test('the other side’s answer is spoken of only while the piece is open: once the owner has closed it or dismissed it, nothing waits for him', () => {
  // Found in review on 2026-12-19: after 已闭环 the sheet and the folded row still asked him to confirm the closing.
  const answered = { assignee: '张三', evidenceAt: NOW, evidenceReason: '对方说已完成' };
  assert.deepEqual(['pending', 'active', 'snoozed', 'done', 'cancelled', 'expired'].map((status) => evidenceWords({ ...answered, status })), ['对方说已完成，等你确认闭环', '对方说已完成，等你确认闭环', '对方说已完成，等你确认闭环', '', '', '']);
});

test('a notice that carries words of its own is not pushed aside by the fixed sentence; words still give way to words', () => {
  // Found in review on 2026-12-19: at nine o'clock the report and every due reminder are told in one tick, and only the last stayed on screen.
  const own = '有一条待办到点了，去看看。';
  const given = '交给张三的「提交整改报告」今天到期，还没闭环';
  const answer = '张三说「提交整改报告」已完成，等你确认闭环。';
  assert.deepEqual([nextNotice(null, own), nextNotice(null, given), nextNotice(own, given), nextNotice(given, own), nextNotice(given, '早报：今天 2 件'), nextNotice(own, answer)], [own, given, given, given, '早报：今天 2 件', answer]);
});

test('what waits for the owner’s yes is a to-do still pending, or one put off before he said yes', () => {
  assert.deepEqual(
    [
      isWaiting({ status: 'pending', confirmed: false }),
      isWaiting({ status: 'pending', confirmed: true }),
      isWaiting({ status: 'snoozed', confirmed: false }),
      isWaiting({ status: 'snoozed', confirmed: true }),
      isWaiting({ status: 'active', confirmed: true }),
      isWaiting({ status: 'active', confirmed: false }),
    ],
    [true, true, true, false, false, false],
  );
});

test('a piece can be merged only into one given like it (to the same person, or to none), and each choice says whom it was given to', () => {
  // Found in review on 2026-12-19: the choices were named by title only, and one person's work could be folded into another's.
  const mine = { id: 1, status: 'active', assignee: '', title: '写周报', confirmed: true };
  const another = { id: 2, status: 'pending', assignee: '', title: '看合同', confirmed: false };
  const toZhang = { id: 3, status: 'active', assignee: '张三', title: '提交整改报告', confirmed: true };
  const toZhangToo = { id: 5, status: 'pending', assignee: '张三', title: '核对台账', confirmed: false };
  const toLi = { id: 4, status: 'active', assignee: '李四', title: '汇总月报', confirmed: true };
  const closed = { id: 6, status: 'done', assignee: '张三', title: '旧事', confirmed: true };
  const all = [mine, another, toZhang, toLi, toZhangToo, closed];
  assert.deepEqual(mergeChoices(toZhang, all).map((one) => one.id), [5], 'the same person only, and only what is open');
  assert.deepEqual(mergeChoices(mine, all).map((one) => one.id), [2]);
  assert.equal(mergeLabel(toZhang), '提交整改报告（交给张三）');
  assert.equal(mergeLabel(mine), '写周报');
});

test('who the model is told the recipient is, in words; nothing is invented where nothing is recorded', () => {
  assert.equal(whoWords({ name: '林远', dept: '编造的部门' }), '模型知道的收件人：林远（编造的部门）');
  assert.equal(whoWords({ name: '林远', dept: '' }), '模型知道的收件人：林远');
  assert.equal(whoWords({ name: '', dept: '' }), '模型知道的收件人：未记录');
});
