/**
 * How the pages of a list are joined into the list that is on screen.
 *
 * Nothing here asks the workbench or waits: a page asks for the first page or
 * the next one, and puts what comes back into the state with these rules, so
 * that what is on screen stays there while more is on its way or failed to come.
 * The one exception is `wholeList`, which follows the cursors of the pages a
 * page reads, one after another, until the list is at its end.
 */
export type Pager<T> = {
  items: T[];
  /** Where the next page begins; null at the end of the list. */
  next: string | null;
  loading: boolean;
  /** The last page asked for did not come. What was on screen is still there. */
  failed: boolean;
  /** A page has come, or failed to come, at least once: the list is no longer one that has not been read. */
  loaded: boolean;
  /** The page being waited for is the one after the last, to be appended; the first page of a new reading is put in place of the list. */
  appending: boolean;
};

export type PagerAction<T> =
  /** Asks for a page: the first one (the list will be that page's), or the one after the last (it will be appended). */
  | { type: 'start'; from: 'first' | 'next' }
  | { type: 'page'; items: T[]; next: string | null }
  | { type: 'failed' }
  /** Changes one row that is on screen, by its key. */
  | { type: 'patch'; key: string; change: Partial<T> };

export function initialPager<T>(): Pager<T> {
  return { items: [], next: null, loading: false, failed: false, loaded: false, appending: false };
}

/**
 * Whether the first page of a list has nothing to show yet, and its place
 * is kept by the grey bars: a list never read, or one read again with
 * nothing on screen (after a first page that did not come, or with another
 * filter chosen). What is on screen stays there while more is on its way;
 * it is only when there is nothing that the bars come back, so that a page
 * on its way never reads as "there is none".
 */
export function firstPageOutstanding<T>(pager: Pager<T>): boolean {
  return !pager.loaded || (pager.loading && pager.items.length === 0);
}

/** `items` followed by what of `more` is not among them yet, by each one's key. */
export function joined<T>(items: T[], more: T[], keyOf: (item: T) => string): T[] {
  const seen = new Set(items.map(keyOf));
  const out = [...items];
  for (const item of more) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function pagerReducer<T>(state: Pager<T>, action: PagerAction<T>, keyOf: (item: T) => string): Pager<T> {
  switch (action.type) {
    case 'start':
      return { ...state, loading: true, failed: false, appending: action.from === 'next' };
    case 'page':
      return {
        items: state.appending ? joined(state.items, action.items, keyOf) : action.items,
        next: action.next,
        loading: false,
        failed: false,
        loaded: true,
        appending: false,
      };
    case 'failed':
      return { ...state, loading: false, failed: true, loaded: true };
    case 'patch': {
      const at = state.items.findIndex((item) => keyOf(item) === action.key);
      // A row that is not on the page is not made: the state is given back as it is.
      if (at === -1) return state;
      const items = [...state.items];
      items[at] = { ...items[at], ...action.change };
      return { ...state, items };
    }
  }
}

/** The most on any page, as the workbench gives it: a list read whole is asked for in as few pages as that allows. */
export const MOST_ON_A_PAGE = 100;
/** The most pages one list is followed through. A list that has not ended by then has no end that can be read. */
export const MOST_PAGES = 100;

/**
 * Reads a whole list: the first page, and each page after it by the cursor the
 * one before gave, until the workbench says there is no page after. Nothing is
 * given back until the last page has come, so a list read this way is shown
 * whole or not at all - half of it never passes for all of it. The reading
 * ends where a cursor comes round again, and fails when a list has not ended
 * after `MOST_PAGES` pages: a list that cannot say where it ends is not asked
 * for forever. `path` is the address without a limit of its own (the most on a
 * page is asked for here, and two limits in one address are refused by the
 * workbench); `read` is how a page asks.
 */
export async function wholeList<T>(path: string, read: (path: string) => Promise<{ items: T[]; next: string | null }>): Promise<T[]> {
  if (/[?&]limit=/.test(path)) throw new TypeError('wholeList: the address carries a limit of its own');
  const base = `${path}${path.includes('?') ? '&' : '?'}limit=${MOST_ON_A_PAGE}`;
  const items: T[] = [];
  const followed = new Set<string>();
  let cursor: string | null = null;
  for (let page = 1; ; page += 1) {
    const one = await read(cursor === null ? base : `${base}&cursor=${encodeURIComponent(cursor)}`);
    items.push(...one.items);
    if (one.next === null || followed.has(one.next)) return items;
    if (page >= MOST_PAGES) throw new Error('the list has no end that can be read');
    followed.add(one.next);
    cursor = one.next;
  }
}
