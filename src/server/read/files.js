import path from 'node:path';
import { resolveAttachmentFile } from '../attach/locate.js';

const DEFAULT_TTL_MS = 30000;
const DEFAULT_MAX = 10000;

/**
 * Makes the function the pages use to say whether the file of an attachment
 * is on this computer.
 *
 * The answer is the one the address of attachments gives when the file is
 * asked for (see `attach/locate.js`): a file is "there" when it would be
 * sent. A folder, a stream behind a file's name, a file through a link out of
 * the folders, are not there, as they are not sent.
 *
 * Only a path under one of the allowed folders is looked for at all: a path
 * that leads anywhere else is missing as far as the page is concerned, and
 * F: is not woken up or searched for it. The answer is kept for half a
 * minute, because a page of messages asks for many files at once and asks
 * again with the next page. What is actually sent is decided, path by path,
 * when a file is asked for.
 *
 * @param {{ roots: string[], now?: () => number, ttlMs?: number, max?: number, locate?: (file: string, roots: string[]) => unknown }} options
 * @returns {(file: unknown) => boolean}
 */
export function createFileCheck({ roots, now = Date.now, ttlMs = DEFAULT_TTL_MS, max = DEFAULT_MAX, locate = resolveAttachmentFile }) {
  const folders = roots.map((root) => {
    const resolved = path.resolve(String(root));
    return resolved.endsWith(path.sep) ? resolved.toLowerCase() : resolved.toLowerCase() + path.sep;
  });
  /** The path as it was asked for, and what was found and when. */
  const kept = new Map();

  return (file) => {
    if (typeof file !== 'string' || file === '') return false;
    // Resolved before it is compared: `..` inside the path and either slash are gone by then.
    const resolved = path.resolve(file);
    const lower = resolved.toLowerCase();
    if (!folders.some((folder) => lower.startsWith(folder))) return false;
    const at = now();
    const found = kept.get(file);
    // A clock that went backwards is read as "long ago", not as an answer for ever.
    if (found !== undefined && found.at <= at && at - found.at < ttlMs) return found.there;
    if (kept.size >= max) kept.clear();
    let there = false;
    try {
      locate(file, roots);
      there = true;
    } catch {
      // not a file that may be read: the same answer as a file that is gone
    }
    kept.set(file, { at, there });
    return there;
  };
}
