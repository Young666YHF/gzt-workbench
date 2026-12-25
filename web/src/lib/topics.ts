import { ApiError } from './api.ts';
import { failureNotice } from './failure.ts';
import type { Category } from './types.ts';

/**
 * What the page of categories needs to know of a category, apart from what
 * React does with it: whether it may be deleted, and whether a colour is one
 * the workbench takes.
 */

/** Whether a category may be deleted: not one of those the workbench came with. They may be renamed and recoloured, but they stay. */
export function canDelete(category: Pick<Category, 'builtin'>): boolean {
  return category.builtin !== 1;
}

/** A colour as the workbench takes it: nothing, or a hash and six hex digits. */
export function isColor(value: unknown): boolean {
  return value === '' || (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value));
}

/**
 * The colours a category may be given from its page: none (a grey mark), and
 * six darker inks of the tints a person is shown with (see `styles.css`).
 * None of them is the blue of data, which the pages keep for what is new.
 */
export const CATEGORY_COLORS = ['', '#1e3a5f', '#14524a', '#275a22', '#6b5410', '#7c3a12', '#7a2740'];

const COLOR_WORDS: Record<string, string> = { '': '不设颜色', '#1e3a5f': '藏青', '#14524a': '深青', '#275a22': '深绿', '#6b5410': '赭黄', '#7c3a12': '砖红', '#7a2740': '酒红' };

/** A colour in words, for whoever hears the page and cannot see the dot; one that is not offered has no name and is said as it is written. */
export function colourWord(colour: string): string {
  return COLOR_WORDS[colour] ?? colour;
}

/**
 * The colours a category may be given from its page, with the one it has
 * among them. The workbench takes any colour of six hex digits, so a category
 * may have one that is not offered (written to the API by hand): it stands
 * first, so that the colour the category has is always seen as chosen.
 */
export function coloursOffered(current: unknown): string[] {
  return typeof current === 'string' && isColor(current) && !(CATEGORY_COLORS as string[]).includes(current) ? [current, ...CATEGORY_COLORS] : CATEGORY_COLORS;
}

/**
 * What is said when a change got no answer (a category's, or what the owner
 * chose for a conversation): the workbench may have made it or not. What it
 * has is read again and shown, and that is said.
 */
export const NO_ANSWER = '没有收到工作台的回答，不知道存上没有；重新读了一遍，显示的是它现在的状态。';

/** What is said when something could not be done to a category: the two the workbench refuses, in words; anything else as every failed call is. */
export function categoryWords(err: unknown): string {
  if (err instanceof ApiError && err.status === 409) return err.code === 'builtin' ? '预置的分类不能删。' : '已经有同名的分类了。';
  return failureNotice(err);
}
