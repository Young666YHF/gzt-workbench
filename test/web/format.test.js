import test from 'node:test';
import assert from 'node:assert/strict';
import { countUnit, countWord, formatAgo, formatSize, formatClock, formatDateTime, formatCount, formatDay, formatShortDateTime, formatUptime, formatWhen } from '../../web/src/lib/format.ts';

const at = new Date(2026, 11, 2, 19, 41, 5).getTime();

test('uptime is said in minutes, then hours, then days', () => {
  assert.equal(formatUptime(0), '不到 1 分钟');
  assert.equal(formatUptime(59), '不到 1 分钟');
  assert.equal(formatUptime(60), '1 分钟');
  assert.equal(formatUptime(42 * 60), '42 分钟');
  assert.equal(formatUptime(3 * 3600 + 12 * 60), '3 小时 12 分');
  assert.equal(formatUptime(5 * 3600), '5 小时');
  assert.equal(formatUptime(6 * 86400 + 23 * 3600 + 30 * 60), '6 天 23 小时');
  assert.equal(formatUptime(2 * 86400), '2 天');
  // A clock that moved backwards must not print a negative duration.
  assert.equal(formatUptime(-5), '不到 1 分钟');
});

test('instants are written in local time', () => {
  assert.equal(formatDateTime(at), '2026-12-02 19:41:05');
  assert.equal(formatShortDateTime(at), '12-02 19:41');
  assert.equal(formatClock(at), '19:41');
  // Past midnight, the short date carries into a new day.
  assert.equal(formatShortDateTime(new Date(2026, 0, 1, 0, 5).getTime()), '01-01 00:05');
});

test('a moment is written by how far it is, on the local clock', () => {
  const now = new Date(2026, 11, 4, 23, 5).getTime();
  assert.equal(formatWhen(now - 60_000, now), '23:04');
  assert.equal(formatWhen(new Date(2026, 11, 3, 9, 30).getTime(), now), '昨天 09:30');
  assert.equal(formatWhen(new Date(2026, 10, 1, 9, 30).getTime(), now), '11-01');
  assert.equal(formatWhen(new Date(2025, 11, 4, 9, 30).getTime(), now), '2025-12-04');
  assert.equal(formatDay(now, now), '今天');
  assert.equal(formatDay(new Date(2026, 11, 3, 0, 10).getTime(), now), '昨天');
  assert.equal(formatDay(new Date(2026, 11, 1, 9, 30).getTime(), now), '12月1日 周二');
  assert.equal(formatDay(new Date(2025, 0, 31, 9, 30).getTime(), now), '2025年1月31日');
  assert.equal(formatAgo(now - 3 * 60_000, now), '3 分钟前');
  assert.equal(formatAgo(now - 5 * 3_600_000, now), '5 小时前');
  assert.equal(formatAgo(now - 26 * 3_600_000, now), '1 天前');
  // A clock that moved backwards is not a negative age.
  assert.equal(formatAgo(now + 5_000, now), '刚刚');
});

test('a count is written in ten-thousands, and with its word the way Chinese writes it', () => {
  assert.equal(formatCount(9999), '9999');
  assert.equal(formatCount(10000), '1 万');
  assert.equal(formatCount(31708), '3.2 万');
  assert.equal(countUnit(9999, '条消息'), '9999 条消息');
  assert.equal(countUnit(31708, '条消息'), '3.2 万条消息');
});

test('a count that is more than a page can say so', () => {
  // A badge shows nothing at zero: a row with nothing new carries no number at all.
  assert.equal(countWord(0), '');
  assert.equal(countWord(-2), '');
  assert.equal(countWord(999), '999');
  assert.equal(countWord(1000), '999+');
});

test('the size of a file is written in bytes, kilobytes, megabytes and gigabytes', () => {
  assert.equal(formatSize(0), '0 B');
  // A size that is not a size (a file the archive knows nothing of) is shown as nothing, not below nothing.
  assert.equal(formatSize(-5), '0 B');
  assert.equal(formatSize(512), '512 B');
  assert.equal(formatSize(2048), '2 KB');
  assert.equal(formatSize(464438), '454 KB');
  assert.equal(formatSize(143000), '140 KB');
  assert.equal(formatSize(20 * 1024 * 1024), '20.0 MB');
  assert.equal(formatSize(3_500_000_000), '3.3 GB');
});
