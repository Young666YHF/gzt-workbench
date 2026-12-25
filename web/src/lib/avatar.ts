/**
 * A person on the page: the first character of their name, on a pale tint
 * that is theirs alone.
 *
 * The tints are identity, not data: they stay pale and out of every legend,
 * and the one hue of the workbench (the blue of what is new) is never one of
 * them. Six tints, their hues sixty degrees apart, are set in `styles.css`
 * as `.tint-0` to `.tint-5`.
 */

/** How many tints there are. */
export const TINTS = 6;

/** The character a person is shown by: the first of their name, a Latin one as a capital; `#` for no name. */
function initialOf(name: string): string {
  const trimmed = name.trim();
  const first = Array.from(trimmed)[0];
  if (first === undefined) return '#';
  return /^[a-z]$/.test(first) ? first.toUpperCase() : first;
}

/** @param id the person's number in the workbench; 0 or less when there is none @param name as the page shows it */
export function avatarOf(id: number, name: string): { initial: string; tint: number } {
  const byNumber = Number.isSafeInteger(id) && id > 0;
  // By the whole name, so that two people without a number do not often share one.
  const seed = byNumber ? id : [...name.trim()].reduce((sum, character) => sum + (character.codePointAt(0) ?? 0), 0);
  return { initial: initialOf(name), tint: seed % TINTS };
}
