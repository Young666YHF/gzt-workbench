import { useEffect, useRef, useState, type Dispatch, type KeyboardEvent, type PointerEvent, type ReactNode, type SetStateAction } from 'react';
import { SYNCED } from '../../lib/channels.ts';
import { axisDays, dayLabel, dayWords, ticks, type BoardStatDay } from '../../lib/board.ts';
import { boxAt, columns, heightOf, rightBar, share, stepped, textWidth, upBar, type Columns, type Frame } from '../../lib/charts.ts';
import { useWidth } from '../../lib/useWidth.ts';

/**
 * The charts of the figures of the board (2026-12-22), drawn in SVG by attributes and classes: the policy of the page
 * allows no style of a tag, and all that is drawn here is where. Each chart is drawn in the pixels of the place it
 * stands in, so nothing is stretched.
 *
 * Every chart has its hover layer and its twin. The box of a day is the same for the pointer and for the keyboard, and
 * the numbers of every day are in the table the card opens (`DayTable`): nothing is known by the box alone.
 */

/** The radius of the end of a bar, where its value is. */
const ROUND = 4;
/** How high the box over a day is. */
const BOX = 24;
/** The size of the type in a chart: as small as the page's smallest, and no smaller. */
const TOLD = 12;
/** The room a chart of days leaves around its plot: at the left for the figures of the axis, above for the box of a day, under it for the days. */
const DAY_FRAME: Frame = { left: 36, top: 34, right: 4, bottom: 22 };

/** What says which day is on. */
type Told = Dispatch<SetStateAction<number | null>>;

/** The gridlines and the figures of the axis: a hairline a step off the surface for each tick, the baseline a step darker and half again as thick, and no line for the axis itself. */
function Grid({ frame, width, height, top }: { frame: Frame; width: number; height: number; top: number[] }) {
  const plot = height - frame.top - frame.bottom;
  const yOf = (tick: number) => frame.top + plot - heightOf(tick, top.at(-1) ?? 0, plot);
  return (
    <g aria-hidden="true">
      {top.map((tick) =>
        tick === 0 ? (
          <line key={tick} x1={frame.left} x2={width - frame.right} y1={yOf(tick)} y2={yOf(tick)} strokeWidth={1.5} className="stroke-border" />
        ) : (
          <line key={tick} x1={frame.left} x2={width - frame.right} y1={yOf(tick)} y2={yOf(tick)} strokeWidth={1} className="stroke-rule" />
        ),
      )}
      {top.map((tick) => (
        <text key={tick} x={frame.left - 8} y={yOf(tick)} textAnchor="end" dominantBaseline="middle" fontSize={TOLD} className="fill-muted">
          {String(tick)}
        </text>
      ))}
    </g>
  );
}

/** The names of the days under a chart: each in the middle of its own day. The chart lets them stand a little out of it at its ends, rather than move the last one over onto the one before it. */
function DayNames({ days, marks, shape, base }: { days: { day: string }[]; marks: string[]; shape: Columns; base: number }) {
  return (
    <g aria-hidden="true">
      {marks.map((key) => (
        <text key={key} x={shape.centre(days.findIndex((one) => one.day === key))} y={base + 16} textAnchor="middle" fontSize={TOLD} className="fill-muted">
          {dayLabel(key)}
        </text>
      ))}
    </g>
  );
}

/** The day that is on, washed a step darker from the top of the chart to its baseline. It stands under the bars. */
function Wash({ frame, shape, width, base, on }: { frame: Frame; shape: Columns; width: number; base: number; on: number }) {
  const x = frame.left + on * shape.band;
  return <rect x={x} y={frame.top} width={Math.min(shape.band, width - frame.right - x)} height={base - frame.top} className="fill-active" />;
}

/**
 * The mark of the day that is on — a short thick tick on the baseline, where the eye looks for a day — and its box:
 * what the day holds, in words React writes. They stand over the bars. Not a ring around the day’s column: in the
 * small charts it read as a bar of its own.
 */
function Mark({ frame, shape, width, base, on, text }: { frame: Frame; shape: Columns; width: number; base: number; on: number; text: string }) {
  const x = frame.left + on * shape.band;
  const band = Math.min(shape.band, width - frame.right - x);
  const box = Math.min(textWidth(text) + 20, width);
  const at = boxAt(shape.centre(on), box, width);
  return (
    <g aria-hidden="true">
      <rect x={x} y={base - 1.5} width={band} height={3} rx={1.5} className="fill-ink" />
      <rect x={at} y={1} width={box} height={BOX} rx={6} className="fill-surface stroke-border" strokeWidth={1} />
      <text x={at + 10} y={16.5} fontSize={TOLD} className="fill-ink">
        {text}
      </text>
    </g>
  );
}

/** The days as targets: the whole column of a day, from the top of the chart to its baseline. */
function Days({ frame, shape, count, base, setOn }: { frame: Frame; shape: Columns; count: number; base: number; setOn: Told }) {
  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <rect key={index} x={frame.left + index * shape.band} y={0} width={shape.band} height={base} fill="transparent" onPointerEnter={() => setOn(index)} onPointerDown={() => setOn(index)} />
      ))}
    </>
  );
}

/** A finger, or a pressed pointer, dragged along the chart walks its days. */
const dragged =
  (frame: Frame, shape: Columns, count: number, setOn: Told) =>
  (event: PointerEvent<SVGSVGElement>): void => {
    if (event.buttons === 0) return;
    const index = Math.floor((event.clientX - event.currentTarget.getBoundingClientRect().left - frame.left) / shape.band);
    if (index >= 0 && index < count) setOn(index);
  };

/**
 * What a chart of days is to whoever comes to it with a pointer or with the keyboard. A whole day is the target, the
 * pointer and the keyboard show the same thing over it, and it goes when they leave. The chart is one stop of the
 * keyboard and its days are walked with the arrows: a stop for each would be thirty, and the lists under it would be
 * out of reach. What the day holds is told once more for whoever hears the page.
 */
function Chart({ label, count, on, setOn, words, children }: { label: string; count: number; on: number | null; setOn: Told; words: (index: number) => string; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  // While a day is on, a press anywhere outside the chart puts its box away: a finger’s tap does not always take the focus elsewhere, and what it tapped would stay for good.
  const told = on !== null;
  useEffect(() => {
    if (!told) return;
    // The browser's own event, not the one React wraps it in.
    const outside = (event: globalThis.PointerEvent) => {
      if (root.current?.contains(event.target as Node) === false) setOn(null);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [told, setOn]);
  const step = (event: KeyboardEvent<HTMLDivElement>) => {
    const to = stepped(event.key, on, count - 1);
    if (to === null) return;
    event.preventDefault();
    setOn(to);
  };
  return (
    <div
      ref={root}
      role="group"
      aria-label={`${label}，按左右方向键看每一天`}
      tabIndex={0}
      // A finger dragged along the chart walks its days, and the page still scrolls up and down.
      className="touch-pan-y"
      // A finger is gone from the screen the moment it has tapped: what it tapped stays, until it taps elsewhere.
      onPointerLeave={(event) => {
        if (event.pointerType !== 'touch') setOn(null);
      }}
      onFocus={() => setOn((was) => was ?? count - 1)}
      onBlur={() => setOn(null)}
      onKeyDown={step}
    >
      {children}
      <span className="sr-only" aria-live="polite">
        {on === null ? '' : words(on)}
      </span>
    </div>
  );
}

/** One thing counted for each day and drawn as a bar: what it is called and what its bar wears. */
export type Series = { key: string; label: string; values: number[]; className: string };

/**
 * The to-dos made and finished each day: two bars a day from one baseline, the made in grey at the left and the
 * finished in data blue at the right. A bar of naught is not drawn; the baseline stays. `words` says what the box of a
 * day holds.
 */
export function DayColumns({ days, series, label, words }: { days: { day: string }[]; series: Series[]; label: string; words: (index: number) => string }) {
  const [place, width] = useWidth<HTMLDivElement>();
  const [on, setOn] = useState<number | null>(null);
  if (width === null) return <div ref={place} />;
  // Lower where the card is narrow, as on a phone.
  const height = width < 360 ? 180 : 200;
  const frame = DAY_FRAME;
  const shape = columns(width, days.length, frame, series.length === 2 ? 2 : 1);
  const top = ticks(Math.max(0, ...series.flatMap((one) => one.values)));
  const base = height - frame.bottom;
  return (
    <div ref={place} className="mt-2">
      <Chart label={label} count={days.length} on={on} setOn={setOn} words={words}>
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} overflow="visible" className="block max-w-full overflow-visible" onPointerMove={dragged(frame, shape, days.length, setOn)}>
          <Grid frame={frame} width={width} height={height} top={top} />
          {on === null ? null : <Wash frame={frame} shape={shape} width={width} base={base} on={on} />}
          <g aria-hidden="true">
            {days.map((day, index) =>
              series.map((one, at) => {
                const tall = heightOf(one.values[index] ?? 0, top.at(-1) ?? 0, base - frame.top);
                return tall <= 0 ? null : <path key={`${day.day}:${one.key}`} d={upBar(shape.first(index) + at * (shape.bar + shape.gap), base, shape.bar, tall, ROUND)} className={one.className} />;
              }),
            )}
          </g>
          <DayNames days={days} marks={axisDays(days)} shape={shape} base={base} />
          {on === null ? null : <Mark frame={frame} shape={shape} width={width} base={base} on={on} text={words(on)} />}
          <Days frame={frame} shape={shape} count={days.length} base={base} setOn={setOn} />
        </svg>
      </Chart>
    </div>
  );
}

/** One small chart: a bar a day, all in data blue, with an axis of its own (`top`). With `axis` it names its days under itself. */
function SmallColumns({ width, height, days, values, top, axis, marks, on, setOn, text }: { width: number; height: number; days: { day: string }[]; values: number[]; top: number[]; axis: boolean; marks: string[]; on: number | null; setOn: Told; text: string }) {
  const frame: Frame = { left: DAY_FRAME.left, top: DAY_FRAME.top, right: DAY_FRAME.right, bottom: axis ? DAY_FRAME.bottom : 6 };
  const shape = columns(width, days.length, frame, 1);
  const base = height - frame.bottom;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} overflow="visible" className="block max-w-full overflow-visible" onPointerMove={dragged(frame, shape, days.length, setOn)}>
      <Grid frame={frame} width={width} height={height} top={top} />
      {on === null ? null : <Wash frame={frame} shape={shape} width={width} base={base} on={on} />}
      <g aria-hidden="true">
        {days.map((day, index) => {
          const tall = heightOf(values[index] ?? 0, top.at(-1) ?? 0, base - frame.top);
          return tall <= 0 ? null : <path key={day.day} d={upBar(shape.first(index), base, shape.bar, tall, ROUND)} className="fill-data" />;
        })}
      </g>
      {axis ? <DayNames days={days} marks={marks} shape={shape} base={base} /> : null}
      {on === null ? null : <Mark frame={frame} shape={shape} width={width} base={base} on={on} text={text} />}
      <Days frame={frame} shape={shape} count={days.length} base={base} setOn={setOn} />
    </svg>
  );
}

/** From this width of the card on the small charts stand side by side: about 170 each, with the room between them. */
const BESIDE = 540;

/**
 * The small charts of one figure for several things, here for each channel: side by side where the card is wide
 * enough, and one under the other where it is not. Each has an axis of its own, for one channel may carry ten times
 * what another does. The day that is on is on in all of them at once: the channels of one day are compared, not one
 * channel with itself. `words` says what the day holds on every chart (for whoever hears the page), and `box` what the
 * box of one chart says.
 */
export function SmallCharts({ days, lines, label, words, box }: { days: { day: string }[]; lines: { key: string; label: string; values: number[] }[]; label: string; words: (index: number) => string; box: (line: number, index: number) => string }) {
  const [place, width] = useWidth<HTMLDivElement>();
  const [on, setOn] = useState<number | null>(null);
  if (width === null) return <div ref={place} />;
  const beside = width >= BESIDE && lines.length > 1;
  const each = beside ? Math.floor((width - 16 * (lines.length - 1)) / lines.length) : width;
  // Lower where the days have room to be told apart, as high as the first chart where they do not.
  const height = beside ? 160 : each < 360 ? 180 : 150;
  return (
    <div ref={place} className="mt-2">
      <Chart label={label} count={days.length} on={on} setOn={setOn} words={words}>
        <div className={`grid grid-cols-1 gap-4 ${beside ? 'grid-cols-3' : ''}`}>
          {lines.map((one, at) => (
            <div key={one.key} className="min-w-0">
              <h4 className="mb-1 text-xs text-muted">{one.label}</h4>
              {/* Side by side the days are named once, under the last chart; one under the other, each names its own. */}
              <SmallColumns
                width={each}
                height={height}
                days={days}
                values={one.values}
                top={ticks(Math.max(0, ...one.values))}
                axis={!beside || at === lines.length - 1}
                // Every ninth day: five names would touch in a chart a third of the card wide, and four tell the weeks apart as well.
                marks={axisDays(days, 9)}
                on={on}
                setOn={setOn}
                text={on === null ? '' : box(at, on)}
              />
            </div>
          ))}
        </div>
      </Chart>
    </div>
  );
}

/**
 * The rows of a small list with a bar each: the name of the row and its figure on one line, the bar under them. The
 * rows are in the order they are given (an order of their own, not by length), each bar as long as its figure beside
 * the longest; a row of naught keeps its line and draws no bar. The rows that are the point (`late`) wear the colour of
 * data, the rest are grey.
 */
export function BarRows({ rows }: { rows: { key: string; label: string; count: number; late: boolean }[] }) {
  const [place, width] = useWidth<HTMLDivElement>();
  const most = Math.max(0, ...rows.map((one) => one.count));
  return (
    <div ref={place}>
      <ul className="mt-1 divide-y divide-rule">
        {rows.map((row) => (
          <li key={row.key} className="py-2">
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-sm">{row.label}</span>
              <span className="text-sm">{row.count}</span>
            </div>
            {width === null ? (
              <div className="mt-2 h-1.5" />
            ) : (
              <svg width={width} height={6} viewBox={`0 0 ${width} 6`} className="mt-2 block max-w-full" aria-hidden="true" focusable="false">
                <path d={rightBar(0, 0, width, 6, 3)} className="fill-raised" />
                {row.count > 0 ? <path d={rightBar(0, 0, share(row.count, most, width), 6, 3)} className={row.late ? 'fill-data' : 'fill-muted'} /> : null}
              </svg>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** How each channel is named in a narrow row: as its tag names it. */
const SHORT = Object.fromEntries(SYNCED.map((one) => [one.id, one.short]));

/**
 * The numbers of every day, the twin of the charts: a table where the card is wide enough, and two lines a day where
 * it is not (the way of the system page's table). The days are in the order they are given.
 */
export function DayTable({ days }: { days: BoardStatDay[] }) {
  const heads = ['日期', '新建', '完成', ...SYNCED.map((one) => one.name)];
  return (
    <>
      <table className="hidden w-full text-sm @md:table">
        <caption className="sr-only">每天新建和完成的待办，每天各渠道收到的消息</caption>
        <thead>
          <tr className="text-xs text-muted">
            {heads.map((head, at) => (
              <th key={head} scope="col" className={`h-9 text-left font-normal ${at === 0 ? '' : 'text-right'} ${at === heads.length - 1 ? '' : 'pr-4'}`}>
                {head}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-rule">
          {days.map((one) => (
            <tr key={one.day} className="h-9">
              <td className="pr-4 whitespace-nowrap">{dayWords(one.day)}</td>
              <td className="pr-4 text-right">{one.created}</td>
              <td className="pr-4 text-right">{one.done}</td>
              {one.messages.map((channel, at) => (
                <td key={channel.channel} className={at === one.messages.length - 1 ? 'text-right' : 'pr-4 text-right'}>
                  {channel.received}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <ul className="divide-y divide-rule @md:hidden">
        {days.map((one) => (
          <li key={one.day} className="py-2.5">
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-sm">{dayWords(one.day)}</span>
              <span className="text-xs text-muted">新建 {one.created} · 完成 {one.done}</span>
            </div>
            <p className="mt-0.5 text-xs leading-5 text-muted">{one.messages.map((channel) => `${SHORT[channel.channel] ?? channel.channel} ${channel.received}`).join(' · ')}</p>
          </li>
        ))}
      </ul>
    </>
  );
}
