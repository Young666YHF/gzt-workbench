import { useRef, useState, type MouseEvent } from 'react';
import { answerOf, cellName, monthCells, monthKey, monthWords, receivedIn, shiftMonth, WEEKDAYS, type BoardMessage, type BoardMonth, type MonthCell } from '../../lib/board.ts';
import type { ApiState } from '../../lib/useApi.ts';
import { BlockError, Loading } from '../../shell/States.tsx';
import { secondaryButton } from '../../shell/styles.ts';
import { Block } from './Block.tsx';
import { DayDetail } from './DayDetail.tsx';

/**
 * The calendar of the board (2026-12-22): a month, a day to a cell, with what was finished that day and what came in
 * on every channel. It answers "which days did I get things done, and which were busy". A day with something in it is
 * a button that opens the sheet of that day; the other days are not buttons at all.
 *
 * The page makes the block anew for another month (`key`), so nothing of the month before is on screen while the new
 * one is read, or when that reading fails: a month that has nothing yet is read for the first time.
 */

/** What one day of the month holds, as the answer lists it. */
type DayRow = { done: number; messages: BoardMessage[] };
const NOT_READ = { kind: 'broken', title: '没读到日历', detail: '' } as const;

/** The cells of the month in rows of seven, as the table has them. */
const inWeeks = (cells: (MonthCell | null)[]): (MonthCell | null)[][] => {
  const weeks: (MonthCell | null)[][] = [];
  for (const cell of cells) {
    if (weeks.length === 0 || weeks.at(-1)?.length === 7) weeks.push([]);
    weeks.at(-1)?.push(cell);
  }
  return weeks;
};

export function Calendar({ month, today, read, onMonth, className }: { month: string; today: string; read: ApiState<BoardMonth>; onMonth: (month: string) => void; className?: string }) {
  // The day whose sheet stands, and the cell that opened it: the focus comes back to it when the sheet closes.
  const [day, setDay] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  // The page keeps what it read before while it reads again, so while another month is on its way, or has failed to come, what it holds is the month before. Only an answer that names the month asked for is drawn.
  const data = answerOf(read.data, month);
  const rows = new Map((data?.days ?? []).map((one) => [one.day, one as DayRow]));
  const doneOf = (row?: DayRow) => row?.done ?? 0;
  const thisMonth = monthKey(Date.now());
  const open = (cell: MonthCell) => (event: MouseEvent<HTMLButtonElement>) => {
    opener.current = event.currentTarget;
    setDay(cell.key);
  };

  return (
    <Block
      title="工作日历"
      className={className}
      // Narrower on a phone, where a day must be at least forty-four wide to be pressed.
      pad="p-2 @3xl:p-4"
      aside={
        <span className="flex flex-wrap items-center gap-1">
          <button type="button" className={secondaryButton} disabled={data === null || month <= data.first} onClick={() => onMonth(shiftMonth(month, -1))}>
            上个月
          </button>
          <span className="min-w-20 text-center text-sm text-ink">{monthWords(month)}</span>
          <button type="button" className={secondaryButton} disabled={month >= monthKey(Date.now())} onClick={() => onMonth(shiftMonth(month, 1))}>
            下个月
          </button>
          {month !== monthKey(Date.now()) ? (
            <button type="button" className={secondaryButton} onClick={() => onMonth(thisMonth)}>
              回到本月
            </button>
          ) : null}
        </span>
      }
    >
      {read.failed && data === null ? <BlockError failure={read.failure ?? NOT_READ} onRetry={read.reload} /> : null}
      {read.failed && data !== null ? (
        <div role="status" className="flex flex-wrap items-center gap-3 text-xs text-muted">
          <span>日历没有刷新成功，下面还是上次的。</span>
          <button type="button" onClick={read.reload} className="-my-2 h-11 px-1 text-ink underline underline-offset-4 hover:bg-active md:my-0 md:h-8">
            重试
          </button>
        </div>
      ) : null}
      {data === null ? (
        read.failed ? null : (
          <Loading rows={6} label="读取日历" />
        )
      ) : (
        <div className="flex flex-1 flex-col">
          {/* What the two numbers of a cell are: said once here, so that no cell has to say it. */}
          <div className="flex items-center gap-4 text-xs text-muted">
            <span className="inline-flex items-center gap-1"><span aria-hidden="true" className="size-2 bg-ink" />完成</span>
            <span className="inline-flex items-center gap-1"><span aria-hidden="true" className="size-2 bg-muted" />收到</span>
          </div>
          <div className="flex flex-1">
            <table className="mt-2 h-full w-full table-fixed border-collapse">
              <caption className="sr-only">{monthWords(month)}的工作日历</caption>
              <thead>
                <tr>
                  {WEEKDAYS.map((one) => (
                    <th key={one} scope="col" className="pb-1 text-xs font-normal text-muted">
                      {one}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {inWeeks(monthCells(month, today)).map((week, index) => (
                  <tr key={week.find((one) => one !== null)?.key ?? `empty-${index}`}>
                    {week.map((cell, at) => {
                      const row = cell === null ? undefined : rows.get(cell.key);
                      const done = doneOf(row);
                      const received = receivedIn(row?.messages);
                      // The day, then what was finished and what came in: at the right, in figures of one width.
                      const inside = (
                        <>
                          <span className={cell?.today === true ? 'rounded-control p-0.5 font-semibold ring-1 ring-inset ring-data' : 'p-0.5'}>{cell?.number}</span>
                          {/* A day after today prints its number only: its two figures would be zeros, as many times as the month has days left. */}
                          {cell?.future ? null : (
                            <>
                              <span className="text-xs leading-4 tabular-nums text-ink">{done}</span>
                              <span className="text-xs leading-4 tabular-nums text-muted">{received}</span>
                            </>
                          )}
                        </>
                      );
                      return (
                        <td key={cell?.key ?? `empty-${at}`} className="border border-rule p-0 align-top">
                          {cell !== null && row !== undefined && done + received > 0 && !cell.future ? (
                            <button
                              type="button"
                              aria-label={cellName(cell, done, received)}
                              aria-current={cell.today ? 'date' : undefined}
                              onClick={open(cell)}
                              className="flex h-full min-h-13 w-full flex-col items-end justify-start gap-0.5 p-1 text-sm leading-5 tabular-nums text-ink hover:bg-active"
                            >
                              {inside}
                            </button>
                          ) : (
                            <span className={`flex h-full min-h-13 w-full flex-col items-end justify-start gap-0.5 p-1 text-sm leading-5 tabular-nums ${cell?.future ? 'text-muted' : 'text-ink'}`}>{inside}</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {day !== null ? <DayDetail key={day} day={day} onClose={() => setDay(null)} closeTo={opener} /> : null}
    </Block>
  );
}
