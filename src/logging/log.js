import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

const MAX_ERROR_CHARS = 200;
const QUOTED = /"[^"]*"|'[^']*'|“[^”]*”|「[^」]*」/g;

/**
 * Appends one error line to `app.log` for a failure that happened before the
 * logger could be opened. The workbench normally runs without a visible
 * console, so the file is the only place the reason can be read. Does its
 * best: when the folder cannot be written to, it returns false.
 * @param {string} dir the logs folder
 * @param {string} msg
 * @param {Record<string, unknown>} fields
 * @returns {boolean} whether the line was written
 */
export function appendStartupFailure(dir, msg, fields) {
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(path.join(dir, 'app.log'), `${JSON.stringify({ time: new Date().toISOString(), level: 'error', msg, ...fields })}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Turns anything that was thrown into one short line: the message only, the
 * content of any quoted span removed (it may hold a mailbox name or a message
 * body), whitespace collapsed, at most 200 characters.
 * @param {unknown} value
 * @returns {string}
 */
export function sanitizeError(value) {
  const raw = value instanceof Error ? value.message : String(value ?? '');
  return raw.replace(QUOTED, '""').replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_CHARS);
}

/**
 * A JSON-lines logger with a fixed number of file slots.
 *
 * The current file is `app.log`. Before appending a line that would reach
 * `maxBytes`, the files are renamed one slot up (`app.log.1` becomes
 * `app.log.2` and so on, the oldest slot is overwritten) and a new `app.log`
 * is started. Files are only ever renamed over, never deleted.
 *
 * @param {{ dir: string, maxBytes: number, slots: number }} options
 */
export function createLogger({ dir, maxBytes, slots }) {
  mkdirSync(dir, { recursive: true });
  let fd = null;

  const slotPath = (n) => path.join(dir, n === 0 ? 'app.log' : `app.log.${n}`);

  const open = () => {
    fd = openSync(slotPath(0), 'a');
  };

  const rotate = () => {
    if (fd !== null) {
      closeSync(fd);
      fd = null;
    }
    for (let n = slots - 1; n >= 1; n -= 1) {
      if (existsSync(slotPath(n - 1))) renameSync(slotPath(n - 1), slotPath(n));
    }
    open();
  };

  const write = (level, msg, fields) => {
    const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }) + '\n';
    if (fd === null) open();
    if (existsSync(slotPath(0)) && statSync(slotPath(0)).size + line.length >= maxBytes) rotate();
    writeSync(fd, line);
  };

  return {
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
    close() {
      if (fd !== null) {
        closeSync(fd);
        fd = null;
      }
    },
  };
}
