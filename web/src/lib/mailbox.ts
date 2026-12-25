/**
 * The list of mail (the "邮件" view of the inbox) and what the pages say of one
 * mail: how the list is asked for, who a mail is between, and the two ways a
 * mail is read — its words, which is how it begins, and its page, which the
 * owner may switch to.
 */
import { apiGet } from './api.ts';
import { queryString, type Params } from './hashState.ts';
import type { MailAddress, MailLine, Message } from './types.ts';

/** What narrows the list of mail. `unread` and `starred` are sent only when they are on. */
export type MailboxFilters = { unread?: boolean; starred?: boolean; with?: 'attach'; since?: number; until?: number };

const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const moment = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** The address of a page of the list of mail, with the filters that narrow it. Only what the address takes is sent. */
export function mailboxPath(filters: MailboxFilters, page: { limit?: number; cursor?: string | null } = {}): string {
  const out: Params = {};
  if (filters.unread === true) out.unread = 1;
  if (filters.starred === true) out.starred = 1;
  if (filters.with === 'attach') out.with = 'attach';
  if (moment(filters.since)) out.since = filters.since;
  if (moment(filters.until)) out.until = filters.until;
  if (positive(page.limit)) out.limit = page.limit;
  if (typeof page.cursor === 'string' && page.cursor !== '') out.cursor = page.cursor;
  return `/api/mail${queryString(out)}`;
}

/** What the list of mail was last asked for, read from its bookmark. Nothing that the list does not take comes back. */
export function mailboxOfHash(hash: Record<string, string>): MailboxFilters {
  return {
    ...(hash.unread === '1' ? { unread: true } : {}),
    ...(hash.starred === '1' ? { starred: true } : {}),
    ...(hash.attach === '1' ? { with: 'attach' as const } : {}),
  };
}

/** An address as a line writes who it is: the name when there is one, else the part before the @. */
const named = (one: MailAddress): string => (one.name !== '' ? one.name : (one.address.split('@')[0] || one.address));

/** How many recipients a line names before it says how many there are. */
const MOST_NAMED = 3;

/**
 * Who a mail is between, as the list writes it: who sent it ("我" for the
 * owner's own), and who it was sent to — a few by name, then how many, and how
 * many were copied. A mail with no recipients that the workbench knows of says
 * nothing of them.
 */
export function mailParties(line: Pick<MailLine, 'isSelf' | 'sender' | 'to' | 'cc'>): { from: string; to: string } {
  const from = line.isSelf === 1 ? '我' : line.sender.name === '' ? '（没有名字）' : line.sender.name;
  // An address that is nothing is nobody.
  const names = line.to.filter((one) => one.name !== '' || one.address !== '').map(named);
  let to = '';
  if (names.length > 0) to = `发给 ${names.slice(0, MOST_NAMED).join('、')}${names.length > MOST_NAMED ? ` 等 ${names.length} 人` : ''}`;
  if (line.cc.length > 0) to += `${to === '' ? '' : '，'}抄送 ${line.cc.length} 人`;
  return { from, to };
}

/**
 * The words of a mail as its body shows them. A mail that says nothing keeps
 * its subject where its words would be: that is not a body, and none is shown.
 */
export function mailWords(message: Pick<Message, 'text'> & Partial<Pick<Message, 'meta'>>): string {
  const subject = message.meta?.subject ?? '';
  return subject !== '' && message.text === subject ? '' : message.text;
}

/**
 * Whether a mail as a page holds it says nothing it can show. That is so of a mail that says nothing — and of a mail
 * the workbench holds only the head of yet, which looks the same until a later round brings its body. A page that is
 * told mail came reads such a mail again, where it stands.
 */
export function mailWithoutWords(message: Pick<Message, 'channel' | 'text'> & Partial<Pick<Message, 'meta'>>): boolean {
  return message.channel === 'mail' && mailWords(message) === '';
}

/**
 * Whether an event may have brought something for the list of mail. One that names a channel says whose it is: only the
 * mail's own did. One that names none — the stream's coming back, which hands on an empty answer — may have brought
 * anything, mail included. What is not an answer at all names nothing.
 */
export function cameToTheMail(data: unknown): boolean {
  if (typeof data !== 'object' || data === null) return false;
  const channel = (data as { channel?: unknown }).channel;
  return channel === undefined || channel === 'mail';
}

/** Of two reasons to read the list of mail again, the one that stands: mail that came over a change of what is read, and either over none. */
export function strongerOf(kept: '' | 'new' | 'read', came: '' | 'new' | 'read'): '' | 'new' | 'read' {
  if (kept === 'new' || came === 'new') return 'new';
  if (kept === 'read' || came === 'read') return 'read';
  return '';
}

/** What stays pending after a debounced refresh: a scrolled mail list has not reloaded; another view's reload is not mail's. */
export function mailPendingAfterReread(view: string, nearTop: boolean, came: '' | 'new' | 'read', kept: '' | 'new' | 'read'): '' | 'new' | 'read' {
  if (view === 'mail' && nearTop) return '';
  return strongerOf(kept, came);
}

/**
 * Reads one mail again, as the address of a message answers: the message itself under `message`, beside its
 * conversation. Only the message is given back: put on the row of the mail, it takes the place of what the page held.
 */
export async function readMailAgain(id: number): Promise<Message> {
  const answer = await apiGet<{ message: Message }>(`/api/messages/${id}`);
  return answer.message;
}

/** How many paragraphs of what a mail says a line of a list shows under its subject. */
const MOST_PARAGRAPHS = 3;

/**
 * How a line of a list leads with a mail: its subject, and the first paragraphs
 * of what it says — nothing, for a mail that says nothing.
 */
export function mailLead(message: Pick<Message, 'text'> & Partial<Pick<Message, 'meta'>>): { subject: string; said: string } {
  const said = mailWords(message)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .slice(0, MOST_PARAGRAPHS)
    .join('\n');
  return { subject: message.meta?.subject ?? '', said };
}

/** How many outside pictures a mail has. They are fetched only when the owner asks for them. */
export function outsideOf(message: Partial<Pick<Message, 'meta'>>): number {
  const kept = message.meta?.externalImages;
  return Array.isArray(kept) ? kept.length : 0;
}

/**
 * How the lines of the list of mail change once the owner has read a conversation of mail here: from then on no mail
 * of it is unread for the owner, so every line of the conversation that was unread is read. By the key the list knows
 * a line, among the lines the list holds; a mail of the conversation on a page the list has not read is as it is
 * when that page comes.
 */
export function readInList(lines: MailLine[], conversationId: number): [key: string, change: Partial<MailLine>][] {
  return lines.filter((line) => line.conversationId === conversationId && line.unread === 1).map((line) => [String(line.id), { unread: 0 }]);
}

/** The address of the page of one mail, as the frame that shows it is pointed at it: with its outside pictures only when the owner asked for them. */
export const mailSrc = (id: number, outside: boolean): string => `/api/mail/${id}/html${outside ? '?external=1' : ''}`;

/** How one mail can be read: by its words, always; and by its page when it has one. */
export function mailReading(message: Pick<Message, 'type'> & Partial<Pick<Message, 'meta'>>): { page: boolean; outside: number } {
  return { page: message.type === 'rich', outside: outsideOf(message) };
}
