import { useEffect, useState } from 'react';

/**
 * From this window width on the inbox has its third column: the list, the
 * conversation, and what the owner chose for it. Below it, that is a sheet
 * opened from the conversation's title. (With the navigation at the left and
 * the list, a third column leaves the conversation too little before this.)
 */
export const THIRD_COLUMN = '(min-width: 1440px)';

/**
 * From this window width on (the landscape tablet's) the inbox has its list
 * beside the conversation, and a category's page has the conversations of the
 * category beside their messages. Below it each is shown one at a time.
 */
export const TWO_COLUMNS = '(min-width: 768px)';

/** Whether the window matches a media query now, kept up to date while the page that asks is on screen. */
export function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);

  useEffect(() => {
    const list = window.matchMedia(query);
    const changed = () => setMatches(list.matches);
    changed();
    list.addEventListener('change', changed);
    return () => list.removeEventListener('change', changed);
  }, [query]);

  return matches;
}
