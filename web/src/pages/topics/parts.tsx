import { useId, useState } from 'react';
import { CATEGORY_COLORS, colourWord, coloursOffered, isColor } from '../../lib/topics.ts';
/**
 * The colour of a category, as the pages draw it. It is the owner's own data,
 * not one of the workbench's colours: it is written as the fill of an SVG
 * circle (the workbench's policy allows no style written in the page), and
 * only when it is a colour the workbench takes.
 */

/** The dot that stands for a category: its own colour, or the grey of a control when it has none. */
export function ColourDot({ colour, className }: { colour: unknown; className?: string }) {
  const own = isColor(colour) && colour !== '';
  return (
    <svg viewBox="0 0 12 12" className={className ?? 'size-3 shrink-0'} aria-hidden="true" focusable="false">
      <circle cx="6" cy="6" r="6" fill={own ? (colour as string) : undefined} className={own ? undefined : 'fill-control'} />
      {/* Drawn as a rim in the dark mode alone (see the styles). */}
      <circle cx="6" cy="6" r="5.5" className="category-dot-rim" />
    </svg>
  );
}

/**
 * The colours a category may be given, as a row of dots to choose from.
 * The choice is written on the dot's edge, not by its colour alone.
 */
export function ColourPicker({ label, value, onPick }: { label: string; value: string; onPick: (colour: string) => void }) {
  const name = useId();
  const chosen = isColor(value) ? value : '';
  const offered = coloursOffered(chosen);
  return (
    <fieldset>
      <legend className="text-xs text-muted">{label}</legend>
      {/* The dots wrap: on a phone seven of them, forty-four each, are wider than the card. */}
      <div className="flex flex-wrap gap-1">
        {offered.map((colour) => (
          <label key={colour} className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-control hover:bg-active has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ink md:h-9 md:w-9">
            <input type="radio" name={name} value={colour} checked={chosen === colour} onChange={() => onPick(colour)} className="sr-only" />
            {/* The one chosen is ringed in ink; the others are only dots. */}
            <span className={`flex size-6 items-center justify-center rounded-full md:size-5 ${chosen === colour ? 'ring-2 ring-ink' : 'ring-2 ring-transparent'}`}>
              <ColourDot colour={colour} className="size-full shrink-0" />
            </span>
            <span className="sr-only">{colour === chosen && !CATEGORY_COLORS.includes(colour) ? `现在的颜色 ${colourWord(colour)}` : colourWord(colour)}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** The words an input may hold: as typed, trimmed, and the way to change them. */
export function useName(initial = ''): [raw: string, name: string, setRaw: (next: string) => void] {
  const [raw, setRaw] = useState(initial);
  return [raw, raw.trim(), setRaw];
}

/** The most characters a category's name may hold, as the workbench takes it. */
export const NAME_MOST = 30;

/** How a category's name is written and changed: an input of that many characters at the most, forty-four high on a phone. */
export const NAME_INPUT = 'h-11 w-full rounded-control border border-control bg-surface px-2 text-sm text-ink placeholder:text-muted focus:border-ink md:h-9';
