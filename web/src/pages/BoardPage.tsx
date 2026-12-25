import { useCallback, useState } from 'react';
import { Link } from 'react-router';
import { CHANNELS } from '../lib/channels.ts';
import { STREAM_OPENED } from '../lib/eventStream.ts';
import { dayKey, monthKey, nextMonth, type BoardMonth, type BoardStats } from '../lib/board.ts';
import { channelWord, describeChannel, headline } from '../lib/channelsView.ts';
import { countUnit, formatClock, formatWhen } from '../lib/format.ts';
import { useApi, useChange, useMinuteRefresh, useRefreshOn, useWholeList, type ApiState, type Changed } from '../lib/useApi.ts';
import type { Status } from '../lib/system.ts';
import type { Conversation, Overview, Page } from '../lib/types.ts';
import { failedListFailure, givenLine, refusalWords, type Todo, type TodoOverview } from '../lib/todos.ts';
import { PageHeader } from '../shell/PageHeader.tsx';
import { ChannelMark, ChannelTag, Count } from '../shell/parts.tsx';
import { BlockError, EmptyLine, Loading } from '../shell/States.tsx';
import { secondaryButton, sentenceLink } from '../shell/styles.ts';
import { DueRow } from './board/DueRow.tsx';
import { Block } from './board/Block.tsx';
import { Calendar } from './board/Calendar.tsx';
import { Stats } from './board/Stats.tsx';

/**
 * The board: the home page, called "今天" until 2026-12-22. It answers one question first: what there is to do today,
 * with the overdue and what is due today in two large figures and finished or put off from the row. Beside the
 * to-dos stand the calendar of the month and the figures of the last thirty days; what came in while the owner was
 * away, and how each channel stands, are still here, to the right of the calendar. Everything here follows the
 * stream of events, so that it is read again when a message comes, a sync ends or a to-do is done.
 */
// And the stream coming back: an end of a run may have been said while it was down. And of the mail, that what is read changed on the server: what is new in it is counted from that.
const EVENTS = ['sync.status', 'message.new', 'mail.restated', STREAM_OPENED];
/** What changes the calendar and the figures of the to-dos too: one made, one due, one done, reopened or put off. */
const TO_DO_EVENTS = ['todo.new', 'todo.due', 'todo.changed'];
/** How many conversations with something new are listed; the rest are one link away. */
const LISTED = 6;
/** Nothing is recognised yet, so a count is "not there yet" (a grey dash), never a zero that reads as good news. */
const DASH = <span className="text-base text-muted">—</span>;

/**
 * A figure with its label above it. The two that lead (`lead`) are half as large again as the rest and not in figures of
 * one width (a large number in those looks loose); they wear the colour of what they count, or ink at naught. A figure
 * that is not there yet is a small grey dash, never a large one that reads as loading.
 */
function Figure({ label, value, lead = false, worn = 'text-ink' }: { label: string; value: number | string | undefined; lead?: boolean; worn?: string }) {
  return (
    <div className="min-w-0 py-3 pr-4 first:pl-0 last:pr-0">
      <dt className="truncate text-xs text-muted">{label}</dt>
      <dd className={`mt-1 ${lead ? `text-3xl leading-10 ${worn}` : 'text-xl leading-7 tabular-nums text-ink'}`}>{value ?? DASH}</dd>
    </div>
  );
}

/** The figures of what is new: one strip split by hairlines. A real zero is a zero; a missing one would be a dash. */
function NewFigures({ counts }: { counts: Overview['newCounts'] }) {
  const total = counts.reduce((sum, one) => sum + one.count, 0);
  const conversations = counts.reduce((sum, one) => sum + one.conversations, 0);
  const muted = counts.reduce((sum, one) => sum + one.mutedCount, 0);
  return (
    <dl className="grid grid-cols-3 divide-x divide-rule border-y border-rule py-3">
      <Figure label="新增" value={total === 0 ? '0' : countUnit(total, '条')} worn="text-data" />
      <Figure label="会话" value={String(conversations)} />
      {/* Messages, as the first figure is: said so, for "2" alone beside "会话 4" reads as two conversations. */}
      <Figure label="静音的消息" value={muted === 0 ? '0' : countUnit(muted, '条')} />
    </dl>
  );
}

/** What came in: the figures, and the conversations it came to. It is read by the page, which reads again when the stream says something came: what the page shows is one reading, in the sentence under the title and in its blocks alike. */
function WhatCameIn({ overview, unread }: { overview: ApiState<Overview>; unread: ApiState<Page<Conversation>> }) {
  const now = Date.now();
  return (
    <Block
      title="上次以来的新增"
      aside={overview.updatedAt !== null && <span className="text-xs text-muted">更新于 {formatClock(overview.updatedAt)}</span>}
          >
      {overview.failed ? (
        <BlockError failure={overview.failure ?? { kind: 'broken', title: '没读到新增', detail: '' }} onRetry={overview.reload} />
      ) : overview.data === null ? (
        <Loading rows={4} />
      ) : (
        <>
          <NewFigures counts={overview.data.newCounts} />
          <h3 className="mt-4 text-xs text-muted">有新消息的会话</h3>
          {unread.failed ? (
            <BlockError failure={unread.failure ?? { kind: 'broken', title: '没读到会话', detail: '' }} onRetry={unread.reload} />
          ) : unread.data === null ? (
            <Loading rows={4} />
          ) : unread.data.items.length === 0 ? (
            <EmptyLine>没有新消息的会话。</EmptyLine>
          ) : (
            <ul className="divide-y divide-rule">
              {unread.data.items.map((one) => (
                <li key={one.id}>
                  <Link to={`/c/${one.id}`} className="flex h-11 items-center gap-3 rounded-control hover:bg-active">
                    <ChannelTag channel={one.channel} />
                    <span className="min-w-0 flex-1 truncate text-sm">{one.title === '' ? channelWord(one.channel) : one.title}</span>
                    <span className="text-xs whitespace-nowrap text-muted">{one.lastMsgAt === 0 ? '' : formatWhen(one.lastMsgAt, now)}</span>
                    <Count count={one.newCount} />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <div className="flex justify-end pt-4">
        <Link to="/inbox#state=unread" className={secondaryButton}>
          查看全部
        </Link>
      </div>
    </Block>
  );
}

/**
 * One of the two lists under the figures: what is due by the end of today, or
 * in the week after. It is read whole, over as many pages as that takes, so
 * nothing due is left out. What came the time before stays on screen while it
 * is read again, and when the reading fails. Each row says when the to-do is
 * due and in what state it is, and is the way into its detail.
 */
function DueList({ title, read, empty, now, act, busy }: { title: string; read: ApiState<Todo[]>; empty: string; now: number; act: Act; busy: boolean }) {
  return (
    // Where the focus goes before an act of one of its rows: the row may be gone when the act is done, and the focus would fall to the page.
    <section aria-label={title} data-stays tabIndex={-1} className="mt-4 outline-none">
      <h3 className="text-xs text-muted">{read.data === null ? title : `${title} · ${countUnit(read.data.length, '件')}`}</h3>
      {read.failed ? <BlockError failure={failedListFailure(read)} onRetry={read.reload} /> : null}
      {read.data === null ? (
        read.failed ? null : (
          <Loading rows={2} />
        )
      ) : read.data.length === 0 ? (
        <p className="pt-2 text-sm leading-6 text-muted">{empty}</p>
      ) : (
        <ul className="divide-y divide-rule">
          {read.data.map((todo) => (
            <DueRow key={todo.id} todo={todo} now={now} act={act} busy={busy} />
          ))}
        </ul>
      )}
    </section>
  );
}

/** An act of a row, as the page of to-dos gives its rows one. */
type Act = (path: string, body?: unknown) => Promise<Changed<unknown>>;

/**
 * What there is to do: the figures, the morning report's sentence, and under
 * them - whole - what is due by the end of today (what is overdue first) and
 * what is due in the week after. To-dos without a due time are in neither
 * list; the way to them is the page of to-dos. Work the owner gave out is in
 * none of them (2026-12-19): it is his to keep track of, not to do, and is one
 * line here, with how much of it is not closed, and the way to its list.
 *
 * What is due by the end of today stands in two large figures over the lists. Each row can be finished or put off
 * where it stands (2026-12-22): the two things the owner does with a to-do there most often. The rest — saying yes,
 * saying no, reopening — is the page of to-dos's, where the title leads.
 */
function ToDo() {
  const overview = useApi<TodoOverview>('/api/todos/overview');
  const today = useWholeList<Todo>('/api/todos?due=today');
  const week = useWholeList<Todo>('/api/todos?due=week');
  // The stream coming back is listened for too: what was said while it was down reached nobody.
  useRefreshOn(['todo.new', 'todo.due', 'todo.changed', STREAM_OPENED], () => {
    overview.reload();
    today.reload();
    week.reload();
  });
  useMinuteRefresh(() => {
    overview.reload();
    today.reload();
    week.reload();
  });
  // What becomes of an act on a row, as on the page of to-dos: one change at a time, and a refusal said once, above the lists.
  const change = useChange();
  const [refusal, setRefusal] = useState<string | null>(null);
  const reread = () => {
    overview.reload();
    today.reload();
    week.reload();
  };
  const act = useCallback(
    async (path: string, body?: unknown) => {
      const outcome = await change.run('POST', path, body ?? {});
      if (outcome.ok) {
        // The rows and the figures are read again.
        setRefusal(null);
        reread();
      } else {
        const said = refusalWords(outcome.error);
        setRefusal(said ?? `${outcome.failure.title}：${outcome.failure.detail}`);
        // The words for a wrong state or a missing row say the list was updated; make that true.
        if (said !== null) reread();
      }
      return outcome;
    },
    [change.run, overview.reload, today.reload, week.reload],
  );
  const counts = overview.data?.counts;
  const now = Date.now();
  return (
    <Block title="今天要做">
      {overview.failed ? <BlockError failure={overview.failure ?? { kind: 'broken', title: '待办统计没有刷新成功', detail: '数字可能还是上次的。' }} onRetry={overview.reload} /> : null}
      {/* What is due today stands large: the overdue in the colour of what is wrong, what is due today in the colour of data, both in ink at naught. The week and what waits for a yes are smaller under them. All four are the page of to-dos's own. */}
      <dl className="divide-y divide-rule">
        <div className="grid grid-cols-2">
          <Figure lead label="逾期" value={counts?.overdue} worn={(counts?.overdue ?? 0) > 0 ? 'text-negative' : 'text-ink'} />
          <Figure lead label="今天到期" value={counts?.today} worn={(counts?.today ?? 0) > 0 ? 'text-data' : 'text-ink'} />
        </div>
        <div className="grid grid-cols-2">
          <Figure label="本周" value={counts?.week} />
          <Figure label="待确认" value={counts?.pending} />
        </div>
      </dl>
      {overview.data?.digest && overview.data.digest.text !== '' ? <p className="pt-3 text-sm leading-5 text-muted">{overview.data.digest.text}</p> : null}
      {refusal !== null ? (
        <p role="alert" className="pt-3 text-sm leading-6 text-negative">
          {refusal}
        </p>
      ) : null}
      <DueList title="逾期和今天" read={today} empty="到今天为止没有到期的事。" now={now} act={act} busy={change.busy} />
      <DueList title="本周（今天以后）" read={week} empty="今天以后七天里没有到期的事。" now={now} act={act} busy={change.busy} />
      {counts !== undefined && givenLine(counts) !== '' ? (
        <p className="pt-3 text-sm leading-5 text-muted">
          <Link to="/todos" className={sentenceLink}>{givenLine(counts)}</Link>
        </p>
      ) : null}
      <p className="pt-3 text-sm leading-5 text-muted">
        没写截止时间和七天以后才到期的，在
        <Link to="/todos" className={`ml-1 ${sentenceLink}`}>
          待办页
        </Link>
        里。
      </p>
    </Block>
  );
}

/** How the sync of each channel stands; a channel that is not connected yet says so. The status is the page's own reading of it. */
function Channels({ status }: { status: ApiState<Status> }) {
  const now = Date.now();
  return (
    <Block title="通道状态">
      {status.failed ? (
        <BlockError failure={status.failure ?? { kind: 'broken', title: '没读到通道', detail: '' }} onRetry={status.reload} />
      ) : status.data === null ? (
        <Loading rows={3} />
      ) : (
        <ul className="divide-y divide-rule">
          {CHANNELS.map((one) => {
            const state = status.data?.channels.find((it) => it.channel === one.id);
            const words = state === undefined ? null : describeChannel(state, now);
            return (
              <li key={one.id} className="py-2.5">
                <div className="flex items-center gap-3">
                  <ChannelMark channel={one.id} />
                  <span className="text-sm">{one.name}</span>
                  {words?.tone === 'error' && <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-negative" />}
                  <span className="ml-auto text-right text-sm text-muted">{words === null ? '未接入' : words.line}</span>
                </div>
                {words !== null && words.note !== '' && (
                  <p className="mt-0.5 pl-5 break-words text-xs leading-5 text-muted">{words.note}</p>
                )}
                {words !== null && words.archive !== '' && <p className="pl-5 text-xs leading-5 text-muted">{words.archive}</p>}
              </li>
            );
          })}
        </ul>
      )}
      <p className="pt-4 text-sm text-muted">
        出错的原因和“立即同步”在
        <Link to="/system" className={`ml-1 ${sentenceLink}`}>
          系统页
        </Link>
        。
      </p>
    </Block>
  );
}

/**
 * The board. On a wide screen the to-dos take a column of their own, and the calendar, what came in, the channels and
 * the figures stand in the other; from the tablet's width on there are two columns, with the calendar, what came in
 * and the channels one under the other; on a phone the five stand one under the other, in the order they are written
 * here: what there is to do first. The two columns are each as tall as their own content: the list of to-dos is as
 * long as it has grown, and does not push the calendar and the figures down the page.
 */
export function BoardPage() {
  // Everything the page shows is read here, once, and read again together when the stream speaks: the sentence under the title, the figures, the list and the channels are one reading, never two that disagree.
  const overview = useApi<Overview>('/api/overview');
  const unread = useApi<Page<Conversation>>(`/api/conversations?state=unread&limit=${LISTED}`);
  const status = useApi<Status>('/api/system/status');
  // The month the calendar shows, with the month that was the current one when it was put there: at midnight the calendar follows the month while it still shows the current one, and stays where the owner put it otherwise.
  const [chosen, setChosen] = useState(() => ({ month: monthKey(Date.now()), wasNow: monthKey(Date.now()) }));
  const month = chosen.month;
  // The clock's own today, for the mark of today on the calendar; it moves with the minute.
  const [now, setNow] = useState(() => Date.now());
  const calendar = useApi<BoardMonth>(`/api/board/month?month=${month}`);
  const stats = useApi<BoardStats>('/api/board/stats');
  // The calendar and the figures are the page’s own: they follow a change of a to-do and the clock, as 「今天要做」 does.
  const reloadFigures = () => {
    calendar.reload();
    stats.reload();
  };
  const reloadAll = () => {
    overview.reload();
    unread.reload();
    status.reload();
    reloadFigures();
  };
  // What came in and how the channels stand change with messages and syncs: they are read again then, and not on the clock (their “更新于” says when the last of those was), as before the board.
  useRefreshOn(EVENTS, () => {
    reloadAll();
  });
  useRefreshOn(TO_DO_EVENTS, () => {
    reloadFigures();
  });
  useMinuteRefresh(() => {
    reloadFigures();
    // Midnight may have made another day, or another month.
    setNow(Date.now());
    setChosen((was) => nextMonth(was, monthKey(Date.now())));
  });
  const lead = overview.data !== null && status.data !== null ? headline(overview.data.newCounts, status.data.channels) : '';

  return (
    <>
      <PageHeader title="看板" />
      {lead !== '' && (
        <p aria-live="polite" className="mt-2 max-w-3xl text-base leading-6 text-muted">
          {lead}
        </p>
      )}
      <div className="mt-6 grid grid-cols-1 gap-3 @3xl:grid-cols-12 @3xl:items-start">
        <div className="@3xl:col-span-5">
          <ToDo />
        </div>
        <div className="flex flex-col gap-3 @3xl:col-span-7">
          {/* From the wider desktop the calendar and the two blocks beside it share a row; the calendar's card is as tall as they are together, and its weeks share the height. */}
          <div className="grid grid-cols-1 gap-3 @5xl:grid-cols-12">
            {/* The calendar is made anew for another month: nothing of the month before stays on screen while the new one is read or fails. */}
            <Calendar key={month} month={month} today={dayKey(now)} read={calendar} className="@5xl:col-span-7" onMonth={(next) => setChosen({ month: next, wasNow: monthKey(Date.now()) })} />
            <div className="flex flex-col gap-3 @5xl:col-span-5">
              <WhatCameIn overview={overview} unread={unread} />
              <Channels status={status} />
            </div>
          </div>
          <Stats read={stats} />
        </div>
      </div>
    </>
  );
}