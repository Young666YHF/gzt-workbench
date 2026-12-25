import { useEffect, useRef } from 'react';
import { Link, useLocation } from 'react-router';
import { formatWhen } from '../../lib/format.ts';
import { toHash, withoutLead } from '../../lib/hashState.ts';
import { firstPageOutstanding } from '../../lib/pager.ts';
import { lineOf } from '../../lib/messages.ts';
import type { Conversation } from '../../lib/types.ts';
import type { PagerState } from '../../lib/useApi.ts';
import { Icon } from '../../shell/Icon.tsx';
import { ChannelTag, Count } from '../../shell/parts.tsx';
import { BlockError, EmptyLine, Loading } from '../../shell/States.tsx';

/**
 * The list of conversations: one row for each, two lines (its title, and
 * its last message said by whoever sent it), with when that was and how much
 * is new at the far right. The pinned come first and carry a pin; the muted
 * carry a bell struck out. The row of the conversation that is open takes the
 * fill of the navigation's own pill, so that it cannot be mistaken for a
 * hover or a focus ring. `from` is the page the list stands on that is not
 * the inbox (a category's): a conversation led to from there comes back
 * there. `empty` is what is said when there is nothing in the list.
 */
export function ConversationList({ list, selected, from, empty = '没有这样的会话。' }: { list: PagerState<Conversation>; selected: string | null; from?: string; empty?: string }) {
  // The view and its filters stay in the address when a conversation is opened, so that the list beside it does not change, and the way back needs no history.
  // The message another conversation was led to, and the page it was led from, do not: each row here opens its own conversation from the newest on, led from this list.
  const { hash } = useLocation();
  const kept = withoutLead(hash);
  const now = Date.now();
  // The first page has nothing to show yet (never read, or read again with nothing on screen): its place is kept by the grey bars.
  if (firstPageOutstanding(list)) {
    return (
      <div className="p-2">
        <Loading rows={9} />
      </div>
    );
  }
  if (list.failed && list.items.length === 0) {
    return (
      <div className="p-4">
        <BlockError failure={list.failure ?? { kind: 'broken', title: '没读到会话', detail: '' }} onRetry={list.reload} />
      </div>
    );
  }
  if (list.items.length === 0) {
    return (
      <div className="p-4">
        <EmptyLine>{empty}</EmptyLine>
      </div>
    );
  }
  return (
    <>
      <ul className="divide-y divide-rule">
        {list.items.map((one) => {
          const line = lineOf(one);
          return (
            <li key={one.id}>
              <Link
                to={from === undefined ? `/c/${one.id}${kept}` : `/c/${one.id}${toHash({ from })}`}
                aria-current={String(one.id) === selected ? 'page' : undefined}
                className={`flex min-h-16 items-center gap-3 px-4 py-2.5 ${String(one.id) === selected ? 'bg-active' : 'hover:bg-active'}`}
              >
                <ChannelTag channel={one.channel} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-medium">{one.title === '' ? '（没有名字的会话）' : one.title}</span>
                    {one.pinned === 1 && <Icon name="pin" className="size-3.5 shrink-0 text-muted" />}
                    {one.muted === 1 && <Icon name="bell-off" className="size-3.5 shrink-0 text-muted" />}
                  </span>
                  {line !== '' && <span className="mt-0.5 block truncate text-xs text-muted">{line}</span>}
                </span>
                <span className="flex shrink-0 flex-col items-end gap-0.5">
                  <span className="text-xs whitespace-nowrap text-muted">{one.lastMsgAt === 0 ? '' : formatWhen(one.lastMsgAt, now)}</span>
                  <Count count={one.newCount} />
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
      <ListFoot list={list} noun="个会话" />
    </>
  );
}

/**
 * The end of a list: how much is on screen, and the way to the next page
 * when there is one. The way stays where it is while the page is on its
 * way (it says so, and asks for nothing) and when that page did not come
 * (what went wrong is said above it, and pressing it asks again), so that
 * the focus on it is kept; and when the last page came and it gives way to
 * the sentence, the focus goes with it (only then: a list read again under
 * a filter the owner has the focus on does not pull it away).
 */
export function ListFoot<T>({ list, noun }: { list: PagerState<T>; noun: string }) {
  const said = useRef<HTMLParagraphElement>(null);
  // Whether the way to the next page was pressed for the page that is on its way or has just come.
  const pressed = useRef(false);
  useEffect(() => {
    if (!pressed.current) return;
    // Another reading began before the page pressed for came (a filter chosen, or what came in read again): that press is waited for no longer, and the focus stays where the owner put it.
    if (list.loading && !list.appending) pressed.current = false;
    if (list.loading || !pressed.current) return;
    pressed.current = false;
    if (list.next === null && list.loaded) said.current?.focus();
  }, [list.next, list.loaded, list.loading, list.appending]);
  const press = () => {
    // A press while a page is on its way (or being read again) is no ask: the way says so, and asks for nothing.
    if (list.loading) return;
    pressed.current = true;
    list.loadMore();
  };
  if (list.next === null && list.loaded) {
    return (
      <p ref={said} tabIndex={-1} className="px-4 py-3 text-xs text-muted focus:outline-none">
        {list.items.length === 0 ? '' : `共 ${list.items.length} ${noun}，已是全部`}
      </p>
    );
  }
  // On its way, the button stays and says so: `loadMore` asks for nothing meanwhile, and the focus on it is kept. A page that did not come is said above it; the button stays there too, and pressing it asks again.
  return (
    <>
      {list.failed && (
        <div className="px-4">
          <BlockError failure={list.failure ?? { kind: 'broken', title: '没读到下一页', detail: '' }} onRetry={press} hideRetry />
        </div>
      )}
      <button type="button" onClick={press} aria-disabled={list.loading || undefined} aria-busy={list.loading || undefined} className="h-11 w-full text-sm text-muted hover:bg-active hover:text-ink aria-disabled:cursor-default md:h-9">
        {list.loading ? '读取中…' : `加载更多（已显示 ${list.items.length} ${noun}）`}
      </button>
    </>
  );
}
