import { useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { formatSize, formatWhen } from '../../lib/format.ts';
import { readHash, toHash } from '../../lib/hashState.ts';
import { firstPageOutstanding } from '../../lib/pager.ts';
import { attachmentAction, previewOf } from '../../lib/messages.ts';
import { mailLead } from '../../lib/mailbox.ts';
import type { ConversationBrief, FeedItem, Message } from '../../lib/types.ts';
import type { PagerState } from '../../lib/useApi.ts';
import { Icon } from '../../shell/Icon.tsx';
import { Avatar, BrokenPicture, ChannelTag } from '../../shell/parts.tsx';
import { BlockError, EmptyLine, Loading } from '../../shell/States.tsx';
import { ListFoot } from './ConversationList.tsx';

/** A file as a line shows it: its name and its size, each on its own small chip. */
export function FileChips({ message }: { message: Message }) {
  const files = message.attachments.filter((one) => one.kind !== 'image');
  if (files.length === 0) return null;
  return (
    <span className="mt-1 flex flex-wrap gap-1.5">
      {files.slice(0, 3).map((one) => (
        <span key={one.id} className="inline-flex h-6 max-w-48 items-center gap-1 rounded-control bg-raised px-1.5 text-xs text-muted">
          <Icon name="file" className="size-3 shrink-0" />
          <span className="truncate">{one.filename === '' ? '文件' : one.filename}</span>
          {one.size > 0 && <span className="shrink-0">{formatSize(one.size)}</span>}
        </span>
      ))}
      {files.length > 3 && <span className="text-xs leading-6 text-muted">另有 {files.length - 3} 个</span>}
    </span>
  );
}

/**
 * A message in a list of messages from several conversations (the feed of
 * everything, what a person said, the messages of a category): who sent it
 * and where, the beginning of what it said, and when. It leads to the
 * conversation, opened around this message. `body` stands in for the words
 * when a page has more to say of them than the beginning. `where` says
 * whether the conversation's name is written (not under a heading that
 * already names it); `from` is the page the conversation is led from, which
 * its way back leads to. `sameSpeaker` is for a list in which every message
 * was sent by the same person (their own page): where each was said is
 * written in the place of the sender, whose name would be on every row.
 */
export function MessageLine({ message, conversation, body, where = true, from, sameSpeaker = false }: { message: Message; conversation: ConversationBrief; body?: ReactNode; where?: boolean; from?: string; sameSpeaker?: boolean }) {
  // The stream's own filters stay in the address, beside the message led to: the way back finds the stream as it was.
  const { hash } = useLocation();
  const now = Date.now();
  const sender = message.sender.name === '' ? '（没有名字）' : message.sender.name;
  const place = conversation.type === 'single' ? '和我的单聊' : conversation.title === '' ? '（没有名字的会话）' : conversation.title;
  // A mail leads with its subject, and what it says stands under it (a mail that says nothing says so). Its conversation is with its sender, whose name is already on the line.
  const mail = message.channel === 'mail' ? mailLead(message) : null;
  return (
    <Link to={`/c/${conversation.id}${toHash({ ...readHash(hash), around: message.id, from })}`} className="flex gap-3 px-4 py-2.5 hover:bg-active">
      <Avatar id={message.sender.id ?? 0} name={message.isSelf === 1 ? '我' : message.sender.name} className="mt-0.5 size-7 text-xs" />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          {/* A name may be long (a mail's sender is often "a name, and a department"): it is cut rather than widening the row, where a conversation's title stands in its place just the same. */}
          <span className={`${sameSpeaker ? 'min-w-0 truncate' : 'min-w-0 max-w-[60%] truncate'} text-sm font-medium`}>{sameSpeaker ? place : message.isSelf === 1 ? '我' : sender}</span>
          {/* Where it came from: messages of the two channels stand side by side in one stream. */}
          <ChannelTag channel={message.channel} />
          {!sameSpeaker && !mail && where && conversation.type !== 'single' && <span className="min-w-0 truncate text-xs text-muted">{conversation.title}</span>}
          <span className="ml-auto shrink-0 text-xs text-muted">{formatWhen(message.sentAt, now)}</span>
        </span>
        {mail && <span className="block text-sm font-medium leading-5 break-words">{mail.subject === '' ? '（没有主题）' : mail.subject}</span>}
        <span className={`mt-0.5 block text-sm leading-5 break-words ${message.isRevoked === 1 ? 'text-muted' : ''}`}>
          {body ?? <span className="line-clamp-3 whitespace-pre-line">{mail === null ? previewOf(message, { paragraphs: 3, fileNames: false }) : mail.said === '' ? '（无正文）' : mail.said}</span>}
        </span>
        <Picture message={message} />
        <FileChips message={message} />
      </span>
    </Link>
  );
}

/**
 * The picture of a message that is one, when the workbench shows it as a
 * picture (its kind, its name and its file agree): the original, loaded only
 * as it comes into view. One the browser cannot open says so; the row leads
 * to the conversation, where the download is.
 */
function Picture({ message }: { message: Message }) {
  const [broken, setBroken] = useState(false);
  const picture = message.attachments.find((one) => attachmentAction(one) === 'image');
  if (picture === undefined || message.isRevoked === 1) return null;
  if (broken) return <BrokenPicture className="mt-1.5" />;
  return (
    <img
      src={`/api/attach/${picture.id}`}
      alt=""
      loading="lazy"
      decoding="async"
      onError={() => setBroken(true)}
      className="mt-1.5 block h-24 w-auto max-w-full rounded-control bg-raised object-cover"
    />
  );
}

/** A page-by-page list of messages from several conversations. `from` is the page it stands on, which a conversation led to from here comes back to; `where` is left out where a heading names the conversation; `empty` is what is said when there is nothing in the list; `sameSpeaker` where every message has the same sender. */
export function FeedList({ list, from, where = true, empty = '没有这样的消息。', sameSpeaker = false }: { list: PagerState<FeedItem>; from?: string; where?: boolean; empty?: string; sameSpeaker?: boolean }) {
  if (firstPageOutstanding(list)) {
    return (
      <div className="p-2">
        <Loading rows={8} />
      </div>
    );
  }
  if (list.failed && list.items.length === 0) {
    return (
      <div className="p-4">
        <BlockError failure={list.failure ?? { kind: 'broken', title: '没读到消息', detail: '' }} onRetry={list.reload} />
      </div>
    );
  }
  if (list.items.length === 0) {
    return (
      <div className="p-4">
        <EmptyLine>{empty}</EmptyLine>
      </div>
    );
  }
  return (
    <>
      <ul className="divide-y divide-rule">
        {list.items.map((one) => (
          <li key={one.message.id}>
            <MessageLine message={one.message} conversation={one.conversation} where={where} from={from} sameSpeaker={sameSpeaker} />
          </li>
        ))}
      </ul>
      <ListFoot list={list} noun="条" />
    </>
  );
}
