import { useId, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { countUnit, formatWhen } from '../../lib/format.ts';
import { feedPath, typeWord } from '../../lib/filters.ts';
import { readHash, toHash } from '../../lib/hashState.ts';
import { attachmentAction, attachmentRows } from '../../lib/messages.ts';
import { firstPageOutstanding } from '../../lib/pager.ts';
import { useApi, usePager } from '../../lib/useApi.ts';
import type { Attachment, Category, FeedItem, Message } from '../../lib/types.ts';
import { Lightbox } from '../../shell/Dialog.tsx';
import { BrokenPicture, ChannelMark, Switch } from '../../shell/parts.tsx';
import { BlockError, EmptyLine, Loading, Said } from '../../shell/States.tsx';
import { ListFoot } from '../inbox/ConversationList.tsx';
import { AttachmentCard } from './AttachmentCard.tsx';
import { useChoice } from './useChoice.ts';

/**
 * What the owner chose for a conversation, and the files of it in one
 * place. It stands in the third column of the inbox where there is one, and
 * in a sheet elsewhere; it is the same here and there. The three choices save
 * themselves as they are made, and the list of conversations is read again
 * in its new order. The workbench is read-only: the sentence at the end says
 * so, where a messenger would have its box for writing.
 */

/** How many messages with files one page of the list holds. */
const FILES_PAGE = 20;

const NO_CHOICE = { kind: 'broken', title: '没读到', detail: '' } as const;

export function ConversationInfo({ id }: { id: number }) {
  const { hash } = useLocation();
  const categories = useApi<Category[]>('/api/categories');
  const files = usePager<FeedItem>(feedPath({ conversationId: id, with: 'attach' }), (one) => String(one.message.id), FILES_PAGE);
  const { detail, conversation, busy, notice, save } = useChoice(id);
  const filesHeading = useId();
  const toMessage = (messageId: number): string => `/c/${id}${toHash({ ...readHash(hash), around: messageId })}`;

  return (
    <div>
      <div className="px-4 pt-4">
        {conversation === null ? (
          detail.failed ? <BlockError failure={detail.failure ?? NO_CHOICE} onRetry={detail.reload} /> : <Loading rows={2} />
        ) : (
          <>
            <p className="flex items-start gap-2 text-base leading-6 font-medium break-words">
              <ChannelMark channel={conversation.channel} className="mt-1.5" />
              <span>{conversation.title === '' ? '（没有名字的会话）' : conversation.title}</span>
            </p>
            {detail.data !== null && (
              <p className="mt-1 text-xs text-muted">
                {typeWord(conversation.type)} · {countUnit(detail.data.messageCount, '条')}消息 · {countUnit(detail.data.attachmentCount, '个')}附件
              </p>
            )}
          </>
        )}
      </div>

      {conversation !== null && (
        <div className="mt-3 px-4">
          <Switch on={conversation.pinned === 1} busy={busy} onChange={(on) => void save({ pinned: on ? 1 : 0 })}>
            置顶
          </Switch>
          <Switch on={conversation.muted === 1} busy={busy} onChange={(on) => void save({ muted: on ? 1 : 0 })}>
            静音
          </Switch>
          <label className="flex h-11 items-center justify-between gap-3 text-sm md:h-9">
            <span>分类</span>
            <select
              value={conversation.categoryId === null ? '' : String(conversation.categoryId)}
              aria-disabled={busy || undefined}
              aria-busy={busy || undefined}
              onChange={(event) => void save({ categoryId: event.target.value === '' ? null : Number(event.target.value) })}
              className="h-11 min-w-0 max-w-40 rounded-control border border-control bg-surface pr-6 pl-2 text-sm text-ink aria-disabled:text-muted md:h-8"
            >
              <option value="">无</option>
              {(categories.data ?? []).map((one) => (
                <option key={one.id} value={String(one.id)}>
                  {one.name}
                </option>
              ))}
            </select>
          </label>
          {categories.failed && categories.data === null && <BlockError failure={categories.failure ?? NO_CHOICE} onRetry={categories.reload} />}
          {notice !== '' && <Said>{notice}</Said>}
        </div>
      )}

      <section aria-labelledby={filesHeading} className="mt-4 border-t border-border pt-1">
        <h3 id={filesHeading} className="px-4 pt-2 pb-1 text-sm font-medium">
          附件
        </h3>
        {firstPageOutstanding(files) ? (
          <div className="px-4 pt-1">
            <Loading rows={3} />
          </div>
        ) : files.failed && files.items.length === 0 ? (
          <div className="px-4 pt-1">
            <BlockError failure={files.failure ?? NO_CHOICE} onRetry={files.reload} />
          </div>
        ) : files.items.length === 0 ? (
          <div className="px-4 pt-1">
            <EmptyLine>这个会话里没有附件。</EmptyLine>
          </div>
        ) : (
          <>
            <ul className="divide-y divide-rule">
              {attachmentRows(files.items).map(({ message, attachment }) => (
                <FileRow key={attachment.id} message={message} attachment={attachment} to={toMessage(message.id)} />
              ))}
            </ul>
            <ListFoot list={files} noun="条消息" />
          </>
        )}
      </section>

      <p className="px-4 pt-1 pb-4 text-xs text-muted">工作台只读，不在这里发消息。</p>
    </div>
  );
}

/** One file of the conversation: who sent it and when (the way to it in the conversation), and what may be done with it, as in the message itself. A picture the browser cannot open says so here too, and is offered as a download. */
function FileRow({ message, attachment, to }: { message: Message; attachment: Attachment; to: string }) {
  const opener = useRef<HTMLButtonElement>(null);
  const [whole, setWhole] = useState(false);
  const [broken, setBroken] = useState(false);
  const src = `/api/attach/${attachment.id}`;
  const name = attachment.filename === '' ? '图片' : attachment.filename;
  return (
    <li className="px-4 py-2.5">
      <p className="mb-1 flex items-baseline gap-2 text-xs text-muted">
        <span className="min-w-0 truncate">{message.isSelf === 1 ? '我' : message.sender.name === '' ? '（没有名字）' : message.sender.name}</span>
        {/* The time is the way to this file's message: on a phone the link is forty-four high and wide, without making the line taller (the room goes up into what the lines leave each other). */}
        <Link to={to} className="-my-3 ml-auto inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center underline-offset-4 hover:text-ink hover:underline">
          {formatWhen(message.sentAt, Date.now())}
        </Link>
      </p>
      {attachmentAction(attachment) === 'image' ? (
        broken ? (
          <BrokenPicture download={`${src}?download=1`} />
        ) : (
          <>
            // Forty-four wide under a finger on a phone, be the picture ever so narrow.
            <button ref={opener} type="button" onClick={() => setWhole(true)} aria-label={`查看图片：${name}`} className="flex min-w-11 max-w-full items-center justify-center rounded-control md:min-w-0">
              <img src={src} alt={name} loading="lazy" decoding="async" onError={() => setBroken(true)} className="h-20 w-auto max-w-full rounded-control bg-raised object-cover" />
            </button>
            {whole && <Lightbox src={src} alt={name} onClose={() => setWhole(false)} closeTo={opener} />}
          </>
        )
      ) : (
        <AttachmentCard attachment={attachment} mayOpenHere={message.channel !== 'mail'} />
      )}
    </li>
  );
}
