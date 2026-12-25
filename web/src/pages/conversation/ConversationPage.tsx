import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { apiPost } from '../../lib/api.ts';
import { useEvent } from '../../lib/EventStreamProvider.tsx';
import { failureNotice, sessionEnded } from '../../lib/failure.ts';
import { STREAM_OPENED } from '../../lib/eventStream.ts';
import { countUnit } from '../../lib/format.ts';
import { typeWord } from '../../lib/filters.ts';
import { backTo, cameFrom, readHash } from '../../lib/hashState.ts';
import { mailWithoutWords, readMailAgain } from '../../lib/mailbox.ts';
import { groupMessages, markReadNow, MOST_ON_PAGE, placeAfterPage, wasAtBottom, type WhereItIs, type WhereItStood } from '../../lib/messages.ts';
import { useSession } from '../../lib/session.tsx';
import { useApi, useChange } from '../../lib/useApi.ts';
import { THIRD_COLUMN, useMedia } from '../../lib/useMedia.ts';
import type { ConversationDetail } from '../../lib/types.ts';
import { Dialog } from '../../shell/Dialog.tsx';
import { Icon } from '../../shell/Icon.tsx';
import { ChannelTag } from '../../shell/parts.tsx';
import { BlockError, EmptyLine, Loading } from '../../shell/States.tsx';
import { useInbox } from '../inbox/InboxContext.tsx';
import { ConversationInfo } from './ConversationInfo.tsx';
import { MessageRow } from './MessageRow.tsx';
import { NEAR_BOTTOM, useConversation, type Talk } from './useConversation.ts';

/**
 * A conversation, read a page at a time from its newest message on (or from
 * around one message, when the page is led there). Older messages are read
 * above as they are asked for, and the page keeps its place under the eye
 * when they come; what comes in while the conversation is open is read below,
 * and the page follows it when it is at the bottom. What was not read when
 * the conversation was last left is marked.
 *
 * What the owner chose for the conversation, and the files of it, stand in
 * the inbox's third column where there is one; where there is not, a button
 * in the title opens them in a sheet.
 */

const HOW_LONG_SAID = 5000;

export function ConversationPage() {
  const { id } = useParams();
  const location = useLocation();
  const wanted = readHash(location.hash);
  const around = /^\d+$/.test(wanted.around ?? '') ? wanted.around : null;
  const number = Number(id);
  // An address that does not name a conversation (written by hand) says so at once, without asking the workbench.
  if (!Number.isSafeInteger(number) || number <= 0) {
    return (
      <section aria-label="会话" className="rounded-card bg-surface p-4">
        <EmptyLine>没有这个会话：地址里没有一个会话的编号。</EmptyLine>
      </section>
    );
  }
  // Another conversation, or another place in this one, is a page of its own: nothing of the old one is kept.
  return <Pane key={`${number}:${around ?? ''}`} id={number} around={around} back={backTo(wanted)} stream={(wanted.view ?? 'conversations') !== 'conversations'} away={cameFrom(wanted) !== null} />;
}

/** The distance a scroll box must move for a thing on it to stand in the middle of what it shows. */
const centre = (box: HTMLElement, thing: HTMLElement): number => thing.getBoundingClientRect().top - box.getBoundingClientRect().top - (box.clientHeight - thing.offsetHeight) / 2;

/** The message row that is under the eye: the first that reaches into what the box shows. */
const underTheEye = (box: HTMLElement): { id: string; from: number } | null => {
  const top = box.getBoundingClientRect().top;
  const row = [...box.querySelectorAll<HTMLElement>('li[data-id]')].find((one) => one.getBoundingClientRect().bottom > top);
  return row === undefined ? null : { id: row.dataset.id ?? '', from: row.getBoundingClientRect().top - top };
};

function Pane({ id, around, back, stream, away }: { id: number; around: string | null; back: string; stream: boolean; away: boolean }) {
  const { csrfToken, refresh } = useSession();
  const inbox = useInbox();
  const change = useChange();
  const talk: Talk = useConversation(id, around);
  const detail = useApi<ConversationDetail>(`/api/conversations/${id}`);
  // What the owner chose for the conversation stands beside it only from the third column's width, and not in a stream view; elsewhere the title opens it in a sheet.
  const infoAside = useMedia(THIRD_COLUMN) && !stream;
  const [infoOpen, setInfoOpen] = useState(false);
  const infoButton = useRef<HTMLButtonElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // What the page was before a page of messages was asked for (see `WhereItStood`).
  const before = useRef<WhereItStood | null>(null);
  const arrived = useRef(false);
  const again = useRef(false);
  const reading = useRef(false);
  const onceMore = useRef(false);
  // Whether messages came that were not taken as read, because the owner was reading further up: they are, when the owner reaches them.
  const unseen = useRef(false);
  // Whether the page is to stay at the bottom as what is on it changes height (a picture that finished loading).
  const stick = useRef(true);
  const [notice, setNotice] = useState('');
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The state between renders, for a call made from an event.
  const live = useRef(talk.state);
  live.current = talk.state;

  const atBottom = (): boolean => {
    const box = scroller.current;
    return box === null ? true : box.scrollHeight - box.scrollTop - box.clientHeight <= NEAR_BOTTOM;
  };
  const look = () => ({ visible: document.visibilityState === 'visible', nearBottom: atBottom() });

  const say = (text: string) => {
    setNotice(text);
    if (noticeTimer.current !== null) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(''), HOW_LONG_SAID);
  };
  useEffect(
    () => () => {
      if (noticeTimer.current !== null) clearTimeout(noticeTimer.current);
    },
    [],
  );

  const takeAsRead = useCallback(async () => {
    if (reading.current) {
      // Asked again while one is on its way: that one may have been taken down before what came, so one more follows it.
      onceMore.current = true;
      return;
    }
    reading.current = true;
    try {
      do {
        onceMore.current = false;
        await apiPost(`/api/conversations/${id}/read`, {}, csrfToken);
        inbox?.patch(String(id), { newCount: 0 });
        // Of a conversation of mail: the mails of it that were unread are read from now on, and their lines in the list of mail say so.
        if (live.current.conversation?.channel === 'mail') inbox?.mailChanged({ read: id });
      } while (onceMore.current);
    } catch (err: unknown) {
      // Not taken as read: the next message, or the next opening, asks again. Unless the session ended: that is the sign-in page's business, and it is brought on.
      if (sessionEnded(err)) void refresh();
    } finally {
      reading.current = false;
    }
  }, [csrfToken, id, inbox, refresh]);
  // The way of taking it as read, as it is between renders. The effects below hang on the moments that ask for it, not on this function's own changes:
  // a filter of the list changed beside the conversation must not take as read what the owner has not come to.
  const readNow = useRef(takeAsRead);
  readNow.current = takeAsRead;

  // Asking for a page notes where the page stands, so that it keeps its place when the page comes.
  const ask = (read: () => void, side: 'above' | 'below', follow: boolean) => {
    const box = scroller.current;
    before.current = box === null ? { follow: false, side, height: 0, scrollTop: 0, eye: null } : { follow, side, height: box.scrollHeight, scrollTop: box.scrollTop, eye: underTheEye(box) };
    read();
  };

  // The first page: at the bottom, or with the message the page was led to in the middle.
  useLayoutEffect(() => {
    const box = scroller.current;
    if (box === null) return;
    const led = around === null ? null : box.querySelector<HTMLElement>(`[data-id="${around}"]`);
    if (led !== null) {
      box.scrollTop += centre(box, led);
      stick.current = false;
      return;
    }
    box.scrollTop = box.scrollHeight;
    stick.current = true;
  }, [talk.state.opened, around]);

  // A page came: the page follows to the bottom, or stays with the row that was under the eye.
  useLayoutEffect(() => {
    const was = before.current;
    const box = scroller.current;
    if (was === null || box === null || live.current.loading !== 'none') return;
    before.current = null;
    // A page that did not come is said where it was to stand (the block is put at the top of the list, or under it): the page is left where it is, so that the block is in view of whoever asked.
    if (live.current.failure !== null) {
      stick.current = false;
      return;
    }
    const held = was.eye === null ? null : box.querySelector(`li[data-id="${was.eye.id}"]`);
    const where: WhereItIs = {
      eye: held === null ? null : held.getBoundingClientRect().top - box.getBoundingClientRect().top,
      scrollHeight: box.scrollHeight,
      scrollTop: box.scrollTop,
      clientHeight: box.clientHeight,
      atBottom: false,
    };
    // Whether the owner was at the bottom as the page came. It cannot be asked of the page as it stands now: what came from below is under the owner's feet already, and the bottom is that much further away.
    const atTheBottom = wasAtBottom(was, where, NEAR_BOTTOM);
    box.scrollTop = placeAfterPage(was, { ...where, atBottom: atTheBottom });
    stick.current = was.follow && atTheBottom;
  }, [talk.state.loading, talk.state.items]);

  // Pictures and films change the height of what is on the page as they arrive: a page that stands at the bottom stays there.
  useEffect(() => {
    const box = scroller.current;
    const element = list.current;
    if (box === null || element === null) return;
    const watcher = new ResizeObserver(() => {
      if (stick.current && before.current === null) box.scrollTop = box.scrollHeight;
    });
    watcher.observe(element);
    return () => watcher.disconnect();
  }, [talk.state.opened]);

  // Whether the page holds the newest message of the conversation: taking a conversation as read before that would take as read what is not on the page.
  const reachesEnd = (): boolean => live.current.more.after === null;

  // On opening: the name of the conversation is where the focus goes (the list is out of sight on a phone, and on a wider screen the messages follow it), and it is taken as read when the page holds the newest message and its end is on screen in front. Any other opening (led to a message further back; led to a recent one with the page standing above its end; opened while the tab is away) waits, as what comes in does, until the owner reads on to the end.
  useEffect(() => {
    if (talk.state.opened === 0) return;
    heading.current?.focus({ preventScroll: true });
    if (reachesEnd() && markReadNow('open', look())) void readNow.current();
    else unseen.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [talk.state.opened]);

  // Once a page has landed: what came during its way is asked for; otherwise, what came to a page that was at the bottom and in front is taken as read, and a page read on to its end takes what was waiting there the same way; or else it waits for the owner to reach it.
  useEffect(() => {
    if (live.current.loading !== 'none') return;
    if (again.current) {
      again.current = false;
      ask(() => talk.newer(), 'below', true);
      return;
    }
    const came = arrived.current;
    if (!came && !unseen.current) return;
    arrived.current = false;
    if (markReadNow(came ? 'arrived' : 'shown', look()) && reachesEnd()) {
      unseen.current = false;
      void readNow.current();
    } else unseen.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [talk.state.loading, talk.state.items, talk.newer]);

  // What came in is read below, and followed. A page is on its way: what came now is asked for when that one has landed.
  const follow = () => {
    // Led to a message in the middle of a long conversation: what came is not the next page down, so nothing is read and nothing followed here; the owner reads on with the button.
    if (reachesEnd() === false) return;
    arrived.current = true;
    if (live.current.loading !== 'none') {
      again.current = true;
      return;
    }
    ask(() => talk.newer(), 'below', true);
  };
  // A mail the workbench held only the head of when the page was opened stands as one that says nothing (see `mailWithoutWords`). When a round says mail came to
  // this conversation, what it brought may be the body of such a mail: each that is on the page is read again where it stands, for the page read below has no new line to put in its place.
  const rereadWordless = () => {
    for (const message of live.current.items) {
      if (!mailWithoutWords(message)) continue;
      readMailAgain(message.id)
        .then((fresh) => talk.patch(message.id, fresh))
        // Not read again: the mail stands as it is, and the next opening of the conversation reads it.
        .catch(() => {});
    }
  };
  useEvent<{ conversationIds?: number[] }>('message.new', (data) => {
    if (data.conversationIds?.includes(id) === true) {
      follow();
      rereadWordless();
    }
  });
  useEvent<{ conversationIds?: number[] }>('mail.original', (data) => {
    if (data.conversationIds?.includes(id) === true) rereadWordless();
  });
  // The stream dropped and is up again: what came while it was down is asked for now, and a mail that says nothing is read again, as after a round that says mail came.
  useEvent(STREAM_OPENED, () => {
    follow();
    rereadWordless();
  });

  // Coming back to the page, from the bottom of it.
  useEffect(() => {
    const shown = () => {
      if (markReadNow('shown', look()) && reachesEnd()) {
        unseen.current = false;
        void readNow.current();
      }
    };
    document.addEventListener('visibilitychange', shown);
    return () => document.removeEventListener('visibilitychange', shown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const star = (messageId: number, starred: boolean) => {
    void (async () => {
      const answer = starred ? await change.run('POST', '/api/star', { messageId }) : await change.run('DELETE', `/api/star/${messageId}`);
      // A session that ended is the sign-in page's business: nothing is said of it here.
      if (answer.ok) {
        talk.patch(messageId, { starred: starred ? 1 : 0 });
        // Of a mail: its line in the list of mail shows the star.
        if (live.current.conversation?.channel === 'mail') inbox?.mailChanged({ star: { id: messageId, starred: starred ? 1 : 0 } });
      } else if (!sessionEnded(answer.error)) say(`没能${starred ? '标星' : '取消标星'}：${failureNotice(answer.error)}`);
    })();
  };

  // A press on a button that asks for a page: while a page is on its way the button stays as it is (focusable, and saying so) and asks for nothing.
  const turn = (side: 'above' | 'below') => {
    if (live.current.loading !== 'none') return;
    ask(side === 'above' ? talk.older : talk.newer, side, false);
  };
  const TURN =
    'h-11 rounded-control px-3 text-sm text-muted hover:bg-active hover:text-ink aria-disabled:cursor-default aria-disabled:text-muted md:h-8';

  const { conversation, items, more, loading, failure, opened, dropped } = talk.state;
  const several = conversation?.type === 'group';
  const count = detail.data?.messageCount ?? (opened > 0 && conversation !== null ? items.length : null);
  const days = groupMessages(items, { firstNew: detail.data?.firstNew ?? null, now: Date.now() });
  const loaded = opened > 0;
  const empty = loaded && items.length === 0 && failure === null;
  // Whether the page can still take a page of older messages: it holds so many and no more, and nothing has gone from its top yet. (Pages from below go on: they leave the oldest, and the owner is reading on.)
  const room = dropped === 0 && items.length < MOST_ON_PAGE;

  return (
    <section aria-label="会话" className="flex h-full min-h-0 flex-col rounded-card bg-surface">
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-2 md:gap-3 md:px-4">
        {/* The way back stands where the list is not where the owner came from: on a phone always; from the tablet width in the two stream views (it leads back to the stream), and when the conversation was led to from another page (the search, a person's, a category's). */}
        <Link
          to={back}
          aria-label="返回"
          className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-control text-muted hover:bg-active hover:text-ink ${stream || away ? '' : 'md:hidden'}`}
        >
          <Icon name="back" className="size-5" />
        </Link>
        {conversation !== null && <ChannelTag channel={conversation.channel} />}
        {/* Focused when the conversation opens, so that the name is said and the keyboard goes on from here: a heading takes no ring of its own. */}
        <h2 ref={heading} tabIndex={-1} className="min-w-0 truncate rounded-control text-base font-medium focus:outline-none">
          {conversation === null ? (failure !== null ? '会话' : '…') : conversation.title === '' ? '（没有名字的会话）' : conversation.title}
        </h2>
        <span className="shrink-0 text-xs text-muted">{conversation !== null && `${typeWord(conversation.type)}${count !== null ? ` · ${countUnit(count, '条')}` : ''}`}</span>
        {!infoAside && (
          // Where what the owner chose has no column of its own, this opens it in a sheet.
          <button
            ref={infoButton}
            type="button"
            aria-label="会话信息"
            aria-expanded={infoOpen}
            onClick={() => setInfoOpen(true)}
            className="ml-auto flex h-11 w-11 shrink-0 items-center justify-center rounded-control text-muted hover:bg-active hover:text-ink md:h-8 md:w-8"
          >
            <Icon name="info" className="size-5" />
          </button>
        )}
      </header>

      {/* The browser's own keeping of the place under a change of height is off here: the page keeps its place itself, and the two together would keep it wrongly (a day's heading that stayed while its messages moved). */}
      {/* What is brought into view for the keyboard (a control of a row) stays below the day's heading, which sticks to the top. */}
      <div
        ref={scroller}
        onScroll={() => {
          const bottom = atBottom();
          stick.current = bottom;
          // The bottom of a page that is not the end of the conversation is no end: what waits there waits still.
          if (bottom && unseen.current && reachesEnd()) {
            unseen.current = false;
            if (markReadNow('shown', look())) void readNow.current();
          }
        }}
        className="min-h-0 flex-1 scroll-py-7 overflow-y-auto [overflow-anchor:none]"
        aria-busy={loading !== 'none'}
      >
        {!loaded && failure === null ? (
          <div className="p-4">
            <Loading rows={8} />
          </div>
        ) : empty ? (
          <div className="p-4">
            <EmptyLine>这个会话里还没有消息。</EmptyLine>
          </div>
        ) : (
          <ol ref={list} className="py-2">
            {failure !== null && failure.where !== 'newer' && (
              <li className="px-4">
                <BlockError failure={failure.cause} onRetry={talk.retry} />
              </li>
            )}
            {/* Of a conversation whose messages did not come, that is the one thing said; its counts are not asked for on top. */}
            {detail.failed && opened > 0 && (
              <li className="px-4">
                <BlockError failure={detail.failure ?? { kind: 'broken', title: '没读到会话的信息', detail: '' }} onRetry={detail.reload} />
              </li>
            )}
            {!room ? (
              // The page holds what it can of a long conversation; what is older is found by a search.
              <li className="px-4 py-1 text-center text-xs text-muted">更早的消息请到搜索里找。</li>
            ) : more.before !== null ? (
              <li className="flex justify-center px-4 py-1">
                <button type="button" onClick={() => turn('above')} aria-disabled={loading !== 'none' || undefined} className={TURN}>
                  {loading === 'older' ? '读取中…' : '更早的消息'}
                </button>
              </li>
            ) : (
              loaded && items.length > 0 && <li className="px-4 py-1 text-center text-xs text-muted">已经是这个会话最早的消息。</li>
            )}
            {days.map((day) => (
              <li key={day.key}>
                <p className="sticky top-0 z-10 bg-surface px-4 py-1.5 text-xs text-muted">{day.label}</p>
                <ul>
                  {day.rows.map((row, at) =>
                    row.kind === 'first-new' ? (
                      <li key={`new-${at}`} className="flex items-center gap-3 px-4 py-1.5 text-xs text-data">
                        <span aria-hidden="true" className="h-px flex-1 bg-data" />
                        上次看到这里
                        <span aria-hidden="true" className="h-px flex-1 bg-data" />
                      </li>
                    ) : (
                      <MessageRow key={row.message.id} message={row.message} several={several} onStar={star} />
                    ),
                  )}
                </ul>
              </li>
            ))}
            {failure !== null && failure.where === 'newer' && (
              <li className="px-4">
                <BlockError failure={failure.cause} onRetry={talk.retry} />
              </li>
            )}
            {more.after !== null ? (
              // Led to a message in the middle of a long conversation, the rest of it is read a page at a time downwards; when the page is full, what is read pushes the oldest out of it.
              <li className="flex justify-center px-4 py-1">
                <button type="button" onClick={() => turn('below')} aria-disabled={loading !== 'none' || undefined} className={TURN}>
                  {loading === 'newer' ? '读取中…' : '后面的消息'}
                </button>
              </li>
            ) : (
              loaded && items.length > 0 && <li className="px-4 py-1 text-center text-xs text-muted">到这里是最新的了。</li>
            )}
          </ol>
        )}
      </div>
      {notice !== '' && (
        <p role="status" className="shrink-0 border-t border-border px-4 py-2 text-sm text-muted">
          {notice}
        </p>
      )}
      {infoOpen && (
        <Dialog label="会话信息" labelShown side onClose={() => setInfoOpen(false)} closeTo={infoButton}>
          <ConversationInfo id={id} />
        </Dialog>
      )}
    </section>
  );
}
