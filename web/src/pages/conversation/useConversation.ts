import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet } from '../../lib/api.ts';
import { describeFailure, sessionEnded, type Failure } from '../../lib/failure.ts';
import { keyOf, mergeMessages } from '../../lib/messages.ts';
import { useSession } from '../../lib/session.tsx';
import type { Conversation, Message, MessagesPage } from '../../lib/types.ts';

/**
 * The messages of one conversation as the page holds them: a page at a time,
 * from the newest on (or from around one message), older ones above as they
 * are asked for, newer ones below as they come in. One page is read at a
 * time; a page that comes after the conversation was left is not put on it.
 */

/** How many messages a page holds. */
export const PAGE = 50;
/** How far from the bottom the page may be, in pixels, to follow what comes in, and to take it as read. */
export const NEAR_BOTTOM = 40;

type Where = 'first' | 'older' | 'newer';

export type Talk = {
  state: {
    /** The conversation, as the last page told of it. */
    conversation: Conversation | null;
    items: Message[];
    /** Where the page before begins and where the page after begins: null when there is none. */
    more: { before: string | null; after: string | null };
    loading: 'none' | Where;
    /** The page that did not come, and what went wrong with it. */
    failure: { where: Where; cause: Failure } | null;
    /** Whether a page is on the page (the first one came), and how many times it did. */
    opened: number;
    /** How many messages older than the newest `MOST_ON_PAGE` went from the top of the page. */
    dropped: number;
  };
  /** The page before the oldest one on the page. Asks for nothing while another page is on its way or there is none. */
  older: () => void;
  /** What came after the newest one on the page. Asks for nothing while another page is on its way. */
  newer: () => void;
  /** The first page again, as on opening. */
  reload: () => void;
  /** Asks again for the page that did not come, in the place it was to go. */
  retry: () => void;
  /** Changes one message on the page, by its number. */
  patch: (id: number, change: Partial<Message>) => void;
};

const nothing: Talk['state'] = {
  conversation: null,
  items: [],
  more: { before: null, after: null },
  loading: 'none',
  failure: null,
  opened: 0,
  dropped: 0,
};

export function useConversation(id: number, around: string | null): Talk {
  const { refresh } = useSession();
  const [state, setState] = useState<Talk['state']>(nothing);
  const latest = useRef(0);
  // The page that was asked for last, to ask for it again when it did not come.
  const asked = useRef<{ where: Where; cursor: string | null } | null>(null);
  // The state as it is between renders, for a call made between them.
  const mirror = useRef(state);
  mirror.current = state;

  const read = useCallback(
    (where: Where, cursor: string | null) => {
      const at = ++latest.current;
      asked.current = { where, cursor };
      // A page asked for again after it did not come is a page on its way like any other: what went wrong with the last one gives way until the answer.
      setState((prev) => ({ ...prev, loading: where, failure: null }));
      // The workbench names the cut of a page `before` or `after` the key it is given; the first page is cut `around` a message.
      const cut = cursor === null ? '' : where === 'first' ? `&around=${cursor}` : `&${where === 'older' ? 'before' : 'after'}=${encodeURIComponent(cursor)}`;
      apiGet<MessagesPage>(`/api/conversations/${id}/messages?limit=${PAGE}${cut}`)
        .then((page) => {
          if (at !== latest.current) return;
          asked.current = null;
          setState((prev) => {
            const joined = mergeMessages({ items: prev.items, more: prev.more }, page, where);
            return {
              conversation: page.conversation,
              items: joined.items,
              more: joined.more,
              loading: 'none',
              failure: null,
              opened: prev.opened + (where === 'first' ? 1 : 0),
              dropped: prev.dropped + joined.dropped,
            };
          });
        })
        .catch((err: unknown) => {
          if (at !== latest.current) return;
          // A session that ended is the sign-in page's business: the session is asked again and this page keeps quiet.
          if (sessionEnded(err)) {
            void refresh();
            return;
          }
          setState((prev) => ({ ...prev, loading: 'none', failure: { where, cause: describeFailure(err) } }));
        });
    },
    [id, refresh],
  );

  const reload = useCallback(() => read('first', around), [around, read]);
  const older = useCallback(() => {
    const { loading, more } = mirror.current;
    if (loading !== 'none' || more.before === null) return;
    read('older', more.before);
  }, [read]);
  const newer = useCallback(() => {
    const { loading, items, more } = mirror.current;
    if (loading !== 'none') return;
    // With nothing on the page, what came is the first page.
    if (items.length === 0) {
      read('first', around);
      return;
    }
    const last = items.at(-1);
    // At the end of what was read, what came is whatever is newer than the last message on the page.
    read('newer', more.after ?? (last === undefined ? null : keyOf(last)));
  }, [around, read]);
  const retry = useCallback(() => {
    // One page at a time: while the page that did not come is on its way again, a press on what asks for it asks for nothing.
    if (mirror.current.loading !== 'none') return;
    const last = asked.current;
    if (last !== null) read(last.where, last.cursor);
  }, [read]);
  const patch = useCallback((messageId: number, change: Partial<Message>) => {
    setState((prev) => ({ ...prev, items: prev.items.map((one) => (one.id === messageId ? { ...one, ...change } : one)) }));
  }, []);

  useEffect(() => {
    reload();
    return () => {
      latest.current += 1;
    };
  }, [reload]);

  return { state, older, newer, reload, retry, patch };
}
