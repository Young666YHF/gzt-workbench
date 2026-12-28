/**
 * What the system page shows: the shape of the status and audit answers, and
 * the words each value is read in.
 */
import { CHANNELS } from './channels.ts';
import { formatClock, formatSize } from './format.ts';

/** How the sync of one channel is going, as the system page reads it. `progress` is how far an import has got, from 0 to 1. */
export type ChannelStatus = {
  channel: string;
  status: 'idle' | 'running' | 'ok' | 'error' | 'stopped';
  lastRunAt: number;
  lastOkAt: number;
  lastError: string;
  progress: number;
  counts: { messages: number; conversations: number } | null;
  archiveAgeMin: number | null;
  /** Of the mail alone: until when a failed connection is waited out before it is tried again; null when it is not waiting. */
  backoffUntil?: number | null;
  /** Of the mail alone: the password was refused once, and nothing is tried again until the workbench is restarted. */
  authStopped?: boolean;
  /** Of the two chat channels alone: what the collector beside the archive last wrote, when it is not that all is well. */
  collector?: { state: string; reason: string } | null;
};

export type Status = {
  version: string;
  startedAt: number;
  uptimeSec: number;
  rssMb: number;
  heapUsedMb: number;
  memwatch: 'ok' | 'warn' | 'exiting';
  entrance: { publicEnabled: boolean; maintenanceUntil: number | null };
  node: string;
  account: { hasPassword: boolean };
  channels: ChannelStatus[];
  limits: { memWarnMb: number; memExitMb: number; uptimeDays: number };
};

export type AuditEntry = { id: number; at: number; actor: string; action: string; target: string; ip: string; detail: string };
export type AuditResponse = { entries: AuditEntry[] };

const ACTION_LABELS: Record<string, string> = {
  'login.ok': '登录成功',
  'login.fail': '登录失败',
  'session.revoke-all': '全部设备下线',
  'maintenance.on': '开启维护模式',
  'maintenance.off': '维护模式到期',
  'password.set': '设置口令',
  'sync.error': '通道同步出错',
  'sync.ok': '通道同步恢复',
  'attach.download': '下载附件',
  'mail.raw': '下载邮件原件',
  'todo.made': '新建待办',
  'todo.confirmed': '确认待办',
  'todo.done': '完成待办',
  'todo.cancelled': '取消待办',
  'todo.reopened': '重开待办',
  'todo.snoozed': '延后待办',
  'todo.ignored': '标记不是待办',
  'todo.edited': '修改待办',
  'todo.merged': '合并待办',
  'todo.undone': '撤销待办操作',
  'todo.settings': '改待办识别设置',
  'ask.settings': '改问答设置',
  'ask.thread.removed': '删了一问',
  'rule.changed': '改规则',
  'ai.model.added': '添加模型',
  'ai.model.changed': '改模型设置',
  'ai.model.removed': '删除模型',
  'ai.model.moved': '调整模型顺序',
};

/** A channel by its code, in words; anything else is shown as written. */
export function channelName(channel: string): string {
  return CHANNELS.find((one) => one.id === channel)?.name ?? channel;
}

/**
 * What was downloaded, as the workbench writes it down: "message <its
 * number> <kind> <extension> <bytes>", with the extension left out for a
 * file whose name has none. Never the name of the file, so never a name here.
 */
const DOWNLOADED = /^message (\d+) (\S+)(?: (\S+))? (\d+)$/;

/** The kind of an attachment in the words the pages use for it. */
const KIND_WORDS: Record<string, string> = { image: '图片', video: '视频' };

/** What the audit says was changed of the asking page's settings, in the words of its page. The two numbers of an allowance are still named: lines written before 2026-12-28 say them. */
const ASK_SETTINGS_WORDS: Record<string, string> = { dailyAsks: '每天轮数', dailyTokens: '每天 token', format: '总结格式' };

/** One channel of the system page's section: what was last known of its sync, or null when the workbench said nothing of it. */
export type ChannelRow = { channel: string; state: ChannelStatus | null };

/**
 * The channels of the system page, in the order the pages list them. What
 * the stream of events last said of a channel stands over what was read
 * (the stream is the newer); a channel the workbench said nothing of is a
 * row without a state, not left out, so that its absence is seen.
 */
export function channelsOf(read: ChannelStatus[], live: Record<string, ChannelStatus>): ChannelRow[] {
  return CHANNELS.map(({ id }) => {
    const fromStream = live[id];
    const fromRead = read.find((one) => one.channel === id);
    const state = fromStream ?? fromRead ?? null;
    // The stream speaks of the sync alone. What was read of the collector beside the channel stands under it: a sync
    // that has just ended says nothing of the collector, and its note would go off the page for as long as the stream's word is the newer.
    const collector = fromRead?.collector;
    return { channel: id, state: state !== null && state === fromStream && collector !== undefined && state.collector === undefined ? { ...state, collector } : state };
  });
}

/** What "sync now" answers with once its runs ended: how each channel stands then. */
export type SyncNowAnswer = { channels: ChannelStatus[] };

/**
 * What the stream said of each channel with what the answer of "sync now"
 * says added: each channel the answer speaks of stands as the answer says,
 * and the rest as they were. What was given is left as it is.
 */
export function withLive(live: Record<string, ChannelStatus>, answer: SyncNowAnswer): Record<string, ChannelStatus> {
  const merged: Record<string, ChannelStatus> = { ...live };
  for (const state of answer.channels) merged[state.channel] = state;
  return merged;
}

/** An action the workbench records, in words. One added later shows its code until it is named here. */
export function auditActionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

/**
 * The detail of an entry. A maintenance entry names the moment it lasts
 * until. A sync entry names its channel by code and then the reason as the
 * workbench wrote it; the download of an attachment says of which message it
 * was, what kind, how big; the rest is shown as written. The two entries of
 * the asking page are read by their action: what was changed of its settings,
 * and how many turns went with a question that was removed.
 */
export function auditDetail(detail: string, action = ''): string {
  if (action === 'ask.settings') return detail.split(' ').filter((one) => one !== '').map((one) => ASK_SETTINGS_WORDS[one] ?? one).join('、');
  if (action === 'ask.thread.removed') return detail === '' ? '' : `${detail} 轮`;
  const until = /^until (\d+)$/.exec(detail);
  if (until) return `到 ${formatClock(Number(until[1]))}`;
  const downloaded = DOWNLOADED.exec(detail);
  if (downloaded) return [`消息 ${downloaded[1]}`, `${KIND_WORDS[downloaded[2]] ?? '文件'}${downloaded[3] ? `（${downloaded[3]}）` : ''}`, formatSize(Number(downloaded[4]))].join('，');
  // The original of a mail: of which message it is, and how big.
  const original = /^message (\d+) (\d+)$/.exec(detail);
  if (original) return `消息 ${original[1]}，原件 ${formatSize(Number(original[2]))}`;
  const sync = /^(\S+) (.+)$/.exec(detail);
  if (sync && CHANNELS.some((one) => one.id === sync[1])) return `${channelName(sync[1])}：${sync[2]}`;
  return detail;
}

/** What an entry acted on. "全部设备下线" records how many sessions it ended; a sync entry names its channel; a download, the attachment by its number. */
export function auditTarget(action: string, target: string): string {
  if (action === 'session.revoke-all') return `${Number.parseInt(target, 10) || 0} 个会话`;
  if (action === 'attach.download') return `附件 ${target}`;
  if (action === 'mail.raw') return `邮件 ${target}`;
  if (action === 'ask.thread.removed') return `第 ${Number.parseInt(target, 10) || 0} 问`;
  return channelName(target);
}

export function summarizeAudit(entries: AuditEntry[]): { logins: number; failures: number } {
  let logins = 0;
  let failures = 0;
  for (const { action } of entries) {
    if (action === 'login.ok') logins += 1;
    else if (action === 'login.fail') failures += 1;
  }
  return { logins, failures };
}

export function describeEntrance(entrance: Status['entrance']): { entrance: string; maintenance: string } {
  return {
    entrance: entrance.publicEnabled ? '开' : '关',
    maintenance: entrance.maintenanceUntil === null ? '未启用' : `进行中，${formatClock(entrance.maintenanceUntil)} 自动失效`,
  };
}

/** How the resident memory stands against its two lines, as one sentence under the memory figure. */
export function describeMemory(
  state: Status['memwatch'],
  rssMb: number,
  warnMb: number,
  exitMb: number,
): { tone: 'ok' | 'warn' | 'exit'; ratio: number; note: string } {
  if (state === 'exiting') return { tone: 'exit', ratio: 1, note: `超过 ${exitMb} MB，即将自动重启` };
  if (state === 'warn') return { tone: 'warn', ratio: 1, note: `超过告警线 ${warnMb} MB` };
  return { tone: 'ok', ratio: Math.round(Math.min(1, Math.max(0, rssMb / warnMb)) * 100) / 100, note: `告警线 ${warnMb} MB` };
}
