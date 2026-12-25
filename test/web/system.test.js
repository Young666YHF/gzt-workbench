import test from 'node:test';
import assert from 'node:assert/strict';
import { auditActionLabel, auditDetail, auditTarget, channelsOf, describeEntrance, describeMemory, summarizeAudit, withLive } from '../../web/src/lib/system.ts';
import { formatSize } from '../../web/src/lib/format.ts';

const entry = (action) => ({ id: 1, at: 0, actor: 'user', action, target: '', ip: '127.0.0.1', detail: '' });
const until = new Date(2026, 11, 2, 20, 11).getTime();

test('the actions the workbench records are named in words; anything else shows its code', () => {
  assert.equal(auditActionLabel('login.ok'), '登录成功');
  assert.equal(auditActionLabel('login.fail'), '登录失败');
  assert.equal(auditActionLabel('session.revoke-all'), '全部设备下线');
  assert.equal(auditActionLabel('maintenance.on'), '开启维护模式');
  assert.equal(auditActionLabel('maintenance.off'), '维护模式到期');
  assert.equal(auditActionLabel('password.set'), '设置口令');
  assert.equal(auditActionLabel('sync.error'), '通道同步出错');
  assert.equal(auditActionLabel('sync.ok'), '通道同步恢复');
  assert.equal(auditActionLabel('something.new'), 'something.new');
});

test('a sync entry names its channel in words and keeps the reason as it was written', () => {
  assert.equal(auditDetail('wecom database is locked'), '企业微信：database is locked');
  assert.equal(auditDetail('mail not at D:/x/nowhere.db'), '集团邮箱：not at D:/x/nowhere.db');
  assert.equal(auditDetail('something else'), 'something else');
  assert.equal(auditTarget('sync.error', 'wecom'), '企业微信');
  assert.equal(auditTarget('sync.ok', 'wecom'), '企业微信');
});

test('the detail and the target of an audit entry are said in words; anything else is shown as written', () => {
  assert.equal(auditDetail(''), '');
  assert.equal(auditDetail(`until ${until}`), '到 20:11');
  assert.equal(auditDetail('something else'), 'something else');
  assert.equal(auditTarget('session.revoke-all', '3'), '3 个会话');
  assert.equal(auditTarget('session.revoke-all', ''), '0 个会话');
  assert.equal(auditTarget('login.ok', ''), '');
  assert.equal(auditTarget('other', 'abc'), 'abc');
});

test('the download of an attachment is said in words: which attachment, of which message, what kind, how big', () => {
  assert.equal(auditActionLabel('attach.download'), '下载附件');
  assert.equal(auditTarget('attach.download', '80647'), '附件 80647');
  // The workbench writes "message <number> <kind> <extension> <bytes>"; a file whose name has no extension leaves the extension out.
  assert.equal(auditDetail('message 424242 video mp4 28000000'), '消息 424242，视频（mp4），26.7 MB');
  assert.equal(auditDetail('message 434343 file xlsx 7000000'), '消息 434343，文件（xlsx），6.7 MB');
  // A picture sent as a download is a picture, not a file; one with no extension of its own has none written.
  assert.equal(auditDetail('message 434343 image jpg 7000000'), '消息 434343，图片（jpg），6.7 MB');
  assert.equal(auditDetail('message 17 image 0'), '消息 17，图片，0 B');
  assert.equal(auditDetail('message 17 file 0'), '消息 17，文件，0 B');
  // Anything else is shown as it was written.
  assert.equal(auditDetail('attach something else'), 'attach something else');
});

test('the audit summary counts the logins among the entries it is given', () => {
  assert.deepEqual(summarizeAudit([]), { logins: 0, failures: 0 });
  assert.deepEqual(summarizeAudit([entry('login.ok'), entry('login.fail'), entry('login.fail'), entry('session.revoke-all')]), { logins: 1, failures: 2 });
});

test('the entrance and the maintenance mode are said in words', () => {
  assert.deepEqual(describeEntrance({ publicEnabled: false, maintenanceUntil: null }), { entrance: '关', maintenance: '未启用' });
  assert.equal(describeEntrance({ publicEnabled: true, maintenanceUntil: null }).entrance, '开');
  assert.equal(describeEntrance({ publicEnabled: false, maintenanceUntil: until }).maintenance, '进行中，20:11 自动失效');
});

test('memory is judged against its warning line, and the bar never runs past full', () => {
  assert.deepEqual(describeMemory('ok', 51, 150, 250), { tone: 'ok', ratio: 0.34, note: '告警线 150 MB' });
  assert.deepEqual(describeMemory('warn', 160, 150, 250), { tone: 'warn', ratio: 1, note: '超过告警线 150 MB' });
  assert.deepEqual(describeMemory('exiting', 260, 150, 250), { tone: 'exit', ratio: 1, note: '超过 250 MB，即将自动重启' });
  assert.equal(describeMemory('ok', 300, 150, 250).ratio, 1);
});

test('the channels of the system page stand in the order the pages list them, with what the stream last said of each over what was read, and a channel the workbench said nothing of left as such', () => {
  const read = [{ channel: 'qmx', status: 'idle' }, { channel: 'wecom', status: 'ok' }, { channel: 'other', status: 'error' }];
  const rows = (live) => channelsOf(read, live).map((one) => [one.channel, one.state === null ? null : one.state.status]);
  assert.deepEqual(rows({}), [['wecom', 'ok'], ['mail', null], ['qmx', 'idle']]);
  assert.deepEqual(rows({ wecom: { channel: 'wecom', status: 'running' } }), [['wecom', 'running'], ['mail', null], ['qmx', 'idle']]);
  // What was read, or what the stream said, of a channel that is not one of the three makes no row.
  assert.equal(channelsOf(read, { other: { channel: 'other', status: 'ok' } }).length, 3);
});
test('what the stream says of a sync stands over what was read, and what was read of the collector beside the channel stands under it', () => {
  const note = { state: 'waiting_client', reason: '企业微信没有运行，登录后会在 15 分钟内自动接上' };
  const read = [{ channel: 'wecom', status: 'ok', collector: note }, { channel: 'qmx', status: 'ok', collector: null }];
  // Read, with nothing newer from the stream: as it was read.
  const [wecom, , qmx] = channelsOf(read, {});
  assert.deepEqual([wecom.state.status, wecom.state.collector], ['ok', note]);
  assert.deepEqual([qmx.state.status, qmx.state.collector], ['ok', null]);
  // The stream says a sync is going on, and says nothing of the collector: the note stays, for it is no older than it was.
  const [live] = channelsOf(read, { wecom: { channel: 'wecom', status: 'running', progress: 0.5 } });
  assert.deepEqual([live.state.status, live.state.progress, live.state.collector], ['running', 0.5, note]);
  // An answer that speaks of the collector itself is the newer word.
  const [answered] = channelsOf([{ channel: 'wecom', status: 'ok', collector: note }], { wecom: { channel: 'wecom', status: 'ok', collector: null } });
  assert.equal(answered.state.collector, null);
  // Nothing read at all: the stream's word is the row, as before.
  const [unread] = channelsOf([], { wecom: { channel: 'wecom', status: 'idle' } });
  assert.equal(Object.hasOwn(unread.state, 'collector'), false);
});
test('what the answer of sync-now says of each channel stands over what was read, beside what the stream said', () => {
  const state = (channel, status, at) => ({ channel, status, lastRunAt: at, lastOkAt: at, lastError: '', progress: 1, counts: { messages: 1, conversations: 1 }, archiveAgeMin: 1 });
  const wecom = state('wecom', 'ok', 2);
  const qmx = state('qmx', 'ok', 3);
  const live = Object.freeze({ qmx: state('qmx', 'running', 1) });
  const merged = withLive(live, { channels: [wecom, qmx] });
  // Each channel the answer speaks of stands as the answer says; what was there is not touched.
  assert.deepEqual(
    Object.keys(merged).sort(),
    ['qmx', 'wecom'],
  );
  assert.equal(merged.wecom, wecom);
  assert.equal(merged.qmx, qmx);
  assert.equal(live.qmx.status, 'running');
  // And so the page shows them, over what it read; a channel the answer said nothing of keeps what it had.
  assert.deepEqual(
    channelsOf([state('wecom', 'idle', 0), state('mail', 'ok', 9)], merged).map((row) => [row.channel, row.state?.status ?? null, row.state.lastRunAt]),
    [
      ['wecom', 'ok', 2],
      ['mail', 'ok', 9],
      ['qmx', 'ok', 3],
    ],
  );
});

test('the download of the original of a mail is said in words: which mail, and how big', () => {
  assert.equal(auditActionLabel('mail.raw'), '下载邮件原件');
  assert.equal(auditTarget('mail.raw', '12'), '邮件 12');
  assert.equal(auditDetail('message 12 3456'), `消息 12，原件 ${formatSize(3456)}`);
  // An attachment's download has a kind in it, and is read as before.
  assert.equal(auditDetail('message 12 file 3456'), `消息 12，文件，${formatSize(3456)}`);
  assert.equal(auditDetail('message 12 image png 800'), `消息 12，图片（png），${formatSize(800)}`);
  // Anything else with two words in it is a sync entry, as before.
  assert.equal(auditDetail('mail not at D:/x/nowhere.db'), '集团邮箱：not at D:/x/nowhere.db');
});
