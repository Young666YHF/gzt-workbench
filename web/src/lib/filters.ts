/**
 * What a page may be filtered by, and how that is said to the server.
 *
 * A filter reaches the server in one of two ways: in the query string of a
 * read (the feed, the list of conversations) or in the body of a search,
 * beside the words. Either way only what the address takes is sent: a value
 * that is not one of the allowed ones, as a bookmark written by hand may
 * hold, is dropped here rather than refused there with a 400 on every read.
 */
import { dayOf, dayRange } from './board.ts';
import { queryString, type Params } from './hashState.ts';
import { SYNCED } from './channels.ts';

/** The switches of a list of messages; each is sent only when it is on. */
export type Flag = 'newOnly' | 'starred' | 'atMe' | 'toMe';

/**
 * Every filter of a list of messages, by the name the pages use (the spec's 7.1). `noNotices` leaves out the notices of
 * the system and the placeholders of messages taken back (2026-12-22): the calendar of the board counts what is
 * "received" so, and the address it leads to carries the switch. It is not one of the switches of the inbox's own row:
 * the page offers it only where the address already holds it.
 */
export type FeedFilters = {
  channel?: string;
  convType?: ConversationType;
  categoryId?: number;
  conversationId?: number;
  senderId?: number;
  with?: With;
  since?: number;
  until?: number;
  noNotices?: boolean;
} & Partial<Record<Flag, boolean>>;

/** What the list of conversations may be asked for. `state` picks the unread, the unmuted or the pinned ones. */
export type ConversationFilters = { channel?: string; type?: ConversationType; categoryId?: number; state?: State };

export const VIEWS = [
  { id: 'conversations', label: '会话' },
  { id: 'mail', label: '邮件' },
  { id: 'all', label: '全部' },
] as const;
export type View = (typeof VIEWS)[number]['id'];

export const FEED_FLAGS: { key: Flag; label: string }[] = [
  { key: 'newOnly', label: '新增' },
  { key: 'starred', label: '标星' },
  { key: 'atMe', label: '@我' },
  { key: 'toMe', label: '发给我' },
];

/** One choice of a select, as the page shows it and the address takes it. */
export type Choice<K extends string> = { value: K; label: string };
export type ConversationType = 'group' | 'single' | 'app' | 'other';
export type With = 'attach' | 'image' | 'link' | 'card' | 'transcript';
export type Time = 'year' | 'all';
export type State = 'unread' | 'unmuted' | 'pinned';

export const CONVERSATION_TYPES: Choice<ConversationType>[] = [
  { value: 'group', label: '群聊' },
  { value: 'single', label: '单聊' },
  { value: 'app', label: '应用通知' },
  { value: 'other', label: '其它' },
];
export const WITHS: Choice<With>[] = [
  { value: 'attach', label: '带附件' },
  { value: 'image', label: '图片' },
  { value: 'link', label: '链接' },
  { value: 'card', label: '卡片' },
  { value: 'transcript', label: '带转写' },
];
/** How far back a list is read: the last year, or all of it. The page turns this into `since`. */
export const TIMES: Choice<Time>[] = [
  { value: 'year', label: '近一年' },
  { value: 'all', label: '全部时间' },
];
export const STATES: Choice<State>[] = [
  { value: 'unread', label: '未读' },
  { value: 'unmuted', label: '没静音' },
  { value: 'pinned', label: '置顶' },
];

const MS_PER_DAY = 86_400_000;
/** A year, for "the last year": 365 days. */
export const YEAR_MS = 365 * MS_PER_DAY;

/** Whether `value` is one of the choices, told to the type checker as that one. */
const isOneOf = <K extends string>(value: unknown, choices: readonly Choice<K>[]): value is K => typeof value === 'string' && choices.some((one) => one.value === value);
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const moment = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** The channels a filter may name: the three the pages read, as the chips and the select of the search offer them. The address is read one way everywhere: a channel these pages cannot read by itself is not sent. */
const CHANNELS_KNOWN: Choice<string>[] = SYNCED.map((one) => ({ value: one.id, label: one.name }));

/** The filters of a list of messages with only what the address takes, in the order they are sent. */
function feedParams(filters: FeedFilters): Params {
  const out: Params = {};
  for (const { key } of FEED_FLAGS) if (filters[key] === true) out[key] = 1;
  if (filters.noNotices === true) out.noNotices = 1;
  if (isOneOf(filters.convType, CONVERSATION_TYPES)) out.convType = filters.convType;
  if (isOneOf(filters.with, WITHS)) out.with = filters.with;
  if (isOneOf(filters.channel, CHANNELS_KNOWN)) out.channel = filters.channel;
  if (positive(filters.categoryId)) out.categoryId = filters.categoryId;
  if (positive(filters.conversationId)) out.conversationId = filters.conversationId;
  if (positive(filters.senderId)) out.senderId = filters.senderId;
  if (moment(filters.since)) out.since = filters.since;
  if (moment(filters.until)) out.until = filters.until;
  return out;
}

/** How a page is cut: how many (the server's fifty unless asked), and from which cursor on. */
export type Cut = { limit?: number; cursor?: string | null };

const cut = (page: Cut): Params => {
  const out: Params = {};
  if (positive(page.limit)) out.limit = page.limit;
  if (typeof page.cursor === 'string' && page.cursor !== '') out.cursor = page.cursor;
  return out;
};

/** The address of a page of the feed, with the filters that narrow it. */
export function feedPath(filters: FeedFilters, page: Cut = {}): string {
  return `/api/feed${queryString({ ...feedParams(filters), ...cut(page) })}`;
}

/** The address of a page of the list of conversations. */
export function conversationsPath(filters: ConversationFilters, page: Cut = {}): string {
  const out: Params = {};
  if (isOneOf(filters.state, STATES)) out.state = filters.state;
  if (isOneOf(filters.type, CONVERSATION_TYPES)) out.type = filters.type;
  if (isOneOf(filters.channel, CHANNELS_KNOWN)) out.channel = filters.channel;
  if (positive(filters.categoryId)) out.categoryId = filters.categoryId;
  return `/api/conversations${queryString({ ...out, ...cut(page) })}`;
}

/** The body of a search: the words, and the filters beside them, and how the page is cut. */
export function searchBody(q: string, filters: FeedFilters, page: { sort?: 'time' | 'rank'; limit?: number; offset?: number } = {}): Record<string, unknown> {
  const words = q.trim();
  if (words === '') throw new RangeError('a search needs a word');
  const out: Record<string, unknown> = { q: words, ...feedParams(filters) };
  if (page.sort === 'rank') out.sort = 'rank';
  if (positive(page.limit)) out.limit = page.limit;
  if (moment(page.offset) && page.offset > 0) out.offset = page.offset;
  return out;
}

const ofHash = (hash: Record<string, string>) => ({
  flag: (name: Flag): boolean | undefined => (hash[name] === '1' ? true : undefined),
  id: (name: string): number | undefined => {
    const value = Number(hash[name]);
    return hash[name] !== undefined && positive(value) ? value : undefined;
  },
  moment: (name: string): number | undefined => {
    const value = Number(hash[name]);
    return hash[name] !== undefined && moment(value) ? value : undefined;
  },
  word: (name: string): string | undefined => hash[name],
});

/** What a view of the inbox was last asked for, read from its bookmark. Nothing that the view does not take comes back. */
export function fromHash(view: string, hash: Record<string, string>): FeedFilters | ConversationFilters {
  const read = ofHash(hash);
  // The value under `name` when it is one of the choices; nothing otherwise.
  const chosen = <K extends string>(name: string, choices: readonly Choice<K>[]): K | undefined => {
    const value = hash[name];
    return isOneOf(value, choices) ? value : undefined;
  };
  // Sets a filter only when there is one: a key that is there with nothing under it is not "nothing asked for".
  const put = <O extends object, K extends keyof O>(out: O, name: K, value: O[K] | undefined): void => {
    if (value !== undefined) out[name] = value;
  };
  if (view === 'all') {
    const out: FeedFilters = {};
    for (const { key } of FEED_FLAGS) put(out, key, read.flag(key));
    put(out, 'convType', chosen('convType', CONVERSATION_TYPES));
    put(out, 'with', chosen('with', WITHS));
    put(out, 'channel', chosen('channel', CHANNELS_KNOWN));
    put(out, 'categoryId', read.id('categoryId'));
    put(out, 'conversationId', read.id('conversationId'));
    put(out, 'senderId', read.id('senderId'));
    put(out, 'since', read.moment('since'));
    put(out, 'until', read.moment('until'));
    put(out, 'noNotices', hash.noNotices === '1' ? true : undefined);
    return out;
  }
  if (view === 'conversations') {
    const out: ConversationFilters = {};
    put(out, 'state', chosen('state', STATES));
    put(out, 'type', chosen('type', CONVERSATION_TYPES));
    put(out, 'channel', chosen('channel', CHANNELS_KNOWN));
    put(out, 'categoryId', read.id('categoryId'));
    return out;
  }
  return {};
}

/**
 * The one day the address of the inbox names (`day=YYYY-MM-DD`, 2026-12-22: the calendar of the board leads to it),
 * or null where it names none or not a real one. As everywhere here, a value the address does not take is dropped
 * rather than refused.
 */
export function dayOfHash(hash: Record<string, string>): string | null {
  const key = hash.day ?? '';
  // A day before 1970 is real, but its first moment is not a moment the address takes: it is dropped as a day that is not real is.
  return dayOf(key) === null || dayRange(key).since < 0 ? null : key;
}

/** A kind of conversation in words, as the pages write it; what is not one of them is written as it came. */
export function typeWord(type: string): string {
  return CONVERSATION_TYPES.find((one) => one.value === type)?.label ?? type;
}

/** The address of a page of the list of people. With a word, everyone whose name holds it (not paged: the workbench answers one page and says how many matched); the word is trimmed, and nothing is written for none. */
export function peoplePath({ q, limit, cursor }: { q?: string; limit?: number; cursor?: string | null } = {}): string {
  // Nothing of the word left after trimming is written as nothing (the query string leaves an empty value out).
  const word = q?.trim() ?? '';
  return `/api/people${queryString({ q: word, ...cut({ limit, cursor }) })}`;
}
