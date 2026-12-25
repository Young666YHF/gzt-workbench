/** How instants and amounts are written on the pages. Local time throughout. */

const pad = (n: number) => String(n).padStart(2, '0');
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** The day a moment falls on, as a plain number of days: by its local date, whatever the clock says. */
const dayNumber = (ms: number): number => {
  const d = new Date(ms);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000;
};

/**
 * A moment in a list, by how far it is: the time today, `昨天` and the time
 * yesterday, the month and day this year, the whole date before.
 */
export function formatWhen(ms: number, now: number): string {
  const days = dayNumber(now) - dayNumber(ms);
  const d = new Date(ms);
  if (days <= 0) return formatClock(ms);
  if (days === 1) return `昨天 ${formatClock(ms)}`;
  if (d.getFullYear() === new Date(now).getFullYear()) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The day a group of moments falls on, in words: today, yesterday, the date with its weekday, the whole date. */
export function formatDay(ms: number, now: number): string {
  const days = dayNumber(now) - dayNumber(ms);
  const d = new Date(ms);
  if (days === 0) return '今天';
  if (days === 1) return '昨天';
  if (d.getFullYear() === new Date(now).getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAYS[d.getDay()]}`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

/** How long ago a moment was, in round units: just now, minutes, hours, days. */
export function formatAgo(ms: number, now: number): string {
  const passed = Math.floor((now - ms) / 1000);
  if (passed < 60) return '刚刚';
  if (passed < 3_600) return `${Math.floor(passed / 60)} 分钟前`;
  if (passed < 86_400) return `${Math.floor(passed / 3_600)} 小时前`;
  return `${Math.floor(passed / 86_400)} 天前`;
}

/** The most one conversation is shown to have of what is new; at it, the page says "more". */
const MOST_SHOWN = 1000;

/** A count as a badge shows it: zero is nothing (an empty string), and more than a page can say is `999+`. */
export function countWord(count: number): string {
  if (count <= 0) return '';
  return count >= MOST_SHOWN ? '999+' : String(count);
}

export function formatDateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Month, day and time, for something that happened this year. */
export function formatShortDateTime(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A duration in words: minutes under an hour, hours and minutes under a day, days and hours after. */
export function formatUptime(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 60) return '不到 1 分钟';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes % 60} 分`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? `${days} 天` : `${days} 天 ${hours % 24} 小时`;
}

/** A large count in words: up to four figures as they are, from ten thousand in ten-thousands with one decimal. */
export function formatCount(count: number): string {
  if (count < 10_000) return String(count);
  const tenth = Math.round(count / 1_000) / 10;
  // 10,000 is "1 万", not "1.0 万".
  return `${Number.isInteger(tenth) ? tenth.toFixed(0) : tenth.toFixed(1)} 万`;
}

/** A count with the word for what it counts, as the pages write it: a space before the word up to four figures ("9999 条"), and none after a 万 ("3.2 万条"). */
export function countUnit(count: number, unit: string): string {
  return count < 10_000 ? `${count} ${unit}` : `${formatCount(count)}${unit}`;
}

/** The size of a file: bytes up to a kilobyte, then kilobytes, megabytes and gigabytes, with one decimal from a megabyte on. */
export function formatSize(bytes: number): string {
  const KB = 1024;
  const MB = KB * KB;
  const size = Math.max(0, Math.floor(bytes));
  if (size < KB) return `${size} B`;
  if (size < MB) return `${Math.round(size / KB)} KB`;
  if (size < KB * MB) return `${(size / MB).toFixed(1)} MB`;
  return `${(size / (KB * MB)).toFixed(1)} GB`;
}
