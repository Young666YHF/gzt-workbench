import { readFileSync } from 'node:fs';
import path from 'node:path';

/** The file the collector of a channel writes beside its archive. */
export const STATUS_FILE = 'collector-status.json';

/**
 * How long a note that is not `ok` may stand before the collector itself is called not running. The WeCom collector
 * runs every quarter of an hour and writes its note once a run; the collector of Quantum Secret Message writes its
 * note twice a minute while it runs.
 */
export const STALE_AFTER_MS = Object.freeze({ wecom: 30 * 60000, qmx: 10 * 60000 });

const NOT_RUNNING = '采集器没有在运行。';

/** What a state is called when the collector wrote no sentence with it. */
const WORDS = Object.freeze({
  waiting_client: '客户端没有运行。',
  no_account: '找不到账号的数据。',
  key_not_found: '没有找到密钥，这个版本可能不支持。',
  not_managed: '客户端不是经采集器启动的。',
  unsupported_version: '客户端的版本还不支持。',
  degraded: '部分会话收不到正文。',
  waiting_login: '还没认出你是谁，登录后开始采集。',
  paused: '采集已暂停。',
  error: '采集出错。',
});

/**
 * What the collector of a channel last wrote beside its archive, for the system page to say. Nothing when there is
 * no file (the collector is not installed), when the file cannot be read as a note, or when all is well: then there
 * is nothing to say. A note that is not `ok` and older than `staleAfterMs` is taken as the collector no longer
 * running, and says so instead of what it said.
 *
 * A file that is empty, half written or of another shape is nothing: it is written by another program, and a page
 * that could not be drawn because of it would hide every other channel.
 *
 * @param {string} archivePath
 * @param {{ nowMs?: () => number, staleAfterMs?: number }} [options]
 * @returns {{ state: string, reason: string } | null}
 */
export function readCollectorStatus(archivePath, { nowMs = Date.now, staleAfterMs = STALE_AFTER_MS.wecom } = {}) {
  let status;
  try {
    // A byte-order mark at the start is not part of the JSON.
    status = JSON.parse(readFileSync(path.join(path.dirname(archivePath), STATUS_FILE), 'utf8').replace(/^\uFEFF/u, ''));
  } catch {
    return null;
  }
  if (status === null || typeof status !== 'object' || Array.isArray(status)) return null;
  if (typeof status.state !== 'string' || status.state === '' || status.state === 'ok') return null;
  const written = typeof status.at === 'string' ? Date.parse(status.at) : Number.NaN;
  // A time that does not read as one cannot vouch that the note is recent.
  const stale = !Number.isFinite(written) || nowMs() - written > staleAfterMs;
  const reason = typeof status.reason === 'string' ? status.reason.trim() : '';
  return { state: status.state, reason: stale ? NOT_RUNNING : reason === '' ? (WORDS[status.state] ?? '') : reason };
}
