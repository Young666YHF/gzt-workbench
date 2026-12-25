import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router';
import { apiGet } from '../lib/api.ts';
import { useEvent } from '../lib/EventStreamProvider.tsx';
import { STREAM_OPENED } from '../lib/eventStream.ts';
import { sessionEnded } from '../lib/failure.ts';
import { readHash, toHash, withoutLead, type Params } from '../lib/hashState.ts';
import {
  CONVERSATION_TYPES,
  TIMES,
  VIEWS,
  WITHS,
  YEAR_MS,
  conversationsPath,
  dayOfHash,
  feedPath,
  fromHash,
  FEED_FLAGS,
  STATES,
  type ConversationFilters,
  type FeedFilters,
  type View,
} from '../lib/filters.ts';
import { dayRange, dayWords } from '../lib/board.ts';
import { useApi, usePager, useRefreshOn } from '../lib/useApi.ts';
import { channelOf, SYNCED } from '../lib/channels.ts';
import { cameToTheMail, mailboxOfHash, mailboxPath, mailPendingAfterReread, readInList, strongerOf } from '../lib/mailbox.ts';
import { useSession } from '../lib/session.tsx';
import { THIRD_COLUMN, useMedia } from '../lib/useMedia.ts';
import type { Category, Conversation, FeedItem, MailLine, MailboxPage } from '../lib/types.ts';
import { Icon } from '../shell/Icon.tsx';
import { PageHeader } from '../shell/PageHeader.tsx';
import { Chip, Pick } from '../shell/parts.tsx';
import { ConversationInfo } from './conversation/ConversationInfo.tsx';
import { ConversationList } from './inbox/ConversationList.tsx';
import { FeedList } from './inbox/FeedList.tsx';
import { MailList } from './inbox/MailList.tsx';
import { InboxContext, type MailChange } from './inbox/InboxContext.tsx';

/**
 * The inbox: three views of the messages (by conversation, by mail, and
 * everything in one stream), a row of filters under them, beside the list
 * the conversation that is open, and, where the window is wide enough, what
 * the owner chose for that conversation and the files of it.
 *
 * The view and the filters live in the address's hash, so that a bookmark
 * keeps them; they never reach the server's log. The list is the layout's
 * own, and stays where it is (and where it was scrolled to) while
 * conversations come and go beside it.
 *
 * The "邮件" view is the list of mail: one line per mail, read from the
 * workbench's own copies of what the server keeps, with filters of its own.
 */

const ALL = '';
/** How far down the list may be for new messages to be read again without asking: further than this, the owner is reading where they are. */
const NEAR_TOP = 80;
/** What the bar above the list says while it stands there. */
const CAME = '有新消息，回到最上面看';
/** The other thing the bar says: of the mail, what is read changed on the server, and nothing came. */
const CHANGED_ON_SERVER = '邮件在服务器上有变化，回到最上面看';
/** What narrows the list of mail, by the name the address of the page keeps it under (the list's own address is written from it: see `mailboxOfHash`). */
const MAIL_CHIPS: { key: 'unread' | 'starred' | 'attach'; label: string }[] = [
  { key: 'unread', label: '未读' },
  { key: 'starred', label: '标星' },
  { key: 'attach', label: '带附件' },
];

export function InboxLayout() {
  const location = useLocation();
  const navigate = useNavigate();
  // The view and the filters as the address holds them, without the message a conversation was led to or the page it was led from (the list drops those itself for the rows it writes):
  // from here they go into every address the layout writes, and none of those (a tab, a filter, the row of another conversation) is led to that message or from that page.
  const hash = readHash(withoutLead(location.hash));
  const view: View = VIEWS.find((one) => one.id === hash.view)?.id ?? 'conversations';
  // The two stream views ("everything", "mail") are read across the whole width; only "conversations" has the list beside.
  const stream = view !== 'conversations';
  // Whether the window is wide enough for the third column. (It is read once here and once more in the conversation, which opens a sheet in its place where there is none.)
  const wide = useMedia(THIRD_COLUMN);
  const inConversation = /^\/c\/\d+/.test(location.pathname);
  const selected = /^\/c\/(\d+)/.exec(location.pathname)?.[1] ?? null;
  const categories = useApi<Category[]>('/api/categories');
  // How the list or the stream is put out of sight while a conversation is on screen: in the conversations view only below the tablet width
  // (from there on the two are side by side), in a stream view at every width.
  const listAside = inConversation ? (stream ? 'invisible' : 'invisible md:visible [interactivity:inert] md:[interactivity:auto]') : '';
  const talkAside = inConversation ? '' : stream ? 'invisible' : 'invisible md:visible';
  // The list stands alone: no conversation is open in the conversations view. The place of the conversation then takes the width the third column has with one open, and that column is not drawn: an empty card beside the sentence that asks for a conversation reads as unfinished.
  const noTalk = !inConversation && !stream;

  const setHash = useCallback(
    (change: Params) => {
      void navigate({ pathname: '/inbox', hash: toHash({ ...hash, ...change }) }, { preventScrollReset: true });
    },
    [hash, navigate],
  );
  // A flag in the hash: on when it says 1; turning it sets it or clears it.
  const flag = (name: string, on: boolean) => setHash({ [name]: on ? '' : '1' });

  const listElement = useRef<HTMLElement | null>(null);
  // Why the bar above the list stands there, in its own words; '' while it does not stand there.
  const [stale, setStale] = useState('');
  /** Why the list of mail is to be told again when its view is opened: mail came (`new`), or the server changed what is read (`read`), while another view was on screen. '' when it is not. */
  const mailStale = useRef<'' | 'new' | 'read'>('');
  /** What came to the mail since the list on screen was last read again for it. Read at the moment it comes, in listeners of this page's own. */
  const mailCame = useRef<'' | 'new' | 'read'>('');

  const conversations = usePager<Conversation>(conversationsPath(fromHash('conversations', hash) as ConversationFilters), (one) => String(one.id));
  const feedFilters = fromHash('all', hash) as FeedFilters;
  const time = hash.time === 'all' ? 'all' : 'year';
  // One day, named in the address (2026-12-22: a day of the calendar on the board leads here): the lists are then of that
  // day alone, from its midnight to its last millisecond, and the choice of time below says so. A day that is not a real
  // one is as good as none.
  const day = dayOfHash(hash);
  const range = day === null ? null : dayRange(day);
  // Which channel is read: one of the three, or all of them (also when the address names another: the filters read it so). The "邮件" view is of mail alone, and takes no channel.
  const channel = channelOf(hash.channel);
  // "The last year" is counted from the moment this filter was chosen, and does not slide while the page is open:
  // a window that moved with every render would ask for a new first page with every one.
  const chosen = useRef({ time, at: Date.now() });
  if (chosen.current.time !== time) chosen.current = { time, at: Date.now() };
  const since = range !== null ? range.since : time === 'year' ? chosen.current.at - YEAR_MS : undefined;
  // Where the list ends: at the end of the day where one is named; else wherever the address itself says (it always took an end, though nothing on the page wrote one), and nowhere otherwise.
  const until = range !== null ? range.until : feedFilters.until;
  const feed = usePager<FeedItem>(feedPath({ ...feedFilters, since, until }), (one) => String(one.message.id));
  // The list of mail: the newest first, narrowed by the filters of its own (in the address, as the others are) and by the same time.
  // How many mails are unread is what each first page says of the whole mailbox.
  const [unread, setUnread] = useState<number | null>(null);
  const mailbox = usePager<MailLine, MailboxPage>(mailboxPath({ ...mailboxOfHash(hash), since, until }), (one) => String(one.id), 50, (page) => setUnread(page.unread));
  // The choices of time for the two views that list messages: the two of every list, with the one day first while the address names it.
  const times = [...(day === null ? [] : [{ value: 'day', label: '指定的一天' }]), ...TIMES.map((one) => ({ value: one.value, label: one.label }))];
  // Keeping "the one day" is no change; any other time leaves that day behind.
  const onTime = (value: string) => setHash(value === 'day' ? {} : { time: value, day: '' });

  const reloadList = view === 'all' ? feed.reload : view === 'mail' ? mailbox.reload : conversations.reload;
  // Where the view is between renders, for a listener that is told between them.
  const viewNow = useRef(view);
  viewNow.current = view;
  // What came to the mail is kept at the moment it comes, in a listener of this page's own (the reading again below
  // waits half a second and takes only the last of a burst, so a round of another channel that ends right after would
  // displace it); and it is kept for the list of mail at once when that list is not the one on screen.
  const keepForMail = (why: 'new' | 'read', data: unknown) => {
    if (!cameToTheMail(data)) return;
    mailCame.current = strongerOf(mailCame.current, why);
    if (viewNow.current !== 'mail') mailStale.current = strongerOf(mailStale.current, why);
  };
  useEvent('message.new', (data) => keepForMail('new', data));
  useEvent('mail.restated', (data) => keepForMail('read', data));
  // The stream that dropped and is up again: what came while it was down was told to nobody, and may be mail.
  useEvent(STREAM_OPENED, () => keepForMail('new', {}));
  // The list on screen is read again half a second after the last of these: a run that writes to a hundred conversations
  // says so a hundred times in a row, and one reading after them all is enough. The stream that dropped and is up again
  // is told too: what came while it was down was told to nobody, and the list reads itself again to find it. The owner is
  // told of it when they are where the top of the list is; otherwise the bar above the list says which of the two it was.
  const rereadShown = (words: string) => {
    const nearTop = (listElement.current?.scrollTop ?? 0) <= NEAR_TOP;
    // A mail list that is still scrolled down has not reloaded: keep the reason for leaving and coming back. An actual
    // first-page reload of mail consumes it; another view's reload does not.
    if (viewNow.current === 'mail') mailStale.current = mailPendingAfterReread(viewNow.current, nearTop, mailCame.current, mailStale.current);
    // What came to the mail while its list was on screen, and the owner left that view before the list could be read
    // again for it: kept for when the view is opened.
    if (viewNow.current !== 'mail') mailStale.current = strongerOf(mailStale.current, mailCame.current);
    mailCame.current = '';
    if (nearTop) reloadList();
    else setStale(words);
  };
  useRefreshOn(['message.new', STREAM_OPENED], () => rereadShown(CAME));
  // Mail alone changes what the lists show without anything coming in: the server marked a mail read or unread elsewhere, or dropped one.
  useRefreshOn('mail.restated', () => rereadShown(CHANGED_ON_SERVER));
  // The view of mail is opened with something kept for its list: the list is read again from its top. It does not go by
  // where the list before was scrolled to — the three lists share the one box that scrolls — and no bar is left over it.
  useEffect(() => {
    if (view !== 'mail' || mailStale.current === '') return;
    mailStale.current = '';
    setStale('');
    mailbox.reload();
    if (listElement.current !== null) listElement.current.scrollTop = 0;
  }, [view, mailbox.reload]);

  // The lines the list of mail holds, as they stand: a change the conversation beside makes is put into them where they are.
  const mailLines = useRef(mailbox.items);
  mailLines.current = mailbox.items;
  const { refresh } = useSession();
  const mailChanged = useCallback(
    (change: MailChange) => {
      if ('read' in change) {
        // The lines of the mails that were unread change where they are: the list is not read again, and keeps its place.
        for (const [key, line] of readInList(mailLines.current, change.read)) mailbox.patch(key, line);
        // How many are unread is of the whole mailbox, and not of what is on screen: the workbench is asked, and for one mail only.
        apiGet<MailboxPage>(mailboxPath({}, { limit: 1 }))
          .then((page) => setUnread(page.unread))
          // What was said of it stays, and the next page of the list says it again. A session that ended is the sign-in page's business.
          .catch((err: unknown) => {
            if (sessionEnded(err)) void refresh();
          });
      } else {
        // A star is on the line of its mail, or gone from it.
        mailbox.patch(String(change.star.id), { starred: change.star.starred });
      }
    },
    [mailbox.patch, refresh],
  );

  // One object for as long as its ways are the same, so that a page beside the list is not told again of a change that is none.
  // It is given around both: the list reads nothing from it, and the conversation beside it changes its own row through it.
  // What the owner chose for a conversation changes where it stands in the list: the list is read again from its first page, when the list is what is on screen.
  const { patch, reload: readList } = conversations;
  const streamNow = useRef(stream);
  streamNow.current = stream;
  const reload = useCallback(() => {
    if (!streamNow.current) readList();
  }, [readList]);
  const inbox = useMemo(() => ({ patch, reload, mailChanged }), [patch, reload, mailChanged]);

  return (
    // As tall as the window above the navigation at the foot, where there is one (below the landscape tablet's width), and the whole window's worth under the page's title where there is not.
    <div className="flex h-[calc(100dvh-5.5rem-env(safe-area-inset-bottom))] flex-col lg:h-[calc(100dvh-2.5rem)]">
      <header className="shrink-0">
        {/* On a phone with a conversation open, the page keeps its name for whoever hears the page, and shows the conversation's own header instead. */}
        <div className={inConversation ? 'sr-only md:not-sr-only' : ''}>
          <PageHeader title="信息" />
        </div>
        <div className={inConversation ? 'hidden md:block' : ''}>
          <nav aria-label="视角" className="mt-3 flex gap-6 border-b border-border">
            {VIEWS.map((one) => (
              <a
                key={one.id}
                href={`/inbox${toHash({ ...hash, view: one.id })}`}
                aria-current={view === one.id ? 'page' : undefined}
                onClick={(event) => {
                  event.preventDefault();
                  void navigate({ pathname: '/inbox', hash: toHash({ ...hash, view: one.id }) }, { preventScrollReset: true });
                }}
                // Forty-four wide under a finger on a phone, in the room the tabs leave each other (the padding is taken back with a margin).
                className={`-mx-2 -mb-px flex h-11 items-center border-b-2 px-2 text-sm md:h-9 ${view === one.id ? 'border-ink font-medium text-ink' : 'border-transparent text-muted hover:text-ink'}`}
              >
                {one.label}
              </a>
            ))}
          </nav>
          <div className="flex gap-2 overflow-x-auto py-2.5 [scrollbar-width:none]">
            {/* What the calendar of the board led here with (2026-12-22): the one day, and "without the notices", each a switch to take off again. The conversations view lists no messages by day: there the day does nothing and is not shown. */}
            {day !== null && view !== 'conversations' && (
              <Chip on onClick={() => setHash({ day: '' })}>{dayWords(day)}</Chip>
            )}
            {hash.noNotices === '1' && view !== 'conversations' && (
              <Chip on onClick={() => setHash({ noNotices: '' })}>不含系统提示</Chip>
            )}
            {/* Which channel is read stands first: the three the pages read stand in one list, and each can be read on its own. The choice lives in the address, as the other filters do. The "邮件" view is of mail alone, and asks for no channel. */}
            {view !== 'mail' && (
              <div role="group" aria-label="渠道" className="flex gap-2">
                <Chip on={channel === ALL} onClick={() => setHash({ channel: ALL })}>
                  全部渠道
                </Chip>
                {SYNCED.map((one) => (
                  <Chip key={one.id} on={channel === one.id} onClick={() => setHash({ channel: channel === one.id ? ALL : one.id })}>
                    {one.name}
                  </Chip>
                ))}
              </div>
            )}
            {view === 'conversations' && (
                <>
                  {STATES.map((one) => (
                    <Chip key={one.value} on={hash.state === one.value} onClick={() => setHash({ state: hash.state === one.value ? '' : one.value })}>
                      {one.label}
                    </Chip>
                  ))}
                  <Pick
                    label="会话类型"
                    value={hash.type ?? ALL}
                    options={[{ value: ALL, label: '全部类型' }, ...CONVERSATION_TYPES]}
                    onChange={(value) => setHash({ type: value })}
                  />
                </>
              )}
              {view === 'all' && (
                <>
                  {FEED_FLAGS.map((one) => (
                    <Chip key={one.key} on={hash[one.key] === '1'} onClick={() => flag(one.key, hash[one.key] === '1')}>
                      {one.label}
                    </Chip>
                  ))}
                  <Pick label="会话类型" value={hash.convType ?? ALL} options={[{ value: ALL, label: '全部类型' }, ...CONVERSATION_TYPES]} onChange={(value) => setHash({ convType: value })} />
                  <Pick label="带什么" value={hash.with ?? ALL} options={[{ value: ALL, label: '不限内容' }, ...WITHS]} onChange={(value) => setHash({ with: value })} />
                  <Pick label="时间" value={day === null ? time : 'day'} options={times} onChange={onTime} />
                </>
              )}
              {view === 'mail' && (
                <>
                  {/* What narrows the list of mail: each only while it is on. */}
                  {MAIL_CHIPS.map((one) => (
                    <span key={one.key} data-mail-filter={one.key}>
                      <Chip on={hash[one.key] === '1'} onClick={() => flag(one.key, hash[one.key] === '1')}>
                        {one.label}
                      </Chip>
                    </span>
                  ))}
                  <span data-mail-filter="time">
                    <Pick label="时间" value={day === null ? time : 'day'} options={times} onChange={onTime} />
                  </span>
                </>
              )}
              {view !== 'mail' && (
                <Pick
                  label="分类"
                  value={hash.categoryId ?? ALL}
                  options={[{ value: ALL, label: '全部分类' }, ...(categories.data ?? []).map((one) => ({ value: String(one.id), label: one.name }))]}
                  onChange={(value) => setHash({ categoryId: value })}
                />
              )}
            </div>
        </div>
      </header>

      {
        // The list (or the stream), the open conversation, and from the third column's width what the owner chose for it, in one grid. In the conversations view
        // the list and the conversation are two columns from the tablet width on; a stream takes the whole width, and a conversation opened from it stands in its place.
        // On a phone, and in a stream view, only one thing is on screen: the other is only hidden from view (and, where the browser can say so in its style
        // sheet, out of reach of the keyboard), and keeps its place and its scroll.
      }
      <InboxContext.Provider value={inbox}>
        <div className={`grid min-h-0 flex-1 grid-cols-1 gap-3 ${stream ? '' : 'md:grid-cols-[17.5rem_minmax(0,1fr)] xl:grid-cols-[20rem_minmax(0,1fr)] min-[90rem]:grid-cols-[20rem_minmax(0,1fr)_17.5rem]'}`}>
          <section
            ref={listElement}
            aria-label={view === 'conversations' ? '会话清单' : view === 'all' ? '全部消息' : '邮件'}
            inert={inConversation && stream ? true : undefined}
            className={`col-start-1 row-start-1 min-h-0 overflow-y-auto rounded-card bg-surface ${stream ? 'mx-auto w-full max-w-3xl' : ''} ${listAside}`}
          >
            {stale !== '' && (
              <button
                type="button"
                onClick={() => {
                  if (view === 'mail') {
                    mailCame.current = '';
                    mailStale.current = '';
                  }
                  reloadList();
                  setStale('');
                  if (listElement.current !== null) listElement.current.scrollTop = 0;
                }}
                className="flex h-11 w-full items-center justify-center gap-2 bg-active text-sm text-ink md:h-9"
              >
                <Icon name="refresh" className="size-4" />
                {stale}
              </button>
            )}
            {view === 'conversations' ? (
              <ConversationList list={conversations} selected={selected} />
            ) : view === 'mail' ? (
              <MailList list={mailbox} unread={unread} />
            ) : (
              <FeedList list={feed} />
            )}
          </section>
          {/* Each class here stands whole, with a space or a quote after it: a name that runs on into the template is not made by the build (see test/web/classes.test.js). */}
          <div inert={stream && !inConversation ? true : undefined} className={`col-start-1 row-start-1 min-h-0 ${stream ? `mx-auto w-full max-w-3xl ${talkAside}` : noTalk ? `${talkAside} md:col-start-2 min-[90rem]:col-span-2` : `${talkAside} md:col-start-2`}`}>
            <Outlet />
          </div>
          {/* The third column: from its width, in the conversations view, with a conversation open. Below that width the same stands in a sheet the conversation's title opens; there it asks the workbench for nothing. Without a conversation open it is not on the page at all. */}
          <aside aria-label="会话信息" className={`col-start-3 row-start-1 min-h-0 overflow-y-auto rounded-card bg-surface ${stream || noTalk ? 'hidden' : 'hidden min-[90rem]:block'}`}>
            {wide && !stream && selected !== null && (
              <>
                <h2 className="sr-only">会话信息</h2>
                <ConversationInfo key={selected} id={Number(selected)} />
              </>
            )}
          </aside>
        </div>
      </InboxContext.Provider>
    </div>
  );
}

/** What stands in the place of a conversation when none is open: one sentence, and nothing to do. */
export function NoConversation() {
  return (
    <div className="flex h-full items-center justify-center rounded-card bg-surface p-4">
      <p className="text-sm text-muted">从清单里选一个会话。</p>
    </div>
  );
}
