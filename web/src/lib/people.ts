/**
 * What the page of people needs to know apart from what React does: how many
 * a word may list, and what the list says of itself.
 */

/**
 * The most people a word lists. The workbench answers one page of them and
 * says how many matched; the list is not paged, since a word that finds more
 * than this is better made longer than read in pieces.
 */
export const MOST_FOUND = 50;

/** What the list found by a word says of itself: how many matched, and that some were left out when they were. */
export function peopleTally(total: number, shown: number, truncated: boolean): string {
  return truncated ? `共 ${total} 人，只列出前 ${shown} 个` : `共 ${total} 人，已是全部`;
}
