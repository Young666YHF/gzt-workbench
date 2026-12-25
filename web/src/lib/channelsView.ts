/**
 * How a channel's sync is spoken of on the pages, and what the home page
 * leads with.
 */
import { CHANNELS } from './channels.ts';
import { countUnit, formatAgo, formatClock } from './format.ts';
import type { Overview } from './types.ts';
import type { ChannelStatus } from './system.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The channel whose archive is collected by the small assistant, whose age says when it last collected. */
const COLLECTED = 'qmx';

/** A channel by its code, in words; anything else is shown as written. */
export const channelWord = (channel: string): string => CHANNELS.find((one) => one.id === channel)?.name ?? channel;

/**
 * When the archive of WeCom was last written to, in words: its own task
 * writes to it every minute.
 */
function archiveWord(minutes: number): string {
  if (minutes < 1) return '归档刚刚更新';
  if (minutes * MINUTE < HOUR) return `归档 ${Math.floor(minutes)} 分钟前更新`;
  if (minutes * MINUTE < DAY) return `归档 ${Math.floor(minutes / 60)} 小时前更新`;
  return `归档 ${Math.floor(minutes / 1440)} 天前更新`;
}

/** How long the archive of Quantum Secret Message may go without the small assistant handing anything over before the collecting is called stopped. */
const COLLECTING_PAUSE_MIN = 10;

/**
 * When the small assistant last handed something over to the archive of
 * Quantum Secret Message, in words. The archive is collected by it, message
 * by message, and says when the last one came. Up to ten minutes is a pause
 * between two; past it the collecting has stopped, and for how long, in the
 * units a moment ago is said in (`formatAgo`).
 */
function collectedWord(minutes: number): string {
  if (minutes < 1) return '刚刚采到';
  if (minutes <= COLLECTING_PAUSE_MIN) return `${Math.floor(minutes)} 分钟前采到`;
  const passed = minutes * 60;
  if (passed < 3_600) return `采集中断 ${Math.floor(minutes)} 分钟`;
  if (passed < 86_400) return `采集中断 ${Math.floor(passed / 3_600)} 小时`;
  return `采集中断 ${Math.floor(passed / 86_400)} 天`;
}

export type ChannelTone = 'ok' | 'running' | 'error' | 'stopped' | 'idle';

/** `line` is the one sentence a row carries; `note` what is under it; `archive` when the source was last written to. */
export type ChannelWords = { tone: ChannelTone; line: string; note: string; archive: string };

/**
 * What went wrong with the mail, in the words of the page. The sync of the mail writes a few fixed sentences of its
 * own, and two more come from the runner that stops a round that hangs or ends without a word; those are said in
 * Chinese, as the rest of the page is. Anything else — a failure of this computer, in the words of whatever raised
 * it — is written as it was: it is not guessed at.
 */
const MAIL_TROUBLE: [pattern: RegExp, words: string][] = [
  [/^mailbox authentication failed$/, '邮箱密码被拒绝'],
  [/^mailbox connection failed$/, '连不上邮箱服务器'],
  [/^mailbox request timed out$/, '邮箱服务器没有及时回应'],
  [/^mailbox server refused a read$/, '邮箱服务器拒绝了读取'],
  [/^mailbox sent an integer outside the safe range$/, '邮箱服务器的回答读不懂'],
  [/^mailbox connection is in backoff$/, '连不上邮箱服务器'],
  [/^stopped: the run did not end within (\d+) seconds$/, '同步卡住了：$1 秒内没有结束，已停止这一轮'],
  [/^the thread ended with code -?\d+ before it was done$/, '同步意外中断'],
];

/** A sentence of the mail's own, in Chinese; any other sentence as it was. */
export function mailTrouble(error: string): string {
  for (const [pattern, words] of MAIL_TROUBLE) {
    const found = pattern.exec(error);
    if (found !== null) return words.replace('$1', found[1] ?? '');
  }
  return error;
}

/** What went wrong with a channel, as its note says it: the mail's in the words of the page, any other as the sync wrote it. */
const wentWrong = (status: ChannelStatus): string => (status.channel === 'mail' ? mailTrouble(status.lastError) : status.lastError);

/** How the sync of one channel stands, in words. */
export function describeChannel(status: ChannelStatus, now: number): ChannelWords {
  // Of the mail, what only it can be in. The password was refused once: nothing is tried again, and the owner has to act.
  if (status.channel === 'mail' && status.authStopped === true) {
    return { tone: 'error', line: '邮箱认证失败，同步已停止', note: '密码被拒绝一次后不再尝试。在本机改好邮箱密码，再重启工作台。', archive: '' };
  }
  // A failed connection is being waited out, and nothing is tried until the moment the sync itself set.
  if (status.channel === 'mail' && typeof status.backoffUntil === 'number' && status.backoffUntil > now) {
    const holds = status.counts === null ? '' : `${countUnit(status.counts.messages, '条消息')}，${countUnit(status.counts.conversations, '个会话')}`;
    return { tone: status.status === 'running' ? 'running' : 'error', line: `连接不上邮箱，${formatClock(status.backoffUntil)} 再试`, note: status.lastError !== '' ? wentWrong(status) : holds, archive: '' };
  }
  const holds = status.counts === null ? '' : `${countUnit(status.counts.messages, '条消息')}，${countUnit(status.counts.conversations, '个会话')}`;
  // What the age of the archive means is the channel's to say: of the two that are synced, one is written to by a task and the other is collected by the small assistant.
  // Of a channel whose sync is failing nothing is said of its age: what is known is from the last reading that came through, and it is not the archive's doing
  // ("the collecting has stopped" would be read of the small assistant, and might be the workbench's own fault).
  const archive = status.status === 'error' || status.archiveAgeMin === null ? '' : status.channel === COLLECTED ? collectedWord(status.archiveAgeMin) : archiveWord(status.archiveAgeMin);
  const lastOk = status.lastOkAt > 0 ? `，上次成功在 ${formatAgo(status.lastOkAt, now)}` : '，还没有成功过';
  const lines: Record<ChannelStatus['status'], string> = {
    ok: `${formatAgo(status.lastOkAt, now)}同步`,
    running: `正在同步，${Math.round(status.progress * 100)}%`,
    error: `同步出错${lastOk}`,
    stopped: '已停止',
    idle: '还没有运行过',
  };
  // Of a channel in trouble, or one stopped under an error, the note is what went wrong; of the rest, what it holds.
  const note = (status.status === 'error' || status.status === 'stopped') && status.lastError !== '' ? wentWrong(status) : holds;
  return { tone: status.status, line: lines[status.status], note, archive };
}

/**
 * What the collector beside a channel last wrote, for a line of its own under
 * the row: nothing when it wrote nothing, or all is well. The sentence is the
 * collector's, as the workbench read it beside the archive.
 */
export function collectorNote(status: ChannelStatus): string {
  const collector = status.collector;
  if (collector === undefined || collector === null || collector.reason === '') return '';
  return `采集器：${collector.reason}`;
}

/** What is new in one channel, in words. */
export function newLine(count: Overview['newCounts'][number]): string {
  if (count.count <= 0) return '没有新的';
  const spread = count.conversations === 1 ? `在 ${count.conversations} 个会话` : `分布在 ${countUnit(count.conversations, '个会话')}`;
  const muted = count.mutedCount > 0 ? `；静音的会话里另有 ${countUnit(count.mutedCount, '条')}` : '';
  return `${countUnit(count.count, '条')}，${spread}${muted}`;
}

/**
 * The one sentence the home page leads with: a channel in trouble first,
 * then one that is at work, then what came in.
 */
export function headline(newCounts: Overview['newCounts'], channels: ChannelStatus[], now = Date.now()): string {
  const troubled = channels.find((state) => state.status === 'error');
  if (troubled !== undefined) {
    // Of the mail, what has to be done is said: the password, or the waiting.
    if (troubled.channel === 'mail' && troubled.authStopped === true) return `${channelWord(troubled.channel)}认证失败，同步已停止：在本机改好邮箱密码后重启工作台。`;
    if (troubled.channel === 'mail' && typeof troubled.backoffUntil === 'number' && troubled.backoffUntil > now) return `${channelWord(troubled.channel)}连接不上，${formatClock(troubled.backoffUntil)} 再试。`;
    return `${channelWord(troubled.channel)}的同步出了问题${troubled.lastError !== '' ? `：${wentWrong(troubled)}` : ''}。`;
  }
  const came = newCounts.filter((count) => count.count > 0);
  const total = came.reduce((sum, count) => sum + count.count, 0);
  const running = channels.find((state) => state.status === 'running');
  if (running !== undefined) return `${channelWord(running.channel)}正在同步，${Math.round(running.progress * 100)}%；${total > 0 ? `有 ${countUnit(total, '条新消息')}` : '没有新消息'}。`;
  if (came.length > 0) return `${came.map((count) => `${channelWord(count.channel)}有 ${newLine(count).replace(' 条，', ' 条新消息，')}`).join('；')}。`;
  const muted = newCounts.reduce((sum, count) => sum + count.mutedCount, 0);
  return muted > 0 ? `没有新的消息，静音的会话里有 ${countUnit(muted, '条')}。` : '上次以来没有新消息。';
}
