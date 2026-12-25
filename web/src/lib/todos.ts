/**
 * The words of a to-do, in the owner's language: when it is due and in what colour, how sure the workbench is,
 * what a state is called, and the choices for postponing and for saying it is no to-do.
 */
import type { Failure } from './failure.ts';

export type TodoStatus = 'pending' | 'active' | 'snoozed' | 'done' | 'cancelled' | 'expired' | 'merged';

export type Todo = {
  id: number;
  status: TodoStatus;
  title: string;
  kind: string;
  detail: string;
  dueAt: number | null;
  dueText: string;
  priority: string;
  ownerIsMe: boolean;
  deliverable: string;
  deliverTo: string;
  confidence: number;
  ruleScore: number;
  tier: 'high' | 'medium' | 'rule' | 'manual';
  reason: string;
  basis: string;
  fingerprint: string;
  fromMessageId: number | null;
  mergedInto: number | null;
  snoozeUntil: number | null;
  doneAt: number | null;
  dismissedReason: string;
  createdAt: number;
  updatedAt: number;
  overdue: boolean;
  channels: string[];
  sourceCount: number;
  conversationTitle: string | null;
  senderName: string | null;
  sentAt: number | null;
  /** Whom the work was given to, where the owner gave it out (2026-12-19); '' for a to-do of the owner's own. */
  assignee: string;
  /** When the person it was given to last said it was done; a prompt to the owner, never a closing. */
  evidenceAt: number | null;
  /** What the other side last said: that it is done, or a file sent. Null where nothing was said. */
  evidenceReason: string | null;
  /** Whether the owner ever said yes to it. False for what was made waiting and never confirmed, put off or not. */
  confirmed: boolean;
};

export type TodoSource = {
  messageId: number;
  role: string;
  at: number;
  channel: string;
  conversationId: number;
  conversationTitle: string;
  senderName: string;
  sentAt: number;
  text: string;
};

/** Something that happened to a to-do. One may point at the message that caused it: the other side's word that work given out is done. */
export type TodoEvent = {
  action: string;
  reason: string;
  at: number;
  messageId: number | null;
  message: { messageId: number; conversationId: number; conversationTitle: string; senderName: string; sentAt: number; text: string } | null;
};

export type TodoDetail = Todo & {
  sources: TodoSource[];
  events: TodoEvent[];
};

export type TodoOverview = {
  // Work given out and running is counted apart (`delegated`, and `delegatedDue` of it due by today); it is in none of the other counts.
  counts: { pending: number; active: number; snoozed: number; overdue: number; today: number; week: number; delegated: number; delegatedDue: number };
  digest: { at: number; text: string } | null;
  recent: Array<{ kind: string; todoId: number | null; at: number; text: string }>;
};

export type Usage = {
  on: boolean;
  hasKey: boolean;
  state: 'ok' | 'off' | 'no key' | 'over the cap';
  today: { calls: number; tokens: number; items: number };
  caps: { calls: number; tokens: number };
  lastCallAt: number | null;
  lastError: string;
};

export type TodoSettings = {
  role: string;
  autoConfirm: boolean;
  aiOn: boolean;
  excluded: number[];
  conversations: Array<{ id: number; channel: string; title: string; messages: number }>;
  /** Who the model is told the recipient is: the name and the department on record for the owner. */
  who: { name: string; dept: string };
};

/** The latest tasks the model judged to be somebody else's (2026-12-19): no to-do was made of them, and this record is all there is. */
export type OthersPage = {
  items: Array<{ messageId: number; at: number; assignee: string; conversationId: number; conversationTitle: string; channel: string; senderName: string; sentAt: number; text: string; title: string; reason: string }>;
};

export type TodoPage = { items: Todo[]; next: string | null };

/** The delta between the exclusions a page read and the ones it is saving. Sending this instead of the whole list
 * keeps two open tabs from erasing each other's unrelated changes. */
export function scopeChange(before: number[], after: number[]): { exclude: number[]; include: number[] } {
  const was = new Set(before);
  const now = new Set(after);
  return { exclude: after.filter((id) => !was.has(id)), include: before.filter((id) => !now.has(id)) };
}

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const two = (n: number) => String(n).padStart(2, '0');
const clockOf = (at: number) => {
  const d = new Date(at);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
};

/** A moment in words by the day it falls on: today and tomorrow by name, another day by its date. */
function momentWords(at: number, now: number): string {
  const clock = clockOf(at);
  const today = new Date(now).setHours(0, 0, 0, 0);
  const day = new Date(at).setHours(0, 0, 0, 0);
  if (day === today) return `今天 ${clock}`;
  if (day === today + DAY) return `明天 ${clock}`;
  const date = new Date(at);
  return date.getFullYear() === new Date(now).getFullYear() ? `${date.getMonth() + 1}月${date.getDate()}日 ${clock}` : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
}

/**
 * When a to-do is due, in words: today and tomorrow by name, another day by its date, an overdue one by how long.
 * What the message said of it comes after in brackets, so that a reading the model got wrong can be seen at a glance.
 * The tone is the colour: overdue, soon (within a day), ok, or none written.
 */
export function dueWords(dueAt: number | null, dueText: string, now: number): { words: string; tone: 'ok' | 'soon' | 'overdue' | 'none' } {
  if (dueAt === null) return { words: '未写截止', tone: 'none' };
  const said = dueText.trim() === '' ? '' : `（${dueText}）`;
  if (dueAt < now) {
    const late = now - dueAt;
    const words = late >= DAY ? `逾期 ${Math.floor(late / DAY)} 天` : late >= HOUR ? `逾期 ${Math.floor(late / HOUR)} 小时` : '已逾期';
    return { words: `${words}${said}`, tone: 'overdue' };
  }
  return { words: `${momentWords(dueAt, now)}${said}`, tone: dueAt - now <= DAY ? 'soon' : 'ok' };
}

/**
 * When a postponed to-do comes back, in words; '' for a to-do that is not postponed. A postponed to-do is one of the
 * owner's to-dos still - it stands among them with this said of it, not in a list of its own.
 */
export function postponedWords(todo: Pick<Todo, 'status' | 'snoozeUntil'>, now: number): string {
  if (todo.status !== 'snoozed') return '';
  if (todo.snoozeUntil === null) return STATUS_WORDS.snoozed;
  return todo.snoozeUntil <= now ? '延后的时间已到' : `延后到${momentWords(todo.snoozeUntil, now)}`;
}

/** How sure the workbench is, in a few words: the two scores, or that the rules alone made it, or that the owner did. */
export function tierWords(todo: Pick<Todo, 'tier' | 'ruleScore' | 'confidence'>): string {
  if (todo.tier === 'rule') return '规则待办';
  if (todo.tier === 'manual') return '手工建的';
  return `规则 ${todo.ruleScore.toFixed(2)} · 模型 ${todo.confidence.toFixed(2)}`;
}

/** The state a to-do is in for the page: a postponed one whose time has come counts as running. */
export function statusOf(todo: Pick<Todo, 'status' | 'snoozeUntil'>, now: number): TodoStatus {
  return todo.status === 'snoozed' && todo.snoozeUntil !== null && todo.snoozeUntil <= now ? 'active' : todo.status;
}

/** Work the owner gave to somebody (2026-12-19): a to-do with a name in `assignee`. It is the owner's to keep track of, not to do. */
export const isGiven = (todo: Pick<Todo, 'assignee'>): boolean => todo.assignee !== '';

/** What waits for the owner's "yes": a to-do still pending, or one put off before he said yes (2026-12-19, found in review: cut by status alone, such a one stood with the confirmed ones). */
export function isWaiting(todo: Pick<Todo, 'status' | 'confirmed'>): boolean {
  return todo.status === 'pending' || (todo.status === 'snoozed' && !todo.confirmed);
}

/** Whom it was given to; one still waiting for the owner's "yes" says that the owner gave it. '' for a to-do of the owner's own. */
export function givenWords(todo: Pick<Todo, 'status' | 'assignee' | 'confirmed'>): string {
  if (!isGiven(todo)) return '';
  return `${isWaiting(todo) ? '我派的 · ' : ''}交给${todo.assignee}`;
}

/**
 * That the other side answered - said it is done, or sent a file: a prompt to the owner, never a closing. '' where it did not,
 * and once the piece is closed or dismissed: nothing waits for him then (found in review on 2026-12-19).
 * What was said is known from that day; where a reading does not carry it, it is said as it always was.
 */
export function evidenceWords(todo: Pick<Todo, 'status' | 'evidenceAt' | 'evidenceReason'>): string {
  if (todo.evidenceAt === null || !(todo.status === 'pending' || todo.status === 'active' || todo.status === 'snoozed')) return '';
  return todo.evidenceReason === '对方发来了文件' ? '对方发来了文件，等你确认闭环' : '对方说已完成，等你确认闭环';
}

/** What the shell says as the other side's word about work given out arrives (2026-12-19): who, of what, and what was said. Nothing is invented where nothing is said. */
export function evidenceNotice(one: { title?: string; assignee?: string; reason?: string }): string {
  const from = one.assignee === undefined || one.assignee === '' ? '对方' : one.assignee;
  const unnamed = one.title === undefined || one.title === '';
  // The page is named, not one of its lists: a file can come for a piece still waiting in 待确认.
  if (one.reason === '对方发来了文件') return unnamed ? `${from}发来了一个文件，去待办页看一眼。` : `${from}发来了「${one.title}」的文件，去待办页看一眼。`;
  return unnamed ? `${from}说一件你派出去的活已完成，等你确认闭环。` : `${from}说「${one.title}」已完成，等你确认闭环。`;
}

/** The sentence of a reminder of the owner's own to-do, which carries no words of its own. */
const OWN_REMINDER = '有一条待办到点了，去看看。';
/**
 * What the shell shows next. At nine o'clock the report and every reminder that is due are told in one tick, and each
 * used to push the last off screen: the fixed sentence is not let over words of their own (found in review on
 * 2026-12-19). Words still give way to words.
 */
export function nextNotice(shown: string | null, words: string): string {
  if (shown !== null && shown !== OWN_REMINDER && words === OWN_REMINDER) return shown;
  return words;
}

/** What a to-do may be merged into: only what is open and given as it was - to the same person, or to none - which is what the workbench itself allows. */
export function mergeChoices<T extends Pick<Todo, 'id' | 'status' | 'assignee'>>(detail: T, todos: T[]): T[] {
  return todos.filter((one) => one.id !== detail.id && (one.status === 'pending' || one.status === 'active' || one.status === 'snoozed') && one.assignee === detail.assignee);
}

/** How a choice of a merge is named: work given out says whom it was given to, for the same title can be two people's work. */
export function mergeLabel(one: Pick<Todo, 'title' | 'status' | 'assignee' | 'confirmed'>): string {
  return isGiven(one) ? `${one.title}（${givenWords(one)}）` : one.title;
}

/**
 * What is sent to enter a piece of work given out by hand: a due time only where one was given. The address
 * refuses a null one, so none is sent at all where the field was left empty.
 */
export function givenEntry({ assignee, title, due }: { assignee: string; title: string; due: string }): { title: string; assignee: string; dueAt?: number; dueText?: string } {
  const body = { title: title.trim(), assignee: assignee.trim() };
  if (due === '') return body;
  return { ...body, dueAt: new Date(due).getTime(), dueText: '' };
}

/** What the button that finishes a to-do is called: closing the loop where work was given out. */
export function finishWords(todo: Pick<Todo, 'assignee'>): string {
  return isGiven(todo) ? '已闭环' : '完成';
}

/** The line of the today page about work given out: how many are not closed, and how many of those are due by today. Nothing when there are none. */
export function givenLine(counts: { delegated: number; delegatedDue: number }): string {
  if (counts.delegated <= 0) return '';
  return counts.delegatedDue > 0 ? `我派出去的还有 ${counts.delegated} 件没闭环，其中 ${counts.delegatedDue} 件今天到期或已过期` : `我派出去的还有 ${counts.delegated} 件没闭环`;
}

/** What the system page says of a message the model judged to be somebody else's task, which it does only where it named that somebody. */
export function judgedWords(one: { assignee: string; title: string; reason: string }): string {
  return `模型说这是交给${one.assignee}的事${one.title === '' ? '' : `：${one.title}`}${one.reason === '' ? '' : `（${one.reason}）`}`;
}

/** Who the model is told the recipient is. Nothing is invented where nothing is recorded. */
export function whoWords(who: { name: string; dept: string }): string {
  if (who.name === '') return '模型知道的收件人：未记录';
  return `模型知道的收件人：${who.name}${who.dept === '' ? '' : `（${who.dept}）`}`;
}

/** What a state is called on the page. */
export const STATUS_WORDS: Record<TodoStatus, string> = {
  pending: '待确认',
  active: '进行中',
  snoozed: '已延后',
  done: '已完成',
  cancelled: '已取消',
  expired: '已过期',
  merged: '已合并',
};

/** The four ways of putting a to-do off. */
export const SNOOZE = [
  { value: '1h', label: '1 小时后' },
  { value: 'tonight', label: '今晚 20:00' },
  { value: 'tomorrow', label: '明天 9:00' },
  { value: 'pick', label: '选一个时间' },
] as const;

/** The five reasons for saying something is no to-do; the first, fourth and fifth also keep the same words out for good. */
export const REASONS = [
  { value: 'notice', label: '通知无需执行' },
  { value: 'done', label: '已完成' },
  { value: 'duplicate', label: '重复' },
  { value: 'not_mine', label: '不归我' },
  { value: 'unrelated', label: '无关' },
] as const;

export const reasonWords = (value: string): string => REASONS.find((one) => one.value === value)?.label ?? value;

/**
 * What a refusal of the to-do addresses is in words of its own: a state that does not allow the act, a limit of
 * thirty days, a word that is already there. Null when the failure keeps the words it already has - a fault, a
 * lost connection - so that no refusal is passed off as the workbench being broken.
 */
export function refusalNeedsReload(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const { status, code } = error as { status?: unknown; code?: unknown };
  return (status === 409 && code === 'wrong state') || (status === 404 && code === 'not found');
}

export function refusalWords(error: unknown): string | null {
  if (error === null || typeof error !== 'object') return null;
  const { status, code } = error as { status?: unknown; code?: unknown };
  // The one failure that is a refusal with words of its own (2026-12-21): a key given from the page that could not be written changed nothing.
  if (typeof code !== 'string' || (status !== 409 && status !== 404 && !(status === 500 && code === 'secrets not written'))) return null;
  const WORDS: Record<string, string> = {
    'wrong state': '这一条现在的状态做不了这个操作，列表已经更新。',
    'too late': '过了三十天，不能重开或撤销。',
    duplicate: '这个词已经有了。',
    builtin: '内置的词只能关掉，不能改，也不能删。',
    'todo busy': '识别正在跑一轮，等它结束再试。',
    // The asking page (2026-12-22): one refusal for each of four reasons.
    'ask busy': '这一问的上一轮还没答完，等它答完再问。',
    'ask limit': '今天的问答额度用完了。明天再来，或者在问答设置里调高。',
    'ask no model': '清单里没有管问答的模型。',
    'ask full': '这一问已经 30 轮了，另起一问接着说。',
    'not found': '它已经不在了，列表已经更新。',
    'model exists': '这个地址上已经有这个模型了。',
    'last model': '清单里只剩这一个，不能删；不想用就停用它。',
    'no key': '这个模型还没有 key，先填一把再测。',
    'secrets not written': 'key 没能写进本机的 secrets 文件，什么都没有改。',
  };
  return WORDS[code] ?? null;
}

/**
 * What is said of a list of to-dos whose reading failed. With rows of the time before still on screen the cause is
 * not the point - that they are old is, and the way to try again; with nothing on screen, what went wrong.
 */
export function failedListFailure(read: { data: Todo[] | null; failure: Failure | null }): Failure {
  if (read.data !== null && read.data.length > 0) return { kind: 'broken', title: '待办没有刷新成功，下面还是上次的内容', detail: '可以再试一次。' };
  return read.failure ?? { kind: 'broken', title: '没读到待办', detail: '可以再试一次。' };
}
