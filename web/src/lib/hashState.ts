/**
 * Where a page keeps what it was asked for.
 *
 * The filters of the inbox and of the search live in the address's hash:
 * a bookmark keeps them, and they never reach the server's log. The same
 * rules build the query string of a read, where the cursor of a page and the
 * like are put.
 */

/** What may be written: a value, or something that means "not set". */
export type Params = Record<string, string | number | boolean | null | undefined>;

/** The text of a value, or null when it is not set: nothing, empty, false or undefined. */
const written = (value: Params[string]): string | null => {
  if (value === undefined || value === null || value === '' || value === false) return null;
  if (value === true) return '1';
  return String(value);
};

/** The pairs that are set, in the order of the object. */
const pairs = (params: Params): [string, string][] =>
  Object.entries(params).flatMap(([name, value]) => {
    const text = written(value);
    return text === null ? [] : [[name, text]];
  });

const joined = (params: Params): string => pairs(params).map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`).join('&');

/** The hash that holds these: `#name=value&…`, or nothing at all when none is set. */
export function toHash(params: Params): string {
  const text = joined(params);
  return text === '' ? '' : `#${text}`;
}

/** The query string that asks for these: `?name=value&…`, or nothing at all when none is set. */
export function queryString(params: Params): string {
  const text = joined(params);
  return text === '' ? '' : `?${text}`;
}

/**
 * What a hash holds, by name. The last of a name written twice is the one.
 * A piece without `=`, or one that is not encoded as a URI piece, is left out.
 */
export function readHash(hash: string): Record<string, string> {
  const found: Record<string, string> = {};
  const text = hash.startsWith('#') ? hash.slice(1) : hash;
  for (const piece of text.split('&')) {
    const at = piece.indexOf('=');
    if (at <= 0) continue;
    try {
      found[decodeURIComponent(piece.slice(0, at))] = decodeURIComponent(piece.slice(at + 1));
    } catch {
      // not written by `toHash`: not read
    }
  }
  return found;
}

/** The pages a conversation may be led from and led back to: a person's or a category's (each by itself or one of them), the search, the board (a message of one of its days, 2026-12-22), or the asking page (a source of one of its turns, 2026-12-22). */
const FROM_PAGE = /^\/(?:people|topics)(?:\/\d+)?$|^\/search$|^\/ask$|^\/$/;

/** The page a conversation was led from, when its address names one of the pages of the workbench; null otherwise. */
export function cameFrom(hash: Record<string, string>): string | null {
  return typeof hash.from === 'string' && FROM_PAGE.test(hash.from) ? hash.from : null;
}

/**
 * Where the way back from a conversation leads: to the page it was led from,
 * when the address names one of the workbench's own pages (the search keeps
 * its order, its time and its filters); otherwise to the inbox with the view
 * and the filters it was asked for. What was the conversation's own alone
 * (the message led to, and that page) is left out.
 *
 * Of the search and of the asking page the address is not the whole of it:
 * what the search was asked besides the words stays, and the asking page
 * comes back to the question and the turn it left (2026-12-22).
 */
export function backTo(hash: Record<string, string>): string {
  const rest: Params = { ...hash };
  delete rest.around;
  delete rest.from;
  const page = cameFrom(hash);
  if (page === null) return `/inbox${toHash(rest)}`;
  return page === '/search' || page === '/ask' ? `${page}${toHash(rest)}` : page;
}

/**
 * The hash as the inbox keeps it, with what the conversation that is open
 * kept for itself alone: the message it was led to, and the page it was led
 * from. It is for an address that opens another conversation (a row of the
 * list) or leaves the conversation for the list (a tab, a filter). A message
 * of one conversation is no message of another; and a conversation opened
 * from the list was led from the list, wherever the one before it was led
 * from, so its way back leads to the list and not to the search, a person's
 * or a category's page.
 */
export function withoutLead(hash: string): string {
  const rest: Params = { ...readHash(hash) };
  delete rest.around;
  delete rest.from;
  return toHash(rest);
}
