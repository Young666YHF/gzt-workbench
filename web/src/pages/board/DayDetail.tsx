import { useEffect, useRef, useState, type RefObject } from 'react';
import { Link } from 'react-router';
import { SYNCED } from '../../lib/channels.ts';
import { feedPath } from '../../lib/filters.ts';
import { countUnit } from '../../lib/format.ts';
import { toHash } from '../../lib/hashState.ts';
import type { FeedItem } from '../../lib/types.ts';
import { STREAM_OPENED } from '../../lib/eventStream.ts';
import { dayRange, dayWords, doneNameWords, doneStateWords, inboxOfDay, type BoardDay } from '../../lib/board.ts';
import { useApi, usePager, useRefreshOn } from '../../lib/useApi.ts';
import { Dialog } from '../../shell/Dialog.tsx';
import { ChannelTag, Chip } from '../../shell/parts.tsx';
import { BlockError, Loading } from '../../shell/States.tsx';
import { secondaryButton } from '../../shell/styles.ts';
import { FeedList } from '../inbox/FeedList.tsx';

/**
 * One day of the calendar, in a sheet at the right (2026-12-22): what was finished that day and what each to-do is
 * now; what came in and went out on each channel, with the way to that day in the inbox; and the day's messages, each
 * the way into its conversation, which comes back to the board. The calendar makes the sheet anew for another day
 * (`key`), so nothing of the day before is on screen while the new one is read.
 */

/** How many of the day's messages are read at a time. */
const PAGE = 30;

/** What changes what the sheet of a day shows: a message or a sync (what came in, and the day’s messages), and a to-do made, due, finished, reopened or put off (what was finished that day). */
const AGAIN = ['sync.status', 'message.new', 'mail.restated', 'todo.new', 'todo.due', 'todo.changed', STREAM_OPENED];

export function DayDetail({ day, onClose, closeTo }: { day: string; onClose: () => void; closeTo: RefObject<HTMLElement | null> }) {
  const read = useApi<BoardDay>(`/api/board/day?day=${day}`);
  // The list of the day’s messages is read by its own component: this is the way to have it read again from here.
  const reread = useRef<() => void>(() => {});
  // The sheet is read again with the page behind it: a cell that changed under it, and a sheet that did not, would be two numbers on one screen saying different things (found in review).
  useRefreshOn(AGAIN, () => {
    read.reload();
    reread.current();
  });
  // Which channel the list of messages is of: all of them, or one.
  const [channel, setChannel] = useState('');
  const { since, until } = dayRange(day);
  const data = read.data;
  const received = data?.messages.reduce((sum, one) => sum + one.received, 0) ?? 0;
  return (
    <Dialog label={dayWords(day)} labelShown side onClose={onClose} closeTo={closeTo}>
      <div className="p-4">
        {/* The first line of the sheet: the way to a summary of this day (2026-12-22). The asking page is only filled in for it there; nothing is sent until the owner presses on that page, so a refresh or a way back sends nothing. */}
        <p className="mb-3">
          <Link to={`/ask${toHash({ summary: day })}`} onClick={onClose} className={secondaryButton}>
            总结这一天
          </Link>
        </p>
        {read.failed ? <BlockError failure={read.failure ?? { kind: 'broken', title: '没读到这一天', detail: '' }} onRetry={read.reload} /> : null}
        {data === null ? (
          read.failed ? null : (
            <Loading rows={6} label="读取这一天" />
          )
        ) : (
          <>
            <section aria-label="完成的事">
              <h3 className="text-base font-medium">
                完成的事<span className="ml-2 text-sm font-normal text-muted">{countUnit(data.done.length, '件')}</span>
              </h3>
              <p className="mt-1 text-xs leading-5 text-muted">按那天点过完成的算，后来重开或取消的也列在这里。</p>
              {data.done.length === 0 ? (
                <p className="pt-2 text-sm leading-6 text-muted">这一天没有完成的事。</p>
              ) : (
                <ul className="mt-2 divide-y divide-rule">
                  {data.done.map((one) => (
                    <li key={one.id} className="py-2">
                      <Link to={`/todos#${one.id}`} className="text-sm leading-6 text-ink underline-offset-4 hover:underline">
                        {doneNameWords(one)}
                      </Link>
                      <span className="block text-xs leading-5 text-muted">{doneStateWords(one.status)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section aria-label="这一天的消息" className="mt-4 border-t border-rule pt-4">
              <h3 className="text-base font-medium">这一天的消息</h3>
              {/* Each channel is one link, and its name carries the channel: three links of one name would be three links to nowhere. */}
              <ul className="mt-2 divide-y divide-rule">
                {data.messages.map((one) => (
                  <li key={one.channel}>
                    {/* In two lines, the figures over the way in: on one line, in a sheet 384 wide, both were broken mid-word. */}
                    <Link to={inboxOfDay(day, one.channel)} className="-mx-2 flex min-h-11 items-start gap-2 rounded-control px-2 py-1.5 hover:bg-active md:min-h-9">
                      <ChannelTag channel={one.channel} className="mt-1" />
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm leading-6 tabular-nums text-ink">
                          收到 {one.received} 条{one.sent > 0 ? `、发出 ${one.sent} 条` : ''}
                        </span>
                        <span className="block text-xs leading-5 text-ink underline underline-offset-4">在信息页看这一天的{SYNCED.find((it) => it.id === one.channel)?.name ?? one.channel}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-xs leading-5 text-muted">合计收到 {received} 条。</p>
            </section>
            <section aria-label="当天的消息" className="mt-4 border-t border-rule pt-4">
              <h3 className="text-base font-medium">当天的消息</h3>
              <div className="mt-2 flex gap-2 overflow-x-auto [scrollbar-width:none]">
                <Chip on={channel === ''} onClick={() => setChannel('')}>
                  全部
                </Chip>
                {SYNCED.map((one) => (
                  <Chip key={one.id} on={channel === one.id} onClick={() => setChannel(one.id)}>
                    {one.name}
                  </Chip>
                ))}
              </div>
              {/* Another day or another channel is another list: nothing of the one before stays while this one is read. */}
              <DayMessages key={`${day}:${channel}`} since={since} until={until} channel={channel} reread={reread} />
            </section>
          </>
        )}
      </div>
    </Dialog>
  );
}

/** The day's messages on one channel, read a page at a time, without the notices: the figures of the calendar count them so. */
function DayMessages({ since, until, channel, reread }: { since: number; until: number; channel: string; reread: RefObject<() => void> }) {
  // The size of a page is the pager's to add: an address that carried it too asked twice, and was refused.
  const list = usePager<FeedItem>(feedPath({ since, until, channel, noNotices: true }), (one) => String(one.message.id), PAGE);
  // The sheet reads again from above when a message comes: this is how it reaches this list.
  useEffect(() => {
    reread.current = list.reload;
  }, [list.reload, reread]);
  return (
    <div className="-mx-4">
      <FeedList list={list} from="/" empty="这一天没有消息。" />
    </div>
  );
}
