import { useState } from 'react';
import { Link } from 'react-router';
import { SYNCED } from '../../lib/channels.ts';
import { channelWord } from '../../lib/channelsView.ts';
import { dayCountWords, dayWords, dueWithoutWordWords, isOverdueAge, madeDoneWords, OPEN_AGES, receivedOf, thisWeek, type BoardStats } from '../../lib/board.ts';
import { countUnit } from '../../lib/format.ts';
import { toHash } from '../../lib/hashState.ts';
import { dueWords } from '../../lib/todos.ts';
import type { ApiState } from '../../lib/useApi.ts';
import { ChannelTag } from '../../shell/parts.tsx';
import { BlockError, Loading } from '../../shell/States.tsx';
import { secondaryButton, sentenceLink } from '../../shell/styles.ts';
import { Block } from './Block.tsx';
import { BarRows, DayColumns, DayTable, SmallCharts } from './charts.tsx';

/**
 * The figures of the board (2026-12-22): the last thirty days in one card. This week in three figures; a chart of the
 * to-dos made and finished each day; three small charts of what came in on each channel; and three small lists — the
 * open to-dos by how long they have waited, the work given out, and the conversations that came to the owner most. The
 * numbers of every day are behind one button in the head of the card.
 *
 * The card is read by the page, which reads it again when the stream speaks and on the clock: nothing here asks for
 * anything itself. While it could not be read what was there stays, and it says so.
 */

const NOT_READ = { kind: 'broken', title: '没读到数据看板', detail: '' } as const;
/** When a to-do is due, in the colours the rows of to-dos wear: overdue, within a day, later, not written. */
const TONES = { overdue: 'text-negative', soon: 'text-data', ok: 'text-muted', none: 'text-muted' } as const;

export function Stats({ read }: { read: ApiState<BoardStats> }) {
  // Whether the numbers of every day stand open, under the head of the card.
  const [open, setOpen] = useState(false);
  const data = read.data;
  const now = Date.now();
  const week = data === null ? null : thisWeek(data.days, data.to);
  const ages = new Map(data?.openAges.map((one) => [one.bucket, one.count]) ?? []);
  return (
    <Block
      title="数据看板"
      // The card is a container of its own: what stands in it is laid out by how wide the card is, not the window (a column of the page is narrow on a wide screen).
      className="@container"
      aside={
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-xs text-muted">近 30 天</span>
          <button type="button" aria-expanded={open} onClick={() => setOpen((was) => !was)} className={secondaryButton}>
            {open ? '收起每天的数' : '看每天的数'}
          </button>
        </span>
      }
    >
      {read.failed && data === null ? <BlockError failure={read.failure ?? NOT_READ} onRetry={read.reload} /> : null}
      {read.failed && data !== null ? (
        <div role="status" className="flex flex-wrap items-center gap-3 text-xs text-muted">
          <span>数据看板没有刷新成功，下面还是上次的。</span>
          <button type="button" onClick={read.reload} className="-my-2 h-11 px-1 text-ink underline underline-offset-4 hover:bg-active md:my-0 md:h-8">
            重试
          </button>
        </div>
      ) : null}
      {data === null ? (
        read.failed ? null : (
          <Loading rows={6} label="读取数据看板" />
        )
      ) : (
        <>
          {open ? <DayTable days={[...data.days].reverse()} /> : null}
          {/* One strip split by hairlines; on a phone, three lines with the figure at the right. This week is Monday to today, added up day by day as the charts draw it. */}
          <dl className="divide-y divide-rule border-y border-rule @md:grid @md:grid-cols-3 @md:divide-x @md:divide-y-0">
            <WeekFigure label="本周完成" value={week?.done} />
            <WeekFigure label="本周新建" value={week?.created} />
            <WeekFigure label="本周收到" value={week?.received} />
          </dl>
          {/* Under the three figures: the way to a summary of this week (2026-12-22). The asking page is only filled in for it; nothing is sent until the owner presses there. */}
          <p className="mt-2 text-sm leading-6">
            <Link to={`/ask${toHash({ summary: 'week' })}`} className={sentenceLink}>
              总结本周
            </Link>
          </p>
          <section aria-label="每天新建和完成的待办" className="mt-6">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
              <h3 className="text-sm font-medium">每天新建和完成的待办</h3>
              {/* The two series, in the order their bars stand in a day. */}
              <ul className="flex items-center gap-4 text-xs text-muted">
                <li className="flex items-center gap-1.5">
                  <span aria-hidden="true" className="size-2.5 rounded-[2px] bg-muted" />
                  新建
                </li>
                <li className="flex items-center gap-1.5">
                  <span aria-hidden="true" className="size-2.5 rounded-[2px] bg-data" />
                  完成
                </li>
              </ul>
            </div>
            <DayColumns
              days={data.days}
              series={[
                { key: 'made', label: '新建', values: data.days.map((one) => one.created), className: 'fill-muted' },
                { key: 'done', label: '完成', values: data.days.map((one) => one.done), className: 'fill-data' },
              ]}
              label="每天新建和完成的待办"
              words={(index) => madeDoneWords(data.days[index]?.day ?? '', data.days[index]?.created ?? 0, data.days[index]?.done ?? 0)}
            />
          </section>
          <section aria-label="每天收到的消息" className="mt-6">
            <h3 className="text-sm font-medium">每天收到的消息</h3>
            <SmallCharts
              days={data.days}
              lines={SYNCED.map((one) => ({ key: one.id, label: one.name, values: data.days.map((day) => receivedOf(day.messages, one.id)) }))}
              label="每天收到的消息"
              words={(index) => {
                const day = data.days[index];
                return day === undefined ? '' : `${dayWords(day.day)}：${SYNCED.map((one) => `${one.name} ${receivedOf(day.messages, one.id)} 条`).join('，')}`;
              }}
              box={(line, index) => {
                const one = SYNCED[line];
                const day = data.days[index];
                return one === undefined || day === undefined ? '' : dayCountWords(day.day, receivedOf(day.messages, one.id), '条');
              }}
            />
          </section>
          {/* Wide enough, the first and the third stand side by side and the second, whose titles are long, takes the whole width under them. They are read in the order they are written. */}
          <div className="mt-6 grid grid-cols-1 items-start gap-x-6 gap-y-6 @sm:grid-cols-12">
            <section aria-label="开着的待办" className="@sm:col-span-6 @sm:row-start-1 @xl:col-span-5">
              <h3 className="text-sm font-medium">
                开着的待办
                <span className="ml-2 text-sm font-normal text-muted">{countUnit(data.openAges.reduce((sum, one) => sum + one.count, 0), '件')}</span>
              </h3>
              {/* The four rows of the overdue are the point and wear the colour of data; the other two are grey. No row is left out at naught. */}
              <BarRows rows={OPEN_AGES.map((one) => ({ key: one.bucket, label: one.label, count: ages.get(one.bucket) ?? 0, late: isOverdueAge(one.bucket) }))} />
            </section>
            <section aria-label="我派出去的活" className="@sm:col-span-12 @sm:row-start-2">
              <h3 className="text-sm font-medium">
                我派出去的活
                <span className="ml-2 text-sm font-normal text-muted">{countUnit(data.given.open, '件')}开着</span>
              </h3>
              {data.given.open === 0 ? (
                <p className="pt-2 text-sm leading-6 text-muted">还没有派出去的活。</p>
              ) : (
                <>
                  <p className="pt-2 text-sm leading-6 text-muted">{dueWithoutWordWords(data.given.dueWithoutWord)}</p>
                  {/* The first five to ask after, as the answer lists them: those with a due time, with no word back, first. */}
                  <ul className="mt-1 divide-y divide-rule">
                    {data.given.mostPressing.map((one) => {
                      const due = dueWords(one.dueAt, one.dueText, now);
                      return (
                        <li key={one.id} className="py-2">
                          <Link to={`/todos#${one.id}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 rounded-control @sm:flex-nowrap">
                            <span className="min-w-0 flex-1 basis-full truncate text-sm text-ink hover:underline @sm:basis-auto">{one.title}</span>
                            <span className="flex basis-full items-baseline justify-between gap-3 text-xs @sm:basis-auto @sm:justify-end">
                              <span className="min-w-0 truncate text-muted">派给{one.assignee}</span>
                              <span className={TONES[due.tone]}>{due.words}</span>
                            </span>
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                  <div className="flex justify-end pt-3">
                    <Link to="/todos" className={secondaryButton}>
                      都在待办页
                    </Link>
                  </div>
                </>
              )}
            </section>
            <section aria-label="找你最多的会话" className="@sm:col-span-6 @sm:row-start-1 @xl:col-span-7">
              <h3 className="text-sm font-medium">找你最多的会话</h3>
              {data.busiest.length === 0 ? (
                <p className="pt-2 text-sm leading-6 text-muted">这 30 天没有收到消息。</p>
              ) : (
                <ul className="mt-1 divide-y divide-rule">
                  {/* A conversation with no title of its own (a single chat) is named by its channel, as the block of what came in names it. */}
                  {data.busiest.map((one) => (
                    <li key={one.conversationId}>
                      <Link to={`/c/${one.conversationId}${toHash({ from: '/' })}`} className="flex min-h-11 items-center gap-3 rounded-control hover:bg-active md:min-h-9">
                        <ChannelTag channel={one.channel} />
                        <span className="min-w-0 flex-1 truncate text-sm">{one.title === '' ? channelWord(one.channel) : one.title}</span>
                        <span className="text-sm whitespace-nowrap text-ink">{countUnit(one.received, '条')}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </>
      )}
    </Block>
  );
}

/** A figure of this week with its name above it; where the card is narrow, the name at the left and the figure at the right of one line. */
function WeekFigure({ label, value }: { label: string; value: number | undefined }) {
  return (
    <div className="flex items-baseline justify-between py-2.5 @md:block @md:py-3 @md:pr-8 @md:last:pr-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="text-xl leading-7 text-ink">{value ?? '—'}</dd>
    </div>
  );
}
