/**
 * How the pages of the workbench are cut: how many on a page, and the cursor
 * of the lists that are ordered as the list of conversations is.
 */

/** How many on a page unless the page asks otherwise. */
export const DEFAULT_LIMIT = 50;
/** The most on any page, however many are asked for. */
export const MOST_LIMIT = 100;

/**
 * The number of things asked for: the default when none is, and never more
 * than a hundred nor less than one.
 * @param {unknown} limit
 * @returns {number}
 */
export function limitOf(limit) {
  if (!Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(MOST_LIMIT, Math.max(1, Math.floor(limit)));
}

/** A cursor of such a list as the list hands it back: whether pinned, the time of the last message in milliseconds, the id. */
const LIST_CURSOR = /^([01])\.(\d{1,15})\.(\d{1,9})$/;

/**
 * The list's cursor, or null for anything that is not one.
 * @param {unknown} text
 * @returns {{ pinned: number, lastMsgAt: number, id: number } | null}
 */
export function parseListCursor(text) {
  if (typeof text !== 'string') return null;
  const match = LIST_CURSOR.exec(text);
  return match === null ? null : { pinned: Number(match[1]), lastMsgAt: Number(match[2]), id: Number(match[3]) };
}

/** The cursor of the last one on a page. */
export const listKeyOf = (pinned, lastMsgAt, id) => `${pinned}.${lastMsgAt}.${id}`;
