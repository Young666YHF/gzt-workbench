/**
 * What the asking page works out itself (2026-12-22): the days a period holds, what a question is called, the words of
 * each state, what a turn is sent with, and how an answer is cut into what is shown. Nothing here asks the workbench.
 *
 * An answer is plain text. Its sources are numbers in brackets; the page cuts the text into its words and its numbers
 * (`linesOf`), and never makes markup of what a model wrote.
 */
import { dayOf } from './board.ts';
import { refusalWords } from './todos.ts';

export type AskSpan = 'all' | 'today' | 'yesterday' | 'week' | 'lastWeek' | 'month';
export type AskChannel = 'all' | 'wecom' | 'mail' | 'qmx';
export type AskPeriod = 'today' | 'yesterday' | 'week' | 'lastWeek' | 'month' | 'custom';
/** What the next thing typed is sent as: a lookup, or a summary. */
export type AskMode = 'lookup' | 'summary';

/** What a turn was asked with. A revision of a summary carries no time of its own: it is the time of the first turn. */
export type AskRequest =
  | { kind: 'lookup'; channel: AskChannel; span: AskSpan; words?: string[][]; dates?: { since: string | null; until: string | null } | null; fallback?: boolean; dayMiss?: boolean; retryOf?: number }
  | { kind: 'summary'; since?: string; until?: string; retryOf?: number };

/** A piece of an answer: some words, or the numbers of the sources that follow them. */
export type Part = { text: string } | { marks: number[] };

export type AskFailure = { at: number; kind: string; status: number };

/** A message a turn points at, as it stands now. One that was taken back says so, and says nothing of what it said. */
export type MessageSource = {
  id: number;
  kind: 'message';
  /** The number the answer cites it by. */
  n: number;
  conversationId: number;
  channel: string;
  conversationTitle: string;
  convType: string;
  sender: string;
  sentAt: number;
  text: string;
  revoked: boolean;
  cited: boolean;
  /** Of what was said beside a message: the message it belongs to. */
  of?: number;
};

export type TodoSource = { id: number; kind: 'todo'; n?: number; title: string; status: string; dueText: string; assignee: string; cited: boolean };

/** A message as a row shows it: what the page is told of a message a turn points at. */
export type MessageRowOf = Pick<MessageSource, 'id' | 'conversationId' | 'channel' | 'conversationTitle' | 'convType' | 'sender' | 'sentAt' | 'text' | 'revoked' | 'n'>;

/** One line of the facts a summary was written from: the numbers themselves, a to-do, a message of the owner's own or one sent to the owner, or a piece of work given out that was answered (the to-do, with the message the answer was in). */
export type FactRow =
  | { n: number; group: 'numbers'; kind: 'numbers'; id: null; cited: boolean }
  | ({ n: number; group: string; cited: boolean } & Omit<TodoSource, 'n' | 'cited'>)
  | ({ n: number; group: string; cited: boolean } & Omit<MessageSource, 'n' | 'cited'>)
  | ({ n: number; group: string; cited: boolean } & Omit<TodoSource, 'kind' | 'n' | 'cited'> & { kind: 'evidence'; message: MessageRowOf });

/** What a summary's sources are: its numbers, the lines of its facts, which of them the answer cites, how many lines of the answer cite nothing, and how many lines each group brought. */
export type SummarySources = { numbers: Record<string, unknown>; facts: FactRow[]; cited: number[]; unmarked: number; brought: Record<string, { shown: number; of: number }> };

export type AskSources =
  | { messages: MessageSource[]; around: MessageSource[]; earlier: MessageSource[]; todos: TodoSource[]; none: boolean }
  | SummarySources;

export type AskTurn = {
  id: number;
  threadId: number;
  at: number;
  /** What was asked, or the owner's note to a summary, or what a revision asks of the draft. */
  question: string;
  kind: AskMode | '';
  status: 'waiting' | 'working' | 'done' | 'failed';
  answer: string;
  parts: Part[];
  model: string;
  request: AskRequest;
  retryOf?: number;
  searched: number;
  /** The kind of a failure, one of a few words; '' where the turn did not fail. */
  error: string;
  tookMs: number;
  tokens: number;
  ahead: number;
  unmarked?: number;
  sources: AskSources;
};

export type AskThread = { id: number; kind: AskMode; title: string; createdAt: number; updatedAt: number };
export type ThreadAnswer = { thread: AskThread; turns: AskTurn[] };
export type AskSettings = { dailyAsks: number; dailyTokens: number; format: string };
export type AskOverview = {
  settings: AskSettings;
  today: { asks: number; tokens: number };
  ready: boolean;
  queue: { busy: boolean; queued: number };
  threads: { id: number; kind: AskMode; title: string; updatedAt: number; turns: number; last: { status: AskTurn['status'] } }[];
  more: boolean;
};

/** The most a question holds, and a note to a summary; a custom time at the most this many days. */
export const MOST_QUESTION_CHARACTERS = 500;
export const MOST_NOTE_CHARACTERS = 200;
export const MOST_DAYS = 62;

/** The settings of the page as the workbench keeps them (the same values as `src/ask/store.js`): what may be asked and spent in a day, and the format of a summary. */
export const DEFAULT_SETTINGS: AskSettings = { dailyAsks: 50, dailyTokens: 500_000, format: '四段：完成、在做、下周计划、需要协调。每段两到四条，一条一句话，写明对象和时间。用第一人称，不超过 400 字。' };
/** What a setting may be: turns a day; tokens a day in ten-thousands; the length of a format. */
export const ASK_RANGES = { dailyAsks: [1, 200], dailyTokens: [5, 200], format: 500 } as const;
/** The token figure of the settings is typed in ten-thousands. */
export const TEN_THOUSAND = 10_000;

export const SPANS: { value: AskSpan; label: string }[] = [
  { value: 'all', label: '不限' },
  { value: 'today', label: '今天' },
  { value: 'yesterday', label: '昨天' },
  { value: 'week', label: '本周' },
  { value: 'lastWeek', label: '上周' },
  { value: 'month', label: '本月' },
];

export const CHANNELS: { value: AskChannel; label: string }[] = [
  { value: 'all', label: '全部渠道' },
  { value: 'wecom', label: '企微' },
  { value: 'mail', label: '邮件' },
  { value: 'qmx', label: '密信' },
];

export const PERIODS: { value: AskPeriod; label: string }[] = [
  { value: 'today', label: '今天' },
  { value: 'yesterday', label: '昨天' },
  { value: 'week', label: '本周' },
  { value: 'lastWeek', label: '上周' },
  { value: 'month', label: '本月' },
  { value: 'custom', label: '自定义' },
];

/** The groups the facts of a summary are shown under, in the order the workbench gathers them. */
export const FACT_GROUPS: { key: string; label: string }[] = [
  { key: 'numbers', label: '数字' },
  { key: 'finished', label: '完成的待办' },
  { key: 'open', label: '现在开着的待办' },
  { key: 'made', label: '这段时间新建的待办' },
  { key: 'givenWaiting', label: '派出去还没有回音的' },
  { key: 'answered', label: '派出去有回音的' },
  { key: 'mine', label: '我发的消息' },
  { key: 'toMe', label: '发给我的消息' },
];

/** The sentences that are the workbench's own, which an answer may be. */
export const NOT_FOUND = '没找到相关的消息。换个说法，或者写上人名、文件名、项目名再试。';
export const FALLBACK_NOT_FOUND = '这次模型没有把问题拆成词，只按问话里的字找了，没找到。稍后再试，或者写上人名、文件名再问。';
export const NOT_A_LOOKUP = '这个我只能在消息里查。';
export const DRAFT_WORDS = '这是草稿，数字和条目都来自工作台的记录，请核对后再用';
export const NO_SOURCE_WORDS = '这段回答没有标出处，请对照下面找过的消息看';
export const DROPPED_WORDS = '（没有依据，已略去）';
export const REVOKED_WORDS = '已撤回';
/** The workbench's own "nothing" (「这段时间没有。」) at the end of a line, with its full stop or without (a model now and then leaves it out). The same rule as the count of lines left out in `src/ask/engine.js`. */
const NOTHING_AT_THE_END = /这段时间没有。?$/u;
/** A heading without its colon, as a model now and then writes one: words alone (a bracket, a date or a 「、」 may be in it), sixteen characters at the most, none of the marks of a sentence or of a list. The same rule as the count of lines left out in `src/ask/engine.js`. */
const HEADING_WORDS = /^[\p{L}][\p{L}\p{N}\s（）()·、—-]{0,15}$/u;

const DAY_MS = 86_400_000;
const pad = (n: number) => String(n).padStart(2, '0');
const keyOf = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const onDay = (date: Date, days: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
const WORDS_OF_CHANNEL: Record<AskChannel, string> = { all: '全部渠道', wecom: '企微', mail: '邮件', qmx: '密信' };
const WORDS_OF_SPAN: Record<AskSpan, string> = { all: '不限', today: '今天', yesterday: '昨天', week: '本周', lastWeek: '上周', month: '本月' };

/** The first day of the week a moment is in (the week begins on Monday), and that day's midnight. */
const weekOf = (now: number) => {
  const date = new Date(now);
  const today = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  return { today, monday: onDay(today, -((today.getDay() + 6) % 7)) };
};

/** `12 月 14 日`, as a page writes a day it names. */
const dayWords = (key: string) => {
  const day = dayOf(key);
  return day === null ? key : `${day.month} 月 ${day.day} 日`;
};

/** `12月14日`, as a question of the history is named by a time. */
const monthDay = (key: string) => {
  const day = dayOf(key);
  return day === null ? key : `${day.month}月${day.day}日`;
};

/**
 * The days a period holds, the first and the last, both in. A custom time is null where one of its days is not a real
 * one, where the last is later than today, or where it holds more than `MOST_DAYS` days.
 */
export function periodRange(period: AskPeriod, now: number, custom: { since: string; until: string }): { since: string; until: string } | null {
  const { today, monday } = weekOf(now);
  switch (period) {
    case 'today':
      return { since: keyOf(today), until: keyOf(today) };
    case 'yesterday':
      return { since: keyOf(onDay(today, -1)), until: keyOf(onDay(today, -1)) };
    case 'week':
      return { since: keyOf(monday), until: keyOf(today) };
    case 'lastWeek':
      return { since: keyOf(onDay(monday, -7)), until: keyOf(onDay(monday, -1)) };
    case 'month':
      return { since: keyOf(new Date(today.getFullYear(), today.getMonth(), 1)), until: keyOf(today) };
    case 'custom': {
      if (!realDay(custom.since) || !realDay(custom.until) || custom.until > keyOf(today)) return null;
      const days = daysBetween(custom.since, custom.until);
      return days >= 1 && days <= MOST_DAYS ? { since: custom.since, until: custom.until } : null;
    }
    default:
      return null;
  }
}

/** Whether a text is a real day as the pages write one: `YYYY-MM-DD`. */
export const realDay = (text: unknown): boolean => dayOf(text) !== null;

/** How many days two days hold between them, both in; 0 where one is not a real day. */
export function daysBetween(since: string, until: string): number {
  const first = dayOf(since);
  const last = dayOf(until);
  if (first === null || last === null) return 0;
  return Math.round((new Date(last.year, last.month - 1, last.day).getTime() - new Date(first.year, first.month - 1, first.day).getTime()) / DAY_MS) + 1;
}

/** What a question of a summary is called: 「总结 12月15日到19日」; one day 「总结 12月15日」. */
export function summaryTitle(since: string, until: string): string {
  const first = dayOf(since);
  const last = dayOf(until);
  if (first === null || last === null) return `总结 ${since} 到 ${until}`;
  const from = monthDay(since);
  const end = monthDay(until);
  if (from === end) return `总结 ${from}`;
  const sameMonth = first.year === last.year && first.month === last.month;
  return `总结 ${from}到${sameMonth ? `${last.day}日` : end}`;
}

/** What a question of a lookup is called: what was asked, in one line, its first thirty characters. */
export function lookupTitle(question: string): string {
  return [...question.replace(/\s+/gu, ' ').trim()].slice(0, 30).join('');
}

/** What a lookup was asked for: its kind, its channel and its time, in words. */
export const isLookup = (request: AskRequest): request is Extract<AskRequest, { kind: 'lookup' }> => request.kind === 'lookup';
/** Whether a lookup's sources are the ones of a lookup (and not the facts of a summary). */
export const lookupSources = (sources: AskSources): sources is Extract<AskSources, { messages: MessageSource[] }> => 'messages' in sources;

/** Where nothing is cited, what was looked at is listed under 「找过的消息」, five rows at the most: what this turn found, then what earlier turns cited — a follow-up that found nothing new lists those (2026-12-23, found in review: the heading stood over an empty list). */
export const lookedAt = (sources: Extract<AskSources, { messages: MessageSource[] }>): MessageSource[] => [...sources.messages, ...sources.earlier].slice(0, 5);

/** Where a lookup was looked for, in words: 「找过的范围：全部渠道，本周（12 月 14 日起）」. A summary has no scope of this kind. */
export function scopeWords(scope: { channel?: string; span?: string }, now: number): string {
  if (scope.channel === undefined || scope.span === undefined) return '';
  const { today, monday } = weekOf(now);
  const first = { week: monday, lastWeek: onDay(monday, -7), month: new Date(today.getFullYear(), today.getMonth(), 1) }[scope.span];
  // The channel and the time are looked up apart: "all" is one word for a channel and another for a time.
  const word = (words: Record<string, string>, key: string) => words[key] ?? key;
  const day = first === undefined ? '' : `（${dayWords(keyOf(first))}起）`;
  return `找过的范围：${word(WORDS_OF_CHANNEL, scope.channel)}，${word(WORDS_OF_SPAN, scope.span)}${day}`;
}

/** Said under the sources where the days the model named held nothing and the messages were found without them (2026-12-23, found in review: only the model was to say so, and nobody told it). */
export const DAY_MISS_WORDS = '模型给的日子里没有搜到，下面是不限日子找到的消息，日子以每条消息为准。';
/** Whether a turn's messages were found without the days the model named, which held nothing. */
export const hadDayMiss = (request: AskRequest): boolean => request.kind === 'lookup' && request.dayMiss === true;

/** The words a lookup searched by, each search on its own, separated by the mark of the page. */
export function searchedWords(request: AskRequest): string {
  return isLookup(request) ? (request.words ?? []).map((words) => words.join(' ')).join('；') : '';
}

/** What is said where a turn waits. The one being answered is ahead of a waiting turn too. */
export function waitingWords(turn: { status: string; ahead: number }): string | null {
  if (turn.status === 'waiting') return `排队中，前面还有 ${Math.max(1, turn.ahead)} 轮。`;
  if (turn.status === 'working') return '正在答，慢的模型要一两分钟。可以先离开，答完留在历史里。';
  return null;
}

/** A word of the stream on the asking page. */
export type Told = { what: string; thread?: number; turn?: number };

/**
 * What a burst of the stream's words means for the question that is open. Every word of the burst counts: a turn that
 * ends and the next one that begins are said in the same instant, and to look at the last alone left the open question
 * saying 「正在答」 after its answer was written (2026-12-23, found in review).
 * 'gone': the open question was removed from somewhere else; 'again': a turn of it began, ended or failed; null: the burst is of other questions.
 */
export function toldFor(burst: Told[], open: number | null): 'gone' | 'again' | null {
  if (burst.some((one) => one.what === 'removed' && one.thread === open)) return 'gone';
  return burst.some((one) => one.what === 'turn' && one.thread === open) ? 'again' : null;
}

export type FailureWords = { text: string; again: boolean; link: 'system' | 'settings' | null };

const FAILURES: Record<string, FailureWords> = {
  restarted: { text: '工作台重启了，这一轮没有答完。', again: true, link: null },
  failed: { text: '几个模型都没答上，这一轮不占次数。', again: true, link: null },
  unreadable: { text: '模型答的东西读不出来。', again: true, link: null },
  'too long': { text: '回答超出了模型的输出上限。把格式里的字数改小，或者把问题问得窄一点。', again: false, link: null },
  'no model': { text: '清单里没有管问答的模型。', again: false, link: 'system' },
  // Count or tokens alike: the page cannot tell them apart, and both are raised in the same place (2026-12-23, found in review: a turn stopped by the count said the token was gone).
  'ask limit': { text: '今天的问答额度用完了（轮数或 token）。明天再来，或者在问答设置里调高。', again: false, link: 'settings' },
};

/** What a 400 of the asking page says: what may be wrong with what was sent. A key that is in it is never said again. */
export const INVALID_WORDS = '问的话或选的范围不合要求：问的最多 500 字、补充最多 200 字，自定义的日子要是真实的日子；问的话和格式里不能有 key 或密码。';

export type Refused = { words: string; link: 'system' | 'settings' | null };

/** What the page says of a refusal: its own words where it has them (the workbench's cause otherwise), and the page that can change what refused. */
export function refusalOf(error: unknown, title: string): Refused {
  const code = error instanceof Error && 'code' in error ? String(error.code) : '';
  return { words: code === 'invalid request' ? INVALID_WORDS : refusalWords(error) ?? title, link: code === 'ask no model' ? 'system' : code === 'ask limit' ? 'settings' : null };
}

/** Why a turn failed, in one sentence; whether it may be asked again; and the page that can change what failed. */
export function failureWords(error: string): FailureWords {
  return FAILURES[error] ?? { text: '这一轮没有答上。', again: true, link: null };
}

export type Choices = { channel: AskChannel; span: AskSpan; period: AskPeriod; custom: { since: string; until: string }; now: number };

/**
 * What the next thing typed is sent with. A lookup carries its channel and its time. A summary carries its time — or
 * nothing where it revises the summary of the thread that is open: then the time is the first turn's. Null where the
 * summary has no time that can be sent.
 */
export function requestFor(mode: AskMode, choices: Choices, thread: { kind: string } | null): AskRequest | null {
  if (mode === 'lookup') return { kind: 'lookup', channel: choices.channel, span: choices.span };
  if (thread?.kind === 'summary') return { kind: 'summary' };
  const range = periodRange(choices.period, choices.now, choices.custom);
  return range === null ? null : { kind: 'summary', ...range };
}

/** What a turn was asked with, without what it found on the way (the words it searched by, the days the model named, whether the fallback was used): what a turn asked again is sent with. */
export function scopeOf(request: AskRequest): AskRequest {
  if (request.kind === 'lookup') return { kind: 'lookup', channel: request.channel, span: request.span };
  return request.since === undefined ? { kind: 'summary' } : { kind: 'summary', since: request.since, until: request.until };
}

/** Whether Enter sends: where there is a mouse and a keyboard it does (Shift+Enter ends a line); under a finger only the button does. */
export const sendsOnEnter = (finePointer: boolean): boolean => finePointer;

/** Whether a text is longer than a number of characters (characters, not bytes). */
export const tooLong = (text: string, most: number): boolean => [...text].length > most;

/** A number of tokens in ten-thousands, with one decimal where it needs one: `10.4 万`, `50 万`. The space is one that does not break a line: on a phone the line folds, and a number is not parted from its 万 (walked on 2026-12-22). */
const tenThousands = (count: number): string => {
  const tenth = Math.round(count / 1000) / 10;
  return `${Number.isInteger(tenth) ? tenth.toFixed(0) : tenth.toFixed(1)}\u00a0万`;
};

/** The usage of the day in one line, against the allowance. */
export function usageWords(today: { asks: number; tokens: number }, settings: AskSettings): string {
  const tokens = settings.dailyTokens >= 10_000 ? `${tenThousands(settings.dailyTokens)}` : String(settings.dailyTokens);
  return `今天问了 ${today.asks} 轮（上限 ${settings.dailyAsks}），用了 ${today.tokens >= 10_000 ? tenThousands(today.tokens) : today.tokens} token（上限 ${tokens}）`;
}

/**
 * What stands over a turn, on the grey block: the first turn of a summary by its time; every other turn, and every
 * turn of a lookup, by what was typed. The workbench keeps the time of the first turn on a revision too, so the time
 * alone cannot tell the first from the others: the thread says which turn is the first.
 */
export function turnWords(turn: Pick<AskTurn, 'question' | 'request' | 'kind'>, first = false): string {
  if (first && turn.kind === 'summary' && turn.request.kind === 'summary' && turn.request.since !== undefined) return summaryTitle(turn.request.since, turn.request.until ?? turn.request.since);
  return turn.question;
}

/** One line of an answer: its words and the numbers of its sources, in the order of the text. */
export type Line = Part[];

/** An answer cut into its lines; an empty line is an empty list. */
export function linesOf(parts: Part[]): Line[] {
  const lines: Line[] = [[]];
  for (const part of parts) {
    if ('marks' in part) {
      lines.at(-1)?.push(part);
      continue;
    }
    const pieces = part.text.split('\n');
    pieces.forEach((piece, at) => {
      if (at > 0) lines.push([]);
      if (piece !== '') lines.at(-1)?.push({ text: piece });
    });
  }
  return lines;
}

export type LineKind = 'blank' | 'cited' | 'heading' | 'nothing' | 'dropped';

/**
 * What a line of a summary is. One that cites a fact is shown (`cited`). A heading, and the workbench's own
 * "nothing", are shown as they are. A line that says something and cites nothing is left out of what is shown
 * (`dropped`): a summary is only what can be followed back to the workbench's records.
 */
export function lineKind(line: Line): LineKind {
  if (line.length === 0) return 'blank';
  if (line.some((part) => 'marks' in part)) return 'cited';
  const said = line.map((part) => ('text' in part ? part.text : '')).join('').trim();
  if (said === '') return 'blank';
  // A heading may have the "nothing" after it on the same line, as a model now and then writes it.
  if (NOTHING_AT_THE_END.test(said)) return 'nothing';
  // A heading ends with a colon; one a model writes without it is a heading all the same: words alone, sixteen characters at the most.
  if (said.endsWith('：') || said.endsWith(':') || HEADING_WORDS.test(said)) return 'heading';
  return 'dropped';
}

/** Whether a draft is shown whole: no line of it cites a fact (the design's A). Then a line that says something and cites nothing is shown too, and copied (2026-12-23, found in review: every such line was replaced by 「没有依据，已略去」). */
export const shownWhole = (sources: AskSources): boolean => lookupSources(sources) === false && sources.cited.length === 0;

/** Whether a line of a summary is shown as it is written: one that cites a fact, a heading, or the workbench's own "nothing"; and every line of a draft that is shown whole. */
export const shownLine = (line: Line, whole: boolean): boolean => {
  const kind = lineKind(line);
  return kind === 'cited' || kind === 'heading' || kind === 'nothing' || (whole && kind === 'dropped');
};

/** The words of a line, without the numbers of its sources. */
export const wordsOf = (line: Line): string => line.map((part) => ('text' in part ? part.text : '')).join('');

/** The words of a lookup's answer, as it is shown, without the numbers of its sources; its blank lines between paragraphs stay. */
export const plainOf = (parts: Part[]): string => parts.map((part) => ('text' in part ? part.text : '')).join('');

/** The words of a summary as it is shown: the lines that are shown, without the numbers of their sources. A line without a source is not copied, nor an empty one; a draft shown whole is copied whole. */
export function copyText(lines: Line[], whole = false): string {
  return lines.filter((line) => shownLine(line, whole)).map(wordsOf).join('\n');
}

const STATUS_WORDS: Record<string, string> = { done: '已完成', pending: '待确认', active: '开着', snoozed: '延后', cancelled: '已取消', expired: '已过期', merged: '已合并', dismissed: '已忽略' };

/** What a to-do says of how it stands, of its deadline, and of whom it was given to (2026-12-23: an expired or a merged one was named by the English word). */
export const toDoWords = (toDo: Pick<TodoSource, 'id' | 'title' | 'status' | 'dueText' | 'assignee'>): string =>
  [STATUS_WORDS[toDo.status] ?? toDo.status, toDo.dueText === '' ? '' : `截止 ${toDo.dueText}`, toDo.assignee === '' ? '' : `派给 ${toDo.assignee}`].filter((one) => one !== '').join('，');

/** Whether an answer is one of the fixed sentences: nothing was found, or the question was not a lookup. */
export function isFixed(answer: string): boolean {
  return answer === NOT_FOUND || answer === FALLBACK_NOT_FOUND || answer === NOT_A_LOOKUP;
}
