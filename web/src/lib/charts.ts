/**
 * The arithmetic of the charts of the board (2026-12-22): where the bars of a day stand, how tall a value is, how long
 * a bar of a list is, the path of a bar with one round end, and where the box of a day is put. All of it is in the
 * pixels of the chart as it stands on the page, which the page measures first (`useWidth`): nothing is stretched, so a
 * bar is as thick and its corner as round as it was drawn.
 *
 * The marks follow the rules of the board's design (its section C): bars no thicker than 24, round at the end where
 * the value is and square where they grow from, two pixels of the surface between two bars that touch, the gridlines
 * hairlines one step off the surface, and the baseline a step darker.
 */

/** The room a chart leaves around its plot: at the left for the figures of the axis, under it for the days. */
export type Frame = { left: number; top: number; right: number; bottom: number };

/** Where the days of a chart stand. */
export type Columns = {
  /** How wide a day is, its bars and its air together. */
  band: number;
  /** How wide one bar is. */
  bar: number;
  /** The air between the bars of one day. */
  gap: number;
  /** Where the first bar of a day begins. */
  first: (index: number) => number;
  /** The middle of a day. */
  centre: (index: number) => number;
};

/** A bar is never thicker than this, however few the days. */
const THICKEST = 24;
/** The air between the two bars of one day: the surface shows between them, and no stroke is drawn around either. */
const BETWEEN = 2;
/** The bars of a day take at most this share of its band; the rest is the air between one day and the next. */
const SHARE = 0.75;
/** A Chinese character is as wide as the type is high; a digit or a space a little over half. */
const NARROW = 0.56;

/** A coordinate written shortly: a path carries hundreds of them. */
const n = (value: number): number => Math.round(value * 100) / 100;

/**
 * Where each day of a chart stands.
 * @param width The width of the chart in pixels
 * @param count How many days
 * @param frame The room left around the plot
 * @param series How many bars a day has
 */
export function columns(width: number, count: number, frame: Frame, series: 1 | 2): Columns {
  const band = Math.max(0, width - frame.left - frame.right) / Math.max(1, count);
  const gap = series === 2 ? BETWEEN : 0;
  const roomy = Math.floor((band * SHARE - gap) / series);
  // A pixel of air at the least between one day and the next.
  const fitting = Math.floor((band - gap - 1) / series);
  let bar = Math.min(THICKEST, roomy, fitting);
  // A day wide enough for bars of three has them, though that is more than its share: two pixels do not read as a bar.
  if (bar < 3) bar = Math.max(1, Math.min(3, fitting));
  const group = series * bar + (series - 1) * gap;
  return {
    band,
    bar,
    gap,
    first: (index: number) => frame.left + index * band + (band - group) / 2,
    centre: (index: number) => frame.left + (index + 0.5) * band,
  };
}

/** How tall a value is from the baseline of an axis whose top tick is `top`, in a plot `plot` high. */
export function heightOf(value: number, top: number, plot: number): number {
  return top <= 0 || value <= 0 ? 0 : (value / top) * plot;
}

/** How long the bar of a list is beside the longest of the list (`most`), in a track `track` long: naught where the count is naught. */
export function share(count: number, most: number, track: number): number {
  return most <= 0 || count <= 0 || track <= 0 ? 0 : Math.round((count / most) * track);
}

/** Where a box `box` wide is put for it to be centred on `centre` and to stay inside a chart `width` wide. */
export function boxAt(centre: number, box: number, width: number): number {
  return Math.max(0, Math.min(centre - box / 2, width - box));
}

/**
 * The day the keyboard goes to from the day that is on (`on`, or nowhere): a step left or right, Home to the first
 * day, End to the last, never past either; null for any other key, and for any key where there is no day.
 */
export function stepped(key: string, on: number | null, last: number): number | null {
  if (last < 0) return null;
  const from = on ?? last;
  const to = key === 'ArrowLeft' ? from - 1 : key === 'ArrowRight' ? from + 1 : key === 'Home' ? 0 : key === 'End' ? last : null;
  return to === null ? null : Math.max(0, Math.min(last, to));
}

/**
 * The path of a bar that grows up from a baseline: square there, round at its top. A bar too thin or too short for
 * the whole radius gets as much of a round end as it has room for; one with no length is no path.
 */
export function upBar(x: number, base: number, width: number, height: number, radius = 4): string {
  if (width <= 0 || height <= 0) return '';
  const r = Math.min(radius, width / 2, height);
  const top = base - height;
  return `M${n(x)},${n(base)} V${n(top + r)} A${n(r)},${n(r)} 0 0 1 ${n(x + r)},${n(top)} H${n(x + width - r)} A${n(r)},${n(r)} 0 0 1 ${n(x + width)},${n(top + r)} V${n(base)} Z`;
}

/** The path of a bar that grows to the right from a baseline at its left: square there, round at its right end. */
export function rightBar(x: number, top: number, length: number, thickness: number, radius = 4): string {
  if (length <= 0 || thickness <= 0) return '';
  const r = Math.min(radius, length / 2, thickness / 2);
  const bottom = top + thickness;
  return `M${n(x)},${n(top)} H${n(x + length - r)} A${n(r)},${n(r)} 0 0 1 ${n(x + length)},${n(top + r)} V${n(bottom - r)} A${n(r)},${n(r)} 0 0 1 ${n(x + length - r)},${n(bottom)} H${n(x)} Z`;
}

/**
 * About how wide a line of type is. There is nothing here to measure it by (the box of a day is drawn before the page
 * lays it out), so it is worked out; the page leaves room around its words, so that the box is never narrower than they are.
 */
export function textWidth(text: string, size = 12): number {
  const sum = [...text].reduce((width, one) => width + (one.charCodeAt(0) > 0x2e7f ? size : size * NARROW), 0);
  return Math.round(sum * 100) / 100;
}
