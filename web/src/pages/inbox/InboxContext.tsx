import { createContext, useContext } from 'react';
import type { Conversation } from '../../lib/types.ts';

/**
 * What the pages of the inbox share: the list of conversations, and the ways
 * the other panes tell it what they did. A conversation that was taken as
 * read changes its own row; a change to what the owner chose for it reads
 * the first page again, since the list is in the owner's order.
 */
export type Inbox = {
  patch: (key: string, change: Partial<Conversation>) => void;
  reload: () => void;
  /**
   * The conversation open beside the lists changed a mail in it, as the pages read it: the conversation was taken as
   * read (`read`, by its number), or a mail in it was starred or unstarred (`star`). The list of mail shows both.
   */
  mailChanged: (change: MailChange) => void;
};

/** What the open conversation tells the inbox of a mail in it. */
export type MailChange = { read: number } | { star: { id: number; starred: number } };

export const InboxContext = createContext<Inbox | null>(null);

export const useInbox = (): Inbox | null => useContext(InboxContext);
