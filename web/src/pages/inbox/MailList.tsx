import { Link, useLocation } from 'react-router';
import { formatWhen } from '../../lib/format.ts';
import { readHash, toHash } from '../../lib/hashState.ts';
import { mailParties } from '../../lib/mailbox.ts';
import { firstPageOutstanding } from '../../lib/pager.ts';
import type { MailLine } from '../../lib/types.ts';
import type { PagerState } from '../../lib/useApi.ts';
import { Icon } from '../../shell/Icon.tsx';
import { Avatar } from '../../shell/parts.tsx';
import { BlockError, EmptyLine, Loading } from '../../shell/States.tsx';
import { ListFoot } from './ConversationList.tsx';

/**
 * The list of mail, for the "邮件" view of the inbox: one line per mail, newest
 * first. A mail is one line however many folders hold a copy of it.
 *
 * A line shows the subject, who the mail is between, when, the beginning of
 * what it says (never more of it: the body is read where the mail is opened),
 * and what it carries. A mail that is still unread is marked, and heavier.
 */

/**
 * One mail in the list. It leads to the conversation, opened around this mail;
 * the list's own filters stay in the address, so that the way back finds the list as it was.
 */
export function MailLineRow({ line }: { line: MailLine }) {
  // The stream's own filters stay in the address, beside the message led to: the way back finds the stream as it was.
  const { hash } = useLocation();
  const now = Date.now();
  const { from, to } = mailParties(line);
  const unread = line.unread === 1;
  return (
    <Link to={`/c/${line.conversationId}${toHash({ ...readHash(hash), view: 'mail', around: line.id })}`} className="flex gap-3 px-4 py-2.5 hover:bg-active">
      <Avatar id={line.sender.id ?? 0} name={line.isSelf === 1 ? '我' : line.sender.name} className="mt-0.5 size-7 text-xs" />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className={`max-w-[42%] truncate text-sm ${unread ? 'font-medium text-ink' : 'text-muted'}`}>{from}</span>
          {/* Who it was sent to may be long, and is cut instead of widening the row. */}
          <span className="min-w-0 truncate text-xs text-muted">{to}</span>
          <span className="shrink-0 text-xs text-muted">{formatWhen(line.sentAt, now)}</span>
        </span>
        <span className={`mt-0.5 flex items-center gap-1.5 text-sm leading-5 ${unread ? 'font-medium text-ink' : ''}`}>
          {/* The mark of what has not been read: said in words to whoever cannot see it. */}
          {unread && (
            <span className="inline-flex shrink-0 items-center gap-1">
              <span aria-hidden="true" className="size-2 rounded-full bg-data" />
              <span className="sr-only">未读</span>
            </span>
          )}
          <span className="min-w-0 truncate">{line.subject === '' ? '（没有主题）' : line.subject}</span>
        </span>
        <span className="mt-0.5 line-clamp-2 text-sm leading-5 break-words text-muted">{line.preview === '' ? '（无正文）' : line.preview}</span>
        <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted">
          {line.attachments > 0 && (
            <span className="inline-flex items-center gap-1">
              <Icon name="file" className="size-3" />
              附件 {line.attachments} 个
            </span>
          )}
          {line.starred === 1 && <Icon name="star" className="size-3 fill-ink text-ink" />}
        </span>
      </span>
    </Link>
  );
}

/**
 * The list, page by page. `unread` is how many mails the whole mailbox holds as
 * unread, as the first page said; null when no page has come.
 */
export function MailList({ list, unread }: { list: PagerState<MailLine>; unread: number | null }) {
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
        <BlockError failure={list.failure ?? { kind: 'broken', title: '没读到邮件', detail: '' }} onRetry={list.reload} />
      </div>
    );
  }
  if (list.items.length === 0) {
    return (
      <div className="p-4">
        <EmptyLine>没有这样的邮件。</EmptyLine>
      </div>
    );
  }
  return (
    <>
      {unread !== null && unread > 0 && <p className="px-4 py-2 text-xs text-muted">邮箱里还有 {unread} 封未读。</p>}
      <ul className="divide-y divide-rule">
        {list.items.map((line) => (
          <li key={line.id}>
            <MailLineRow line={line} />
          </li>
        ))}
      </ul>
      <ListFoot list={list} noun="封" />
    </>
  );
}
