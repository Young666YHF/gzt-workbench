import test from 'node:test';
import assert from 'node:assert/strict';
import { CHANNELS, channelOf, SYNCED } from '../../web/src/lib/channels.ts';
import { collectorNote, describeChannel, headline, newLine } from '../../web/src/lib/channelsView.ts';

const NOW = new Date(2026, 11, 4, 23, 5).getTime();
const base = { channel: 'wecom', lastRunAt: NOW - 60_000, lastOkAt: NOW - 60_000, lastError: '', progress: 1, counts: { messages: 10, conversations: 2 }, archiveAgeMin: 3 };

test('a channel says how its sync stands, in one line and a note', () => {
  assert.deepEqual(describeChannel({ ...base, status: 'ok' }, NOW), { tone: 'ok', line: '1 分钟前同步', note: '10 条消息，2 个会话', archive: '归档 3 分钟前更新' });
  assert.deepEqual(describeChannel({ ...base, status: 'running', progress: 0.24 }, NOW), { tone: 'running', line: '正在同步，24%', note: '10 条消息，2 个会话', archive: '归档 3 分钟前更新' });
  assert.deepEqual(
    describeChannel({ ...base, status: 'error', lastError: 'database is locked', lastOkAt: NOW - 3_600_000 }, NOW),
    { tone: 'error', line: '同步出错，上次成功在 1 小时前', note: 'database is locked', archive: '' },
  );
  // Never succeeded: there is no last success to name.
  assert.equal(describeChannel({ ...base, status: 'error', lastError: 'the WeCom archive is not at X', lastOkAt: 0 }, NOW).line, '同步出错，还没有成功过');
  assert.equal(describeChannel({ ...base, status: 'stopped' }, NOW).line, '已停止');
  assert.equal(describeChannel({ ...base, status: 'stopped' }, NOW).note, '10 条消息，2 个会话');
  // Stopped while the channel failed, as the state says after a stop: the error is still there, and it is the note.
  assert.equal(describeChannel({ ...base, status: 'stopped', lastError: 'database is locked' }, NOW).note, 'database is locked');
  assert.equal(describeChannel({ ...base, status: 'running', progress: 0.995 }, NOW).line, '正在同步，100%');
  assert.deepEqual(describeChannel({ ...base, status: 'idle', counts: null, archiveAgeMin: null }, NOW), { tone: 'idle', line: '还没有运行过', note: '', archive: '' });
  assert.equal(describeChannel({ ...base, archiveAgeMin: 0 }, NOW).archive, '归档刚刚更新');
  assert.equal(describeChannel({ ...base, archiveAgeMin: 5 * 60 }, NOW).archive, '归档 5 小时前更新');
  assert.equal(describeChannel({ ...base, counts: { messages: 32123, conversations: 1234 } }, NOW).note, '3.2 万条消息，1234 个会话');
});

test('what is new is said in messages and conversations, with the muted apart', () => {
  assert.equal(newLine({ channel: 'wecom', conversations: 3, count: 12, mutedCount: 0 }), '12 条，分布在 3 个会话');
  assert.equal(newLine({ channel: 'wecom', conversations: 3, count: 12, mutedCount: 4 }), '12 条，分布在 3 个会话；静音的会话里另有 4 条');
  assert.equal(newLine({ channel: 'wecom', conversations: 1, count: 1, mutedCount: 0 }), '1 条，在 1 个会话');
  assert.equal(newLine({ channel: 'wecom', conversations: 0, count: 0, mutedCount: 0 }), '没有新的');
});

test('the home page leads with what needs attention: a channel in trouble first, then what came in', () => {
  const fresh = [{ channel: 'wecom', conversations: 3, count: 12, mutedCount: 0 }];
  const fine = [{ ...base, channel: 'wecom', status: 'ok' }];
  assert.equal(headline(fresh, fine), '企业微信有 12 条新消息，分布在 3 个会话。');
  assert.equal(headline([{ channel: 'wecom', conversations: 1, count: 1, mutedCount: 0 }], fine), '企业微信有 1 条新消息，在 1 个会话。');
  assert.equal(headline([{ channel: 'wecom', conversations: 0, count: 0, mutedCount: 5 }], fine), '没有新的消息，静音的会话里有 5 条。');
  assert.equal(headline([], fine), '上次以来没有新消息。');
  assert.equal(headline(fresh, [{ ...fine[0], status: 'error', lastError: 'database is locked' }]), '企业微信的同步出了问题：database is locked。');
  assert.equal(headline(fresh, [{ ...fine[0], status: 'running', progress: 0.24 }]), '企业微信正在同步，24%；有 12 条新消息。');
  assert.equal(headline([], [{ ...fine[0], status: 'running', progress: 0.24 }]), '企业微信正在同步，24%；没有新消息。');
  // Both channels have something: each is said in its turn, with its muted apart; one with nothing is left out.
  const both = [
    { ...fine[0] },
    { ...fine[0], channel: 'qmx' },
  ];
  assert.equal(headline([{ channel: 'wecom', conversations: 3, count: 12, mutedCount: 0 }, { channel: 'qmx', conversations: 1, count: 3, mutedCount: 0 }], both), '企业微信有 12 条新消息，分布在 3 个会话；量子密信有 3 条新消息，在 1 个会话。');
  // Only what is not muted is said here: the muted of a channel that has nothing else is for its own row; the muted are added up only when no channel has news.
  assert.equal(headline([{ channel: 'qmx', conversations: 0, count: 0, mutedCount: 2 }, { channel: 'wecom', conversations: 1, count: 4, mutedCount: 0 }], both), '企业微信有 4 条新消息，在 1 个会话。');
  assert.equal(headline([{ channel: 'qmx', conversations: 0, count: 0, mutedCount: 2 }, { channel: 'wecom', conversations: 0, count: 0, mutedCount: 5 }], both), '没有新的消息，静音的会话里有 7 条。');
  // A channel in trouble comes first, whichever of the two it is, and what came in is not said then.
  assert.equal(headline(fresh, [{ ...fine[0] }, { ...fine[0], channel: 'qmx', status: 'error', lastError: 'database is locked' }]), '量子密信的同步出了问题：database is locked。');
});
test('the channels that are gathered are told apart by a short name, and the three the pages read', () => {
  assert.deepEqual(
    CHANNELS.map((one) => [one.id, one.short]),
    [
      ['wecom', '企微'],
      ['mail', '邮件'],
      ['qmx', '密信'],
    ],
  );
  assert.deepEqual(
    SYNCED.map((one) => one.id),
    ['wecom', 'mail', 'qmx'],
  );
});

test('the channel an address names is read as the filters read it: one of the three, or all of them', () => {
  assert.equal(channelOf('wecom'), 'wecom');
  assert.equal(channelOf('qmx'), 'qmx');
  assert.equal(channelOf('mail'), 'mail');
  // A word that is no channel is nothing, and so is no word at all.
  assert.equal(channelOf('telegraph'), '');
  assert.equal(channelOf(undefined), '');
});

test('QMX says when it last collected, and says so when the collecting has stopped', () => {
  const collected = (archiveAgeMin) => describeChannel({ ...base, channel: 'qmx', archiveAgeMin }, NOW).archive;
  assert.equal(collected(0), '刚刚采到');
  assert.equal(collected(1), '1 分钟前采到');
  assert.equal(collected(5), '5 分钟前采到');
  // Ten minutes is still the pause the archive may take between two handings-over; past it the collecting has stopped.
  assert.equal(collected(10), '10 分钟前采到');
  assert.equal(collected(11), '采集中断 11 分钟');
  assert.equal(collected(35), '采集中断 35 分钟');
  // In the units a moment ago is said in, and from where it says them: the hour from sixty-one minutes, the day from twenty-five hours.
  assert.equal(collected(61), '采集中断 1 小时');
  assert.equal(collected(180), '采集中断 3 小时');
  assert.equal(collected(25 * 60), '采集中断 1 天');
  assert.equal(collected(2 * 1440), '采集中断 2 天');
  // Nothing is said of when the archive has not said when it last collected.
  assert.equal(collected(null), '');
  // Nor while the sync of the channel itself is failing: the age is then of the last reading that came through, and says nothing of the archive.
  assert.equal(describeChannel({ ...base, channel: 'qmx', status: 'error', lastError: 'database is locked', archiveAgeMin: 300 }, NOW).archive, '');
  assert.equal(describeChannel({ ...base, channel: 'wecom', status: 'error', lastError: 'database is locked', archiveAgeMin: 300 }, NOW).archive, '');
  // The sentence of WeCom is the one it was.
  assert.equal(describeChannel({ ...base, channel: 'wecom', archiveAgeMin: 35 }, NOW).archive, '归档 35 分钟前更新');
});

test('the mail says when it is waiting before it tries the server again, and when it stopped for good because the password was refused', () => {
  const mail = { ...base, channel: 'mail', archiveAgeMin: null };
  const until = new Date(2026, 11, 4, 23, 30).getTime();
  // Waiting: when it will try again, and why it came to wait.
  assert.deepEqual(describeChannel({ ...mail, status: 'error', lastError: 'mailbox connection is in backoff', backoffUntil: until, authStopped: false }, NOW), {
    tone: 'error',
    line: '连接不上邮箱，23:30 再试',
    // What went wrong is said in the words of the page, as the rest of the row is.
    note: '连不上邮箱服务器',
    archive: '',
  });
  assert.equal(describeChannel({ ...mail, status: 'running', progress: 0, backoffUntil: until }, NOW).tone, 'running');
  // The moment has passed: it is a channel in trouble like any other.
  assert.equal(describeChannel({ ...mail, status: 'error', lastError: 'mailbox connection is in backoff', backoffUntil: NOW - 1000 }, NOW).line.startsWith('同步出错'), true);
  assert.equal(describeChannel({ ...mail, status: 'error', lastError: 'x', backoffUntil: null }, NOW).line.startsWith('同步出错'), true);
  // Stopped for good: what the owner has to do.
  assert.deepEqual(describeChannel({ ...mail, status: 'error', lastError: 'mail authentication failed', authStopped: true }, NOW), {
    tone: 'error',
    line: '邮箱认证失败，同步已停止',
    note: '密码被拒绝一次后不再尝试。在本机改好邮箱密码，再重启工作台。',
    archive: '',
  });
  // A word that is not the truth is not taken as it.
  assert.equal(describeChannel({ ...mail, status: 'error', lastError: 'x', authStopped: 'yes' }, NOW).line.startsWith('邮箱认证失败'), false);
  // The other channels are spoken of as they were, whatever they are told of waiting.
  assert.equal(describeChannel({ ...base, status: 'error', lastError: 'database is locked', backoffUntil: until, authStopped: true }, NOW).line.startsWith('同步出错'), true);
  // And the home page leads with it.
  const fresh = [{ channel: 'mail', conversations: 0, count: 0, mutedCount: 0 }];
  assert.equal(headline(fresh, [{ ...base, status: 'error', lastError: 'database is locked', backoffUntil: until, authStopped: true }]), '企业微信的同步出了问题：database is locked。');
  assert.equal(headline(fresh, [{ ...mail, status: 'error', lastError: 'mail authentication failed', authStopped: true }]), '集团邮箱认证失败，同步已停止：在本机改好邮箱密码后重启工作台。');
  assert.equal(headline(fresh, [{ ...mail, status: 'error', lastError: 'mailbox connection is in backoff', backoffUntil: until }], NOW), '集团邮箱连接不上，23:30 再试。');
  assert.equal(headline(fresh, [{ ...mail, status: 'error', lastError: 'mailbox connection is in backoff', backoffUntil: until }], until), '集团邮箱的同步出了问题：连不上邮箱服务器。');
});

test('what went wrong with the mail is said in Chinese, as the rest of the page is; what is not known is written as it was', () => {
  const mail = { ...base, channel: 'mail', archiveAgeMin: null };
  const trouble = (lastError, patch = {}) => describeChannel({ ...mail, status: 'error', lastError, ...patch }, NOW).note;
  assert.equal(trouble('mailbox connection failed'), '连不上邮箱服务器');
  assert.equal(trouble('mailbox request timed out'), '邮箱服务器没有及时回应');
  assert.equal(trouble('mailbox server refused a read'), '邮箱服务器拒绝了读取');
  assert.equal(trouble('mailbox sent an integer outside the safe range'), '邮箱服务器的回答读不懂');
  assert.equal(trouble('mailbox connection is in backoff', { backoffUntil: NOW + 10 * 60000 }), '连不上邮箱服务器');
  assert.equal(trouble('stopped: the run did not end within 600 seconds'), '同步卡住了：600 秒内没有结束，已停止这一轮');
  // What is not known is not guessed at: it is written as the sync wrote it — and a sentence that merely begins like a known one is not known.
  assert.equal(trouble('made-up failure after the first new header'), 'made-up failure after the first new header');
  assert.equal(trouble('mailbox connection failed twice'), 'mailbox connection failed twice');
  // And the home page leads with the same words.
  const fresh = [{ channel: 'mail', conversations: 0, count: 0, mutedCount: 0 }];
  assert.equal(headline(fresh, [{ ...mail, status: 'error', lastError: 'mailbox connection failed' }]), '集团邮箱的同步出了问题：连不上邮箱服务器。');
  assert.equal(headline(fresh, [{ ...mail, status: 'error', lastError: 'made-up failure' }]), '集团邮箱的同步出了问题：made-up failure。');
  // Of the other channels nothing is put into other words: what they say is what the page shows.
  assert.equal(describeChannel({ ...base, status: 'error', lastError: 'database is locked' }, NOW).note, 'database is locked');
  assert.equal(headline(fresh, [{ ...base, status: 'error', lastError: 'database is locked' }]), '企业微信的同步出了问题：database is locked。');
  // Even what only the mail usually says: a sentence is put into Chinese for the mail alone.
  assert.equal(describeChannel({ ...base, status: 'error', lastError: 'stopped: the run did not end within 600 seconds' }, NOW).note, 'stopped: the run did not end within 600 seconds');
  assert.equal(headline(fresh, [{ ...base, status: 'error', lastError: 'mailbox connection failed' }]), '企业微信的同步出了问题：mailbox connection failed。');
});

test('what the collector beside a channel last wrote stands in a line of its own, and nothing stands when all is well or nothing was written', () => {
  const note = { state: 'key_not_found', reason: '企业微信 5.0.16.6016 暂不支持，没有找到密钥' };
  assert.equal(collectorNote({ ...base, status: 'ok' }), '');
  assert.equal(collectorNote({ ...base, status: 'ok', collector: null }), '');
  // A state this page has no words for, and a collector that wrote no sentence: nothing is made up.
  assert.equal(collectorNote({ ...base, status: 'ok', collector: { state: 'something-new', reason: '' } }), '');
  assert.equal(collectorNote({ ...base, status: 'error', collector: note }), '采集器：企业微信 5.0.16.6016 暂不支持，没有找到密钥');
  // It stands beside the row's own words, which are as they always are.
  assert.deepEqual(describeChannel({ ...base, status: 'ok', collector: note }, NOW), { tone: 'ok', line: '1 分钟前同步', note: '10 条消息，2 个会话', archive: '归档 3 分钟前更新' });
});
