/**
 * What a message comes to in a line or a few, where a list shows the
 * beginning of it: under a conversation, in the feed of everything, in a
 * search. Of a message taken back nothing is said but that it was.
 */
import { formatDay } from './format.ts';
import type { Attachment, Conversation, FeedItem, Message } from './types.ts';

/** A message as a line reads it. Of an attachment only its kind and its name are needed (a list is told the name of the last message's file, and of nothing else of it). */
type Shown = Pick<Message, 'type' | 'text'> & Partial<Pick<Message, 'meta'>> & { attachments?: Array<{ kind?: string; filename?: string }> };

/** What the archive writes at the head of a line to name an attachment of a mixed message: "[图片: …]", "[文件: …]" and the like. */
const NAMED_ATTACHMENT = /^\[(?:图片|文件|语音|视频|链接|表情|合并转发|聊天记录|名片|位置|动画表情|视频通话|语音通话|会议|文档|表格|收藏|群待办|邮件|日程|会议纪要|微文档|收集表)[^\]]*\]$/;

/** The tags some bots write their alerts with, to colour a word. */
const FONT_TAG = /<\/?font\b[^>]*>/gi;

/** An address, as the archive writes one into a line around what the message is about. */
const ADDRESS = /^https?:\/\//i;

/** An address a browser may be followed to. */
const isWeb = (url: unknown): url is string => typeof url === 'string' && /^https?:\/\/\S+$/i.test(url);

/** An address wherever a line holds one: it ends at the next space. */
const ADDRESS_ANYWHERE = /https?:\/\/[^\s|]+/i;

/**
 * The words of a text: its first `paragraphs` paragraphs (one for a list
 * line), each on a line, with the addresses left out. A paragraph that only
 * names an attachment of a mixed message is not a paragraph of the message.
 */
const plain = (text: string, paragraphs: number, skipNamed: boolean): string[] => {
  const kept: string[] = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const said = line.trim();
    if (said === '' || (skipNamed && NAMED_ATTACHMENT.test(said))) continue;
    // The archive joins a title, a description and an address with " | ": the address is no part of the line.
    const words = said.split(' | ').map((piece) => piece.trim()).filter((piece) => piece !== '' && !ADDRESS.test(piece));
    if (words.length > 0) kept.push(words.join(' | '));
    if (kept.length === paragraphs) break;
  }
  return kept;
};

/**
 * The words of a message as its body shows them: its lines as they were
 * written, with their paragraphs. Left out are the lines that only name an
 * attachment of a mixed message (the attachment itself is shown) and the font
 * tags of some bots; a line that says more than that is a paragraph.
 */
export function bodyOf(message: Pick<Message, 'type' | 'text'>): string {
  const mixed = message.type === 'mixed';
  const kept: string[] = [];
  for (const line of String(message.text ?? '').split(/\r?\n/)) {
    if (mixed && NAMED_ATTACHMENT.test(line.trim())) continue;
    const said = line.replace(FONT_TAG, '');
    // A line that held nothing but a tag is not a paragraph.
    if (line.trim() !== '' && said.trim() === '') continue;
    kept.push(said);
  }
  return kept.join('\n');
}

/** A message as the addresses of the pages know it: its time and its number. */
export const keyOf = (message: Pick<Message, 'id' | 'sentAt'>): string => `${message.sentAt}.${message.id}`;

/**
 * What a link, a card or a meeting is shown as. `url` is where it leads: what
 * the archive took from it, or the first address in its text; null when that
 * is not an address a browser may follow. `title` is what it is called: what
 * the archive took, or the last thing its text says that is not an address (a
 * meeting names itself after its address and who started it). `desc` is what
 * it says of itself, when that is not its title said again or its address.
 */
export function linkOf(message: Pick<Message, 'type' | 'text'> & Partial<Pick<Message, 'meta'>>): { url: string | null; title: string; desc: string } {
  const meta = message.meta ?? {};
  const text = String(message.text ?? '');
  // The archive joins what it took of a link with " | ".
  const said = text
    .split(/\r?\n/)
    .flatMap((line) => line.split(' | '))
    .map((piece) => piece.trim())
    .filter((piece) => piece !== '' && !ADDRESS_ANYWHERE.test(piece));
  const url = isWeb(meta.url) ? meta.url : (ADDRESS_ANYWHERE.exec(text)?.[0] ?? null);
  const title = meta.title || said.at(-1) || '';
  const desc = meta.desc && meta.desc !== title && !isWeb(meta.desc) ? meta.desc : '';
  return { url, title, desc };
}

/** How one attachment is named in a line; without its file name where chips under the line name the files. */
const placeholder = (attachment: { kind?: string; filename?: string }, fileNames: boolean): string => {
  const kind = attachment.kind === undefined || attachment.kind === '' ? 'file' : attachment.kind;
  if (kind === 'image') return '[图片]';
  if (kind === 'video') return '[视频]';
  if (kind === 'voice') return '[语音]';
  return fileNames && attachment.filename ? `[文件] ${attachment.filename}` : '[文件]';
};

const LABELS: Record<string, string> = { forward: '[转发]', meeting: '[会议]', system: '[系统消息]' };

/** @param paragraphs how many paragraphs of the words may be said (one for a list line) @param fileNames whether a file that is on this computer is named in the line (false where chips under it name the files; a file that is not on this computer is named either way) */
export type Preview = { paragraphs?: number; fileNames?: boolean };

/**
 * What a message says, in up to `paragraphs` paragraphs (one by default) and
 * otherwise what it is. Nothing that only names an attachment is said twice.
 */
export function previewOf(message: Shown, { paragraphs = 1, fileNames = true }: Preview = {}): string {
  const { type } = message;
  const meta = message.meta ?? {};
  // A message taken back is a placeholder, whatever the archive still holds of it.
  if (type === 'revoked') return '[已撤回消息]';
  // A plain message is its words. One of which no words were kept says so, in a list as in its conversation (never an empty line).
  // A text that has words though the list leaves them out (a line that begins with an address) is said as it stands: it is no message without words.
  if (type === 'text' || type === '') {
    const kept = plain(message.text ?? '', paragraphs, false);
    if (kept.length > 0) return kept.join('\n');
    const first = String(message.text ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== '');
    return first === undefined ? WORDLESS : first;
  }
  switch (type) {
    case 'system':
    case 'other':
      return plain(message.text ?? '', paragraphs, false).join('\n') || LABELS[type] || `[${type}]`;
    case 'image':
      return '[图片]';
    case 'file': {
      const first = message.attachments?.[0];
      if (first !== undefined) return placeholder(first, fileNames);
      // A file of Quantum Secret Message: nothing of it is on this computer, but its name may be known, and then the line names it
      // wherever it stands: no chips are under such a file to name it instead.
      return typeof meta.filename === 'string' && meta.filename !== '' ? `[文件] ${meta.filename}` : '[文件]';
    }
    case 'mixed': {
      const said = plain(message.text ?? '', paragraphs, true);
      const named = (message.attachments ?? []).map((one) => placeholder(one, fileNames));
      return [...said, ...named].join(' ');
    }
    case 'link':
      return meta.title || meta.desc || plain(message.text ?? '', paragraphs, false).join('\n') || '[链接]';
    case 'card':
      return [meta.app, meta.title || meta.desc].filter(Boolean).join('：') || plain(message.text ?? '', 1, false).join('\n') || '[卡片]';
    case 'voice':
      return plain(message.text ?? '', paragraphs, false).join('\n') || '[语音]';
    case 'video':
      return '[视频]';
    case 'emoji':
      return meta.desc ? `[表情] ${meta.desc}` : '[表情]';
    default:
      return plain(message.text ?? '', paragraphs, false).join('\n') || LABELS[type] || `[${type}]`;
  }
}

/**
 * The line under a conversation's title: its last message, said by whoever
 * sent it in a group. A file is named by the name the list was told of it
 * (`filename`). A mixed message of attachments and no words says nothing here
 * when no file of it is named (the list is told none of its attachments): then
 * the row has no second line, and who sent it is not said alone.
 */
export function lineOf(conversation: Pick<Conversation, 'type' | 'lastMessage'>): string {
  const last = conversation.lastMessage;
  if (last === null) return '';
  const file = last.filename ? [{ filename: last.filename }] : [];
  const said = previewOf({ type: last.type, text: last.text, attachments: file });
  if (conversation.type !== 'group' || said === '') return said;
  if (last.isSelf === 1) return `我：${said}`;
  return last.senderName === '' ? said : `${last.senderName}：${said}`;
}

/** How many messages one conversation keeps on the page: a conversation of thirty thousand is read a page at a time, and the page does not grow without end. */
export const MOST_ON_PAGE = 500;

/** From this many characters, its own and those of the message it quotes, a message is cut on a phone, with a way to read it whole. */
export const LONG_TEXT = 400;

/** The kinds of message whose text is only a name for what they carry ("[图片: …]"): what they carry is shown instead. */
export const WITHOUT_WORDS = new Set(['image', 'file', 'video', 'emoji']);

/**
 * Whether the words of a message are shown under what it carries. A
 * picture, a file or a film is shown for itself, and its text is only a name
 * for what it is ("[图片: …]"). One of Quantum Secret Message carries
 * nothing here, and then its text is all there is to show. A sticker is
 * never its words.
 */
export function wordsShown(message: Pick<Message, 'type'> & { attachments?: ReadonlyArray<unknown> }): boolean {
  if (message.type === 'emoji') return false;
  return !WITHOUT_WORDS.has(message.type) || (message.attachments?.length ?? 0) === 0;
}

/** The kinds of message shown as a block that leads somewhere. */
export const LEADING_BLOCKS = new Set(['link', 'card', 'meeting']);

/** What is said of a message of which no words were kept, in the place of its words: never an empty bubble. */
export const WORDLESS = '（没有文字）';

/**
 * The words the body of a message shows, and whether they stand in for
 * something. Its own words, where it has them and nothing is shown for it
 * instead (what it carries, or the block of a link, a card or a meeting).
 * What carries nothing says what it is, as a list line says it. A message of
 * which no words were kept says so: the archive of Quantum Secret Message
 * has hundreds that its backfill brought without their words, and the
 * archive of WeCom a few. A voice message and a sticker have lines of their
 * own in the body, and are given none here.
 */
export function bodyWords(message: Shown): { words: string; standsIn: boolean } {
  if (!wordsShown(message) || LEADING_BLOCKS.has(message.type)) return { words: '', standsIn: false };
  const said = bodyOf(message);
  // Words that are only spaces and line breaks are none.
  if (said.trim() !== '') return { words: said, standsIn: false };
  if (WITHOUT_WORDS.has(message.type) && message.type !== 'emoji') return { words: previewOf(message), standsIn: true };
  if (message.type === 'voice') return { words: '', standsIn: false };
  return { words: WORDLESS, standsIn: true };
}

/** Whether a message is cut on a phone: a long one whose words are shown as words (not one whose picture, file or link is shown for it). */
export function cutOnPhone(message: Pick<Message, 'type' | 'text' | 'quote'>): boolean {
  return !WITHOUT_WORDS.has(message.type) && !LEADING_BLOCKS.has(message.type) && message.text.length + (message.quote?.text.length ?? 0) > LONG_TEXT;
}

export type Row = { kind: 'message'; message: Message } | { kind: 'first-new' };
export type Day = { key: string; label: string; rows: Row[] };

const pad = (n: number) => String(n).padStart(2, '0');

/** Whether `a` comes after `b` in a conversation: by its time, and by its number when two share one. */
const after = (a: { id: number; sentAt: number }, b: { id: number; sentAt: number }): boolean => a.sentAt > b.sentAt || (a.sentAt === b.sentAt && a.id > b.id);

/**
 * The messages of a conversation, from old to new, in the days they were
 * sent in. Where the owner stopped reading is marked before the first
 * message that is new (`firstNew`): when that one is newer than anything on
 * the page the mark is at the end, and when it is older than everything
 * there is no mark, as nothing on the page was left unread.
 */
export function groupMessages(items: Message[], { firstNew, now }: { firstNew: { id: number; sentAt?: number } | null; now: number }): Day[] {
  const days: Day[] = [];
  // Where the first new one is, by the time the page was told of it; by the last message's when it was not told.
  const told = firstNew === null ? 0 : (Number.isSafeInteger(firstNew.sentAt) ? firstNew.sentAt : 0) || items.at(-1)?.sentAt || 0;
  const mark: { id: number; sentAt: number } | null = firstNew === null ? null : { id: firstNew.id, sentAt: told };
  let marked = mark === null;
  for (const message of items) {
    const date = new Date(message.sentAt);
    const key = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    let day = days.at(-1);
    if (day === undefined || day.key !== key) {
      day = { key, label: formatDay(message.sentAt, now), rows: [] };
      days.push(day);
    }
    if (mark !== null && mark.id === message.id) {
      day.rows.push({ kind: 'first-new' });
      marked = true;
    }
    day.rows.push({ kind: 'message', message });
  }
  // Still to be marked: the first new one is newer than everything on the page.
  const last = items.at(-1);
  if (!marked && mark !== null && last !== undefined && after(mark, last)) days.at(-1)!.rows.push({ kind: 'first-new' });
  return days;
}

/** The newest `most` of the messages, and how many older ones went. */
export function capMessages(items: Message[], most = MOST_ON_PAGE): { items: Message[]; dropped: number } {
  if (items.length <= most) return { items, dropped: 0 };
  return { items: items.slice(items.length - most), dropped: items.length - most };
}

/** A page of a conversation's messages, and where the pages before and after it begin. */
export type MessagesPage = { items: Message[]; more: { before: string | null; after: string | null } };

/** What the page held before a page came, and where the pages beside it begin. */
export type Held = { items: Message[]; more: { before: string | null; after: string | null } };

/**
 * What the page holds once a page came: the first one as it is (also when it
 * is the first page again); an older one above what was there; a newer one
 * below. A message already on the page is not put there twice, and the page
 * keeps to its size. Where the pages beside it begin comes from the page that
 * says: the workbench says nothing of the page before a newer one, or of the
 * page after an older one, so what was known of those stays.
 */
export function mergeMessages(was: Held, page: MessagesPage, where: 'first' | 'older' | 'newer', most = MOST_ON_PAGE): { items: Message[]; more: Held['more']; dropped: number } {
  if (where === 'first') return { ...capMessages(page.items, most), more: page.more, dropped: 0 };
  const seen = new Set(was.items.map((one) => one.id));
  const fresh = page.items.filter((one) => !seen.has(one.id));
  // A page the workbench sends lies wholly before or after what the page holds (it is cut by a key of the messages it bounds), so the two are only put side by side.
  const joined = where === 'older' ? [...fresh, ...was.items] : [...was.items, ...fresh];
  return {
    ...capMessages(joined, most),
    more: { before: where === 'older' ? page.more.before : was.more.before, after: where === 'newer' ? page.more.after : was.more.after },
  };
}

/** Where the page stood before a page of messages was asked for: whether it is to follow what comes in, on which side the page is to come, how tall the page was, how far it was scrolled, and the row that was under the eye (by its number, and how far it was from the top of what is shown). */
export type WhereItStood = { follow: boolean; side: 'above' | 'below'; height: number; scrollTop: number; eye: { id: string; from: number } | null };

/** Where the page stands once the page of messages came: how far it is scrolled, how tall, how much of it is shown, where the row that was under the eye is now, and whether it is at its bottom. */
export type WhereItIs = { eye: number | null; scrollHeight: number; scrollTop: number; clientHeight: number; atBottom: boolean };

/**
 * How far the page is from the top of what is on it after a page of messages
 * came. When it stood at the bottom to follow what came in, and still does,
 * it stands at the bottom of what there is now (if the owner moved away from
 * the bottom meanwhile, it is kept as any other page is). Otherwise the row
 * that was under the eye stays under it, wherever the page or anything else
 * moved it (a page from above; rows that left the top of a full page when one
 * came from below; a picture that finished loading above), and whatever the
 * owner scrolled meanwhile stays scrolled. The browser's own pulling-back of
 * a box that stood past the end of what is on it now is not the owner's
 * scrolling, and is not kept. Without such a row, a page that came above
 * moves the page down by how much was added, and one from below by nothing.
 */
export function placeAfterPage(was: WhereItStood, now: WhereItIs): number {
  if (was.follow && now.atBottom) return now.scrollHeight;
  if (was.eye !== null && now.eye !== null) {
    const pulled = Math.max(0, was.scrollTop - (now.scrollHeight - now.clientHeight));
    return now.scrollTop + (now.eye - was.eye.from) + (now.scrollTop - was.scrollTop + pulled);
  }
  return was.side === 'above' ? now.scrollTop + (now.scrollHeight - was.height) : now.scrollTop;
}

/**
 * Whether the owner was at the bottom of the page as a page of messages
 * came. A page that came from below stands under the owner's feet: by the
 * time it is on the page the bottom is further away by exactly its height,
 * and the owner is taken to have been at the bottom when it is no further
 * than that (if the owner moved away from the bottom meanwhile, by more
 * than `near`, that is kept). A page from above moves the bottom not at
 * all, and the bottom is measured as it is.
 */
export function wasAtBottom(was: WhereItStood, now: WhereItIs, near: number): boolean {
  const added = was.side === 'below' ? Math.max(0, now.scrollHeight - was.height) : 0;
  return now.scrollHeight - now.scrollTop - now.clientHeight <= near + added;
}

/** The kinds a browser shows by itself, with the content type the workbench sends them under. */
const SHOWN_IMAGES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
const SHOWN_OPEN = new Set(['pdf', 'txt', 'mp3']);

/** The box the page gives a picture or a film: no wider, no taller. */
export const MEDIA_BOX = { width: 288, height: 320 };

/**
 * The size a picture of `width` by `height` pixels is shown at: its own shape,
 * as large as the box of the page allows, and no larger than itself. Null
 * when the archive kept no size that can be used: the picture is left to say
 * its own. The size is written on the picture as its box, so that the page
 * does not move when it arrives, and so that the bubble of a message holds
 * no more room than the picture needs.
 */
export function shownSize(width: number, height: number, box: { width: number; height: number } = MEDIA_BOX): { width: number; height: number } | null {
  if (!(Number.isFinite(width) && Number.isFinite(height)) || width <= 0 || height <= 0) return null;
  const scale = Math.min(1, box.width / width, box.height / height);
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

/** What may be done with an attachment: nothing when its file is not on this computer. */
export function attachmentAction(attachment: Pick<Attachment, 'kind' | 'ext' | 'hasFile'>): 'image' | 'video' | 'open' | 'download' | 'none' {
  if (!attachment.hasFile) return 'none';
  const ext = attachment.ext.toLowerCase();
  if (attachment.kind === 'image' && SHOWN_IMAGES.has(ext)) return 'image';
  if (attachment.kind === 'video' && ext === 'mp4') return 'video';
  if (SHOWN_OPEN.has(ext)) return 'open';
  return 'download';
}

/** Why a conversation might be taken as read just now. `open`: it was opened; `arrived`: the stream says messages came to it; `shown`: the page came back in front. */
export type ReadReason = 'open' | 'arrived' | 'shown';

/**
 * Whether to take the conversation as read now. Only while the page is in
 * front: what came while the owner was elsewhere is what "new" is for. On
 * new messages, and on coming back, only from the bottom of the page: what
 * is being read further up is not to jump away under the eye.
 */
export function markReadNow(reason: ReadReason, where: { visible: boolean; nearBottom: boolean }): boolean {
  if (!where.visible) return false;
  return reason === 'open' || where.nearBottom;
}

/** A file of a message with the message it is of, as a list of a conversation's files shows one. */
export type AttachmentRow = { message: Message; attachment: Attachment };

/**
 * The files of a page of messages, one under another in the order the page
 * was read (its newest message first) and in the order each message carries
 * them. A message without a file is not on the list.
 */
export function attachmentRows(items: FeedItem[]): AttachmentRow[] {
  return items.flatMap((one) => one.message.attachments.map((attachment) => ({ message: one.message, attachment })));
}
