import { useCallback, useEffect, useRef, useState } from 'react';
import { apiDelete, apiGet, apiPatch, apiPost, ApiError } from './api.ts';
import { useEvent } from './EventStreamProvider.tsx';
import { describeFailure, sessionEnded, type Failure } from './failure.ts';
import { initialPager, pagerReducer, wholeList, type Pager } from './pager.ts';
import { useSession } from './session.tsx';
import type { Page } from './types.ts';

/**
 * How a page reads the workbench, and changes something.
 *
 * A read that fails is said in the block that asked for it, in the words of
 * its cause; what was on screen before stays there. A session that ended is
 * the sign-in page's business, not a block's: the session is asked again and
 * the block keeps quiet.
 */

type Read<T> = {
  data: T | null;
  /** A read is on its way. Data from the last read, if any, stays on screen meanwhile. */
  loading: boolean;
  /** The last read failed. `data`, when set, is older than the page would like. */
  failed: boolean;
  /** What went wrong with the last read, in words; null when nothing did. */
  failure: Failure | null;
  updatedAt: number | null;
};

export type ApiState<T> = Read<T> & { reload: () => void };

const quietOn = (err: unknown, refresh: () => Promise<unknown>): boolean => {
  if (!sessionEnded(err)) return false;
  void refresh();
  return true;
};

/** Reads one API path when the component mounts, the way `read` reads it. `reload` reads it again. */
function useRead<T>(path: string, read: (path: string) => Promise<T>): ApiState<T> {
  const { refresh } = useSession();
  const [state, setState] = useState<Read<T>>({ data: null, loading: true, failed: false, failure: null, updatedAt: null });
  const latest = useRef(0);

  const reload = useCallback(() => {
    const id = ++latest.current;
    setState((prev) => ({ ...prev, loading: true, failed: false }));
    read(path)
      .then((data) => {
        if (id === latest.current) setState({ data, loading: false, failed: false, failure: null, updatedAt: Date.now() });
      })
      .catch((err: unknown) => {
        if (id !== latest.current || quietOn(err, refresh)) return;
        setState((prev) => ({ ...prev, loading: false, failed: true, failure: describeFailure(err) }));
      });
  }, [path, read, refresh]);

  useEffect(() => {
    reload();
    return () => {
      latest.current += 1;
    };
  }, [reload]);

  return { ...state, reload };
}

/** Reads one API path when the component mounts. `reload` reads it again. */
export function useApi<T>(path: string): ApiState<T> {
  return useRead<T>(path, apiGet);
}

/** A list of several pages, read as one. */
const wholeOf = <T>(path: string) => wholeList<T>(path, apiGet);

/**
 * Reads one API path when the component mounts, and every page after it, as
 * one list: for a block that shows a list whole, however long it has grown.
 * What it holds is read again as one, and a page that does not come fails the
 * whole of it, so half a list is never shown for all of it. `reload` reads it
 * again.
 */
export function useWholeList<T>(path: string): ApiState<T[]> {
  return useRead<T[]>(path, wholeOf);
}

export type PagerState<T> = Pager<T> & {
  /** Reads the first page again: the list becomes that page when it comes. */
  reload: () => void;
  /** Reads the page after the last one, and appends it. Asks for nothing when there is no next page or one is on its way. */
  loadMore: () => void;
  /** Changes one row that is on screen, by its key. */
  patch: (key: string, change: Partial<T>) => void;
  failure: Failure | null;
};

/**
 * Reads a list page by page: the first page when the component mounts, the
 * next ones as `loadMore` asks for them. `path` is the address without its
 * cursor; `keyOf` tells two rows apart. The list is read again from its
 * first page whenever `path` is another string than it was: a page must
 * therefore give the same string for as long as it wants the same list (the
 * builders in `filters.ts` write a filter that is off in one way only).
 */
/**
 * `P` is what a page holds beside its items (the default is nothing): `onFirst` is told of each first page as it
 * comes, for a page that says more than its list (how many are unread). It is read through a ref, so that a page
 * giving a new function each time does not make the list read itself again.
 */
export function usePager<T, P extends Page<T> = Page<T>>(path: string, keyOf: (item: T) => string, limit = 50, onFirst?: (page: P) => void): PagerState<T> {
  const told = useRef(onFirst);
  told.current = onFirst;
  const { refresh } = useSession();
  const [state, setState] = useState<Pager<T>>(() => initialPager<T>());
  const [failure, setFailure] = useState<Failure | null>(null);
  const latest = useRef(0);
  const key = useRef(keyOf);
  useEffect(() => {
    key.current = keyOf;
  });

  const read = useCallback(
    (from: 'first' | 'next', cursor: string | null) => {
      const id = ++latest.current;
      setState((prev) => pagerReducer(prev, { type: 'start', from }, key.current));
      const address = `${path}${path.includes('?') ? '&' : '?'}limit=${limit}${cursor !== null ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      apiGet<P>(address)
        .then((page) => {
          if (id !== latest.current) return;
          if (from === 'first') told.current?.(page);
          setState((prev) => pagerReducer(prev, { type: 'page', items: page.items, next: page.next }, key.current));
          setFailure(null);
        })
        .catch((err: unknown) => {
          if (id !== latest.current || quietOn(err, refresh)) return;
          setState((prev) => pagerReducer(prev, { type: 'failed' }, key.current));
          setFailure(describeFailure(err));
        });
    },
    [path, limit, refresh],
  );

  // The list mirrors the state, so that a call made between renders reads the cursor it should.
  const mirror = useRef(state);
  mirror.current = state;
  const reload = useCallback(() => read('first', null), [read]);
  const loadMore = useCallback(() => {
    const { next, loading } = mirror.current;
    if (next !== null && !loading) read('next', next);
  }, [read]);
  const patch = useCallback((keyOfRow: string, change: Partial<T>) => setState((prev) => pagerReducer(prev, { type: 'patch', key: keyOfRow, change }, key.current)), []);

  useEffect(() => {
    reload();
    return () => {
      latest.current += 1;
    };
  }, [reload]);

  return { ...state, failure, reload, loadMore, patch };
}

/** What a change came to: the answer when it was taken, or the words of its refusal and the error itself (for a page that has its own words for one refusal). */
export type Refused = { ok: false; failure: Failure; error: unknown };
export type Changed<T> = { ok: true; data: T } | Refused;

export type Change = {
  busy: boolean;
  failure: Failure | null;
  run<T>(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<Changed<T>>;
};

/** Changes something, with the token of the session; says a refusal in words. One change at a time. */
export function useChange(): Change {
  const { csrfToken, refresh } = useSession();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);

  const run = useCallback(
    async <T,>(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<Changed<T>> => {
      setBusy(true);
      setFailure(null);
      try {
        const data = method === 'POST' ? await apiPost<T>(path, body, csrfToken) : method === 'PATCH' ? await apiPatch<T>(path, body ?? {}, csrfToken) : await apiDelete<T>(path, csrfToken);
        return { ok: true, data };
      } catch (err) {
        if (quietOn(err, refresh)) return { ok: false, failure: describeFailure(new ApiError(401, 'unauthenticated')), error: err };
        const said = describeFailure(err);
        setFailure(said);
        return { ok: false, failure: said, error: err };
      } finally {
        setBusy(false);
      }
    },
    [csrfToken, refresh],
  );

  return { busy, failure, run };
}

const MINUTE = 60_000;

/** Reads again every minute for views whose meaning changes with the clock: a deadline passes, a postponement ends,
 * or midnight makes another day. The latest callback is used, so passing a page's inline closure is safe. */
export function useMinuteRefresh(reload: () => void): void {
  const latest = useRef(reload);
  useEffect(() => {
    latest.current = reload;
  });
  useEffect(() => {
    const timer = setInterval(() => latest.current(), MINUTE);
    return () => clearInterval(timer);
  }, []);
}

const HALF_SECOND = 500;

/**
 * Reads again shortly after the last of these events: a run that wrote to a
 * hundred conversations says so a hundred times in a row, and one reading
 * after them all is enough.
 */
export function useRefreshOn(events: string | string[], reload: () => void): void {
  const latest = useRef(reload);
  useEffect(() => {
    latest.current = reload;
  });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);
  useEvent(events, () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      latest.current();
    }, HALF_SECOND);
  });
}
