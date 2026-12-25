/**
 * What the read APIs answer, field by field, as `src/server/read/view.js`
 * and its neighbours give it. Nothing of a message that the page may not
 * know is here, because the server does not send it: where a file is on
 * this computer, the key it is known by in its channel.
 */
import type { ChannelStatus } from './system.ts';

export type Attachment = {
  id: number;
  kind: string;
  filename: string;
  /** The extension in small letters; '' for a name without one. */
  ext: string;
  size: number;
  width: number;
  height: number;
  /** Whether the file is on this computer, in a folder the address of attachments may send it from. */
  hasFile: boolean;
  /** A picture a mail put in its page: shown there when the page is shown, and as a picture of its own otherwise. */
  inline: number;
};

/** Who a mail was sent to, as the list of mail is told: a name (often none) and the address. */
export type MailAddress = { name: string; address: string };

/** A line of the list of mail (the "邮件" view): one mail, however many folders hold a copy of it. It carries the subject and a short beginning of what the mail says, never its body. */
export type MailLine = {
  id: number;
  conversationId: number;
  conversationTitle: string;
  conversationType: string;
  sentAt: number;
  isSelf: number;
  sender: { id: number | null; name: string; isSelf: number };
  starred: number;
  subject: string;
  /** The beginning of what it says; '' for a mail that says nothing. */
  preview: string;
  to: MailAddress[];
  cc: MailAddress[];
  /** Unread for the owner: the server has not marked it as seen, and the owner has not read its conversation here since it came. */
  unread: number;
  attachments: number;
  /** It has a page of its own, which the conversation offers to show. */
  html: number;
};

/** A page of the list of mail. `unread` is how many mails the whole mailbox holds as unread. */
export type MailboxPage = Page<MailLine> & { unread: number };

/** What a link, a card, a voice or a video holds beyond its text; an image carries the text read off it. A file of Quantum Secret Message carries its name: nothing of the file itself is on this computer. Of a mail: its subject, and the outside pictures its page holds, which are shown only when the owner asks. */
export type Meta = {
  title?: string;
  desc?: string;
  url?: string;
  app?: string;
  source?: string;
  duration?: number;
  width?: number;
  height?: number;
  ocr?: string;
  filename?: string;
  subject?: string;
  externalImages?: string[];
};

export type Message = {
  id: number;
  channel: string;
  conversationId: number;
  sentAt: number;
  type: string;
  text: string;
  sender: { id: number | null; name: string; isSelf: number };
  atMe: number;
  isSelf: number;
  isRevoked: number;
  starred: number;
  /** Of a mail: its original, as the server keeps it, is on this computer and may be downloaded. */
  original: number;
  meta: Meta;
  quote: { senderName: string; sentAt: number; text: string } | null;
  attachments: Attachment[];
};

/** The name of the file the message is, when it is one and the name is known; '' otherwise. */
export type LastMessage = { id: number; type: string; text: string; senderName: string; sentAt: number; isSelf: number; isRevoked: number; filename?: string };

export type Conversation = {
  id: number;
  channel: string;
  type: string;
  title: string;
  pinned: number;
  muted: number;
  categoryId: number | null;
  lastMsgAt: number;
  lastReadAt: number;
  /** As far as one conversation is shown to have; the page says "more" beyond it. */
  newCount: number;
  lastMessage: LastMessage | null;
};

/** Where the owner stopped reading: the first message that came after. */
export type FirstNew = { id: number; sentAt: number };

export type ConversationDetail = { conversation: Conversation; messageCount: number; attachmentCount: number; firstNew: FirstNew | null };

/** A page of a list: what it holds, and where the next one begins (null at the end). */
export type Page<T> = { items: T[]; next: string | null };

/** A message with the conversation it is in, as a list of messages from several conversations shows it. */
export type ConversationBrief = { id: number; channel: string; type: string; title: string };
export type FeedItem = { message: Message; conversation: ConversationBrief };

/** A page of one conversation's messages, from old to new, and where the pages before and after it begin. */
export type MessagesPage = { conversation: Conversation; items: Message[]; more: { before: string | null; after: string | null } };

export type Category = { id: number; name: string; color: string; builtin: number; conversations: number };
export type CategoryDetail = { category: Category; conversations: Page<Conversation> };

export type Person = {
  id: number;
  channel: string;
  name: string;
  dept: string;
  /** The single chat with the owner, when there is one. */
  conversationId: number | null;
  newCount: number;
  lastMsgAt: number;
  pinned: number | null;
  muted: number | null;
};
export type PersonDetail = { person: { id: number; channel: string; name: string; dept: string }; conversation: Conversation | null };

/** A page of the list of people. With a word it is not paged (`next` is null): `total` is how many matched, and `truncated` says whether any was left out. */
export type PeopleAnswer = Page<Person> & { total: number; truncated: boolean };

/** What is new in each channel, for the home page. `conversations` counts those that are not muted; `count` is the messages in them; `mutedCount` the messages in the muted ones. */
export type Overview = {
  generatedAt: number;
  channels: ChannelStatus[];
  newCounts: { channel: string; conversations: number; count: number; mutedCount: number }[];
};

export type SearchItem = { message: Message; conversation: ConversationBrief; hits: string[] };
/** `total` is how many matches were looked through (two hundred at the most); `truncated` says whether there were more. */
export type SearchAnswer = { items: SearchItem[]; total: number; truncated: boolean };
