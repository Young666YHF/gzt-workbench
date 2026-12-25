/**
 * The first layer of finding what the owner has to do: the rules that look at
 * a message's words (the spec's 8.1). Free and at once, where the model is
 * slow and costs; a message has to pass them before the model reads it.
 *
 * The kinds and the seed words of the book are the seventh migration's (see
 * `../db/migrations.js`): the threads of the sync stamp themselves by the
 * files they load, and must not load this module for the seed's sake.
 */
import { createHash } from 'node:crypto';
import { TODO_RULE_KINDS, TODO_RULE_SEED } from '../db/migrations.js';

export { TODO_RULE_KINDS as KINDS, TODO_RULE_SEED as SEED };

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
/** Half past five in the afternoon: the end of the working day, when a day is named without a time. */
const END_OF_WORK = { hour: 17, minute: 30 };
const WIDE = /[\p{Script=Han}　-〿＀-￯]/gu;

const round = (value) => Math.round(value * 100) / 100;

/** The start of the day a moment is in. */
function startOf(at) {
  return new Date(at).setHours(0, 0, 0, 0);
}

/** A moment on a day (given by its start), at an hour and a minute. */
function onDay(day, hour, minute) {
  return new Date(day).setHours(hour, minute, 0, 0);
}

function addDays(day, count) {
  const date = new Date(day);
  date.setDate(date.getDate() + count);
  return date.getTime();
}

const weekdayOf = (day) => new Date(day).getDay();

/** How many tokens a text is, by the model's reckoning: one a Chinese character or a full-width sign, one to four of the rest. */
export function estimateTokens(text) {
  const said = String(text ?? '');
  const wide = (said.match(WIDE) ?? []).length;
  return wide + Math.ceil([...said.replace(WIDE, '')].length / 4);
}

/**
 * Whether a text is nothing but an answer ("收到", "好的，谢谢"): no more than twelve characters once the
 * signs are gone, and every one of them a word of acknowledgement.
 */
function isAnswer(text, acks) {
  const bare = text.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  if (bare === '' || [...bare].length > 12) return false;
  const words = acks.map((rule) => rule.pattern.toLowerCase()).sort((one, other) => other.length - one.length);
  let left = bare;
  for (let pass = 0; pass < 12 && left !== ''; pass += 1) {
    const before = left;
    for (const word of words) left = left.split(word).join('');
    if (left === before) return false;
  }
  return left === '';
}

const NOTHING = Object.freeze({ score: 0, hits: [], clue: false, due: null });

/** Under what the owner's own words are kept off the lists, apart from the same words sent to him (2026-12-19). */
export const OWN_WORDS = 'own:';

/**
 * How much a message looks like something the owner has to do, between 0 and 1.
 *
 * A message is a candidate only with a clue: a time word of the book, a time read by the code (a clock time, a
 * date, a span), or an action word. The rest is what the spec adds and takes away: at the owner, said straight
 * to the owner, pinned, with a file; a mass message, a sender who was said to cry wolf, a word that says it is
 * no to-do. `due` is what `parseDue` reads of the same words at the same clock.
 */
export function scoreMessage(
  message,
  { rules = [], atMe = false, direct = false, pinned = false, withFile = false, senderFalseAlarms = 0, senderConfirmed = 0, now = Date.now() } = {},
) {
  const text = String(message?.text ?? '');
  const on = (kind) => rules.filter((rule) => rule.kind === kind && Number(rule.enabled) !== 0);
  const hits = [];
  const find = (kind) => {
    for (const rule of on(kind)) {
      if (text.includes(rule.pattern)) hits.push({ id: rule.id, kind, pattern: rule.pattern });
    }
  };
  if (isAnswer(text, on('ack'))) return NOTHING;
  const due = parseDue(text, now);
  find('time');
  find('action');
  const time = due !== null || hits.some((hit) => hit.kind === 'time');
  const actions = hits.filter((hit) => hit.kind === 'action').length;
  if (!time && actions === 0) return NOTHING;
  let score = (time ? 0.35 : 0) + (actions > 0 ? 0.3 + 0.1 * Math.min(2, actions - 1) : 0);
  if (atMe) score += 0.15;
  if (direct) score += 0.15;
  if (pinned) score += 0.1;
  if (withFile) score += 0.05;
  if (!atMe && !direct) score -= 0.2;
  if (senderFalseAlarms >= 3 && senderFalseAlarms > 2 * senderConfirmed) score -= 0.15;
  find('negation');
  score -= 0.3 * hits.filter((hit) => hit.kind === 'negation').length;
  return { score: round(Math.min(1, Math.max(0, score))), hits, clue: true, due };
}

/* Reading a due time in words. Three things are read: a day (today, Friday, the 15th, the end of the month),
   a time on it (five o'clock, before the end of the day), and a span (within three days). A clock time or a
   date written in figures is a deadline only where the text says so: "before" or "by" beside it, or a day
   named in words beside it. "The meeting is at 10" names a time and asks for nothing. */

/** A clock time: 17:00, 9点, 下午3点半, 今晚8点. Not "第3点". */
const CLOCK = /(?:(上午|下午|晚上|中午|凌晨|傍晚|今晚|明早|明晚)\s*)?(?<!第)([01]?\d|2[0-4])(?:\s*[:：]\s*([0-5]\d)|\s*点\s*(半|[一三]刻|[0-5]?\d\s*分?)?)/gu;
/** A date in figures: 12月15日, 12月15号, 2027年1月5号. */
const DATE = /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/gu;
/** A span: 3日内, 两个工作日内, 5小时内. */
const SPAN = /(\d+|[一二两三四五六七八九十]{1,3})\s*个?\s*(工作)?(日|天|小时|分钟|周|星期)(?:之内|内)/gu;
/** A day in words. "本周" alone is the Friday of this week, "下周" of the next. */
const DAY_WORD = /今天|今日|明天|明日|后天|月底|季度末|年底|(下|本|这)\s*(?:周|星期)(\s*[日一二三四五六])?|(?:周|星期)\s*([日一二三四五六])|下班前/gu;
const WHEEL = '日一二三四五六';
/** Half an hour, a quarter past, a quarter to. */
const PARTS = { 半: 30, 一刻: 15, 三刻: 45 };
const DIGITS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** A number from one to ninety-nine, in Chinese or in figures. */
function numeral(word) {
  if (/^\d+$/u.test(word)) return Number(word);
  const digit = (part) => DIGITS[part] ?? 0;
  if (!word.includes('十')) return digit(word);
  const [tens, ones] = word.split('十');
  return (tens === '' ? 1 : digit(tens)) * 10 + digit(ones);
}

/** The start of the day a date in figures names, or undefined when there is no such day. Without a year, a day that is over is of the year coming. */
function dayOfFigures(year, month, day, now) {
  const thisYear = new Date(now).getFullYear();
  for (const candidate of year === undefined ? [thisYear, thisYear + 1] : [Number(year)]) {
    const date = new Date(candidate, Number(month) - 1, Number(day));
    const real = date.getFullYear() === candidate && date.getMonth() === Number(month) - 1 && date.getDate() === Number(day);
    if (real && (year !== undefined || onDay(date.getTime(), 23, 59) >= now)) return startOf(date.getTime());
  }
  return undefined;
}

/** The start of the day a day in words names. `weekday` is a character of the wheel. */
function dayOfWords(word, prefix, weekday, now) {
  const today = startOf(now);
  if (word === '今天' || word === '今日') return today;
  if (word === '明天' || word === '明日') return addDays(today, 1);
  if (word === '后天') return addDays(today, 2);
  const date = new Date(today);
  if (word === '月底' || word === '季度末' || word === '年底') {
    const month = word === '月底' ? date.getMonth() : word === '季度末' ? date.getMonth() - (date.getMonth() % 3) + 2 : 11;
    // The last day of a month is day zero of the month after it. The end of a period that is over is the end of the one coming.
    let last = new Date(date.getFullYear(), month + 1, 0).getTime();
    if (word !== '年底' && onDay(last, END_OF_WORK.hour, END_OF_WORK.minute) < now) last = new Date(date.getFullYear(), month + 2, 0).getTime();
    return last;
  }
  if (prefix === '下') return addDays(today, 7 - ((weekdayOf(today) + 6) % 7) + ((WHEEL.indexOf(weekday) + 6) % 7));
  return addDays(today, (WHEEL.indexOf(weekday) - weekdayOf(today) + 7) % 7);
}

/** The moment a span ends: hours from now, days from today to the end of that day, working days stepping over a weekend. */
function endOfSpan(count, working, unit, now) {
  const number = numeral(count);
  if (unit === '小时') return now + number * HOUR;
  if (unit === '分钟') return now + number * MINUTE;
  let day = startOf(now);
  for (let left = unit === '周' || unit === '星期' ? 7 * number : number; left > 0; ) {
    day = addDays(day, 1);
    if (!working || weekdayOf(day) % 6 !== 0) left -= 1;
  }
  return onDay(day, END_OF_WORK.hour, END_OF_WORK.minute);
}

/**
 * The due time a text names, as `{ at, text }`, where `text` is what the message said of it; or null when it
 * names none. Nothing is guessed: a time that cannot be read is not read.
 */
export function parseDue(text, now = Date.now()) {
  const said = String(text ?? '');
  const today = startOf(now);
  const named = [...said.matchAll(DAY_WORD)].filter((match) => match[0] !== '下班前');
  // Figures are a deadline only where the text says so, or beside a day named in words. "Before" may stand after
  // the clock time that follows a date: 12月15日上午9点前.
  const found = [...said.matchAll(CLOCK), ...said.matchAll(DATE)].sort((one, other) => one.index - other.index);
  const beforeIt = (end, depth = 0) =>
    /^\s*(?:之?前|截止)/u.test(said.slice(end)) ||
    (depth < 2 && found.some((next) => next.index >= end && /^\s*$/u.test(said.slice(end, next.index)) && beforeIt(next.index + next[0].length, depth + 1)));
  const isDeadline = (match) => named.length > 0 || /(?:截止|截至)\s*$/u.test(said.slice(0, match.index)) || beforeIt(match.index + match[0].length);
  const clocks = found.filter((match) => !/[日号]$/u.test(match[0]) && isDeadline(match));
  const dates = found.filter((match) => /[日号]$/u.test(match[0]) && isDeadline(match));
  const firstWord = named[0];
  const firstDate = dates[0];
  const wordFirst = firstWord !== undefined && (firstDate === undefined || firstDate.index > firstWord.index);
  const clock = clocks[0];
  const prefix = clock?.[1];

  let day = today;
  let dayText = '';
  if (wordFirst) {
    const weekday = (firstWord[2] ?? firstWord[3] ?? '').trim() || '五';
    day = dayOfWords(firstWord[0], firstWord[1], weekday, now);
    dayText = firstWord[0];
  } else if (firstDate !== undefined) {
    day = dayOfFigures(firstDate[1], firstDate[2], firstDate[3], now);
    if (day === undefined) return null;
    dayText = firstDate[0];
  } else if (prefix === '明早' || prefix === '明晚') {
    day = addDays(today, 1);
  } else if (clock === undefined && !said.includes('下班前')) {
    const [span] = said.matchAll(SPAN);
    return span === undefined ? null : { at: endOfSpan(span[1], span[2] === '工作', span[3], now), text: span[0] };
  }

  let at;
  let timeText = '';
  if (clock === undefined) {
    at = onDay(day, END_OF_WORK.hour, END_OF_WORK.minute);
    if (said.includes('下班前')) timeText = '下班前';
  } else {
    let hour = Number(clock[2]);
    const minute =
      clock[3] !== undefined
        ? Number(clock[3])
        : clock[4] === undefined
          ? 0
          : clock[4] in PARTS
            ? PARTS[clock[4]]
            : Number(clock[4].trim().replace(/分$/u, ''));
    if (hour < 12 && ['下午', '晚上', '中午', '今晚', '明晚'].includes(prefix)) hour += 12;
    // A small hour said bare that has gone by, while its evening twin is still ahead, is the evening one.
    if (prefix === undefined && hour < 8 && onDay(today, hour, minute) <= now && onDay(today, hour + 12, minute) > now) hour += 12;
    at = onDay(day, hour, minute);
    timeText = clock[0].trim().replace(/\s+/gu, ' ').replace(/：/gu, ':');
  }
  // The weekday that is today is the one coming once its time has gone by. A day that is today, named without
  // a time, ends with the day once the working day is over.
  const todaysWeekday = wordFirst && firstWord[1] !== '下' && day === today && /[周星]/u.test(firstWord[0]);
  if (todaysWeekday && at < now) at = addDays(at, 7);
  else if (clock === undefined && day === today && at < now) at = onDay(day, 23, 59);
  return { at, text: [dayText, timeText].filter((part) => part !== '').join(' ') };
}

/* The fingerprint of a text: what lets two copies of one message know each other. Only the words count. */

/** Whether the last line of a text is a signature: ways to reach someone, or an office's name or a person's, and nothing asked in it. */
function isSignature(line) {
  const said = line.trim();
  if (said === '' || [...said].length > 30) return false;
  if (/电话|邮箱|手机|联系|地址|传真|网址|微信/u.test(said)) return true;
  if (/\d|请|发|交|送|报|转|给/u.test(said)) return false;
  if ([...TODO_RULE_SEED.time, ...TODO_RULE_SEED.action].some((word) => said.includes(word))) return false;
  return /^(?:[\p{Script=Han}]{2,20}(?:部|司|局|科|处|室|站|队|中心|办公室|公司|集团|委员会|单位|分院|学院|学校|医院)|[\p{Script=Han}]{2,4})$/u.test(said);
}

/** A text with what was not said here taken away: the quoted history, and the signature at the end. */
export function plainOf(text) {
  const said = String(text ?? '');
  const cut = said.search(/——/u);
  const lines = (cut < 0 ? said : said.slice(0, cut)).split(/\r?\n/u);
  while (lines.length > 1 && isSignature(lines.at(-1))) lines.pop();
  return lines.join('\n').trim();
}

/** The words of a text: no spacing or signs, no addressees, no thanks at the end, no signature, nothing after a quoted history. */
function wordsOf(text) {
  let said = plainOf(text).replace(/@[\p{L}\p{N}_·\-]{1,15}(?=\s|$|[，。！？,!?：:])/gu, '');
  for (let pass = 0; pass < 5; pass += 1) {
    const shorter = said.replace(/(?:谢谢|感谢|辛苦了|辛苦|麻烦了|多谢|不客气)[!！。．.\s～~]*$/u, '');
    if (shorter === said) break;
    said = shorter;
  }
  return said.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
}

/** The fingerprint of a text: the same words with other spacing, signs, addressees, thanks or signature give the same. */
export function fingerprintOf(text) {
  return createHash('sha1').update(wordsOf(String(text ?? ''))).digest('hex');
}
