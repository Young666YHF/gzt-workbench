import { useRef, useState, type MouseEvent } from 'react';
import { formatClock, formatDateTime } from '../../lib/format.ts';
import { attachmentAction, bodyOf, bodyWords, cutOnPhone, LEADING_BLOCKS, linkOf, MEDIA_BOX, shownSize, wordsShown } from '../../lib/messages.ts';
import type { Attachment, Message } from '../../lib/types.ts';
import { Icon } from '../../shell/Icon.tsx';
import { Avatar, BrokenPicture } from '../../shell/parts.tsx';
import { AttachmentCard } from './AttachmentCard.tsx';
import { MailBody, MailSubject } from './MailBody.tsx';
import { mailReading } from '../../lib/mailbox.ts';
import { Lightbox, MessageDetail } from '../../shell/Dialog.tsx';
import { MakeTodo } from './MakeTodo.tsx';

/**
 * One message of a conversation. What others sent stands at the left, with
 * who sent it and when; what the owner sent stands at the right, on a ground
 * one step deeper, as "我". A message that mentions the owner carries a line
 * of the data hue at its edge. A message taken back, and what a system wrote,
 * is one grey line in the middle. Pressed, a message opens on its own, whole.
 */

/** A press on one of these inside a message is that one's own, not a press on the message. (A dialog opened from the message is among them: React hands what is pressed in it up through the message, though it stands elsewhere on the page.) */
const OWN_PRESS = 'a, button, video, audio, [role="dialog"]';

/** The picture of a message, at the size the page gives it; pressed, it is seen whole. One that cannot be loaded says so, and offers itself as a download. */
function Picture({ attachment, label }: { attachment: Attachment; label: string }) {
  const opener = useRef<HTMLButtonElement>(null);
  const [whole, setWhole] = useState(false);
  const [broken, setBroken] = useState(false);
  const src = `/api/attach/${attachment.id}`;
  // Its box is written on it when the archive kept its size: the page does not move when it arrives, and the message's bubble holds no more room than it needs.
  const shown = shownSize(attachment.width, attachment.height);
  return (
    <span className="mt-1 block max-w-full">
      {broken ? (
        <BrokenPicture download={`${src}?download=1`} />
      ) : (
        // Forty-four high and wide under a finger on a phone, be the picture ever so small (a speck of an icon); from the tablet width on, the picture's own size.
        <button ref={opener} type="button" onClick={() => setWhole(true)} aria-label={`查看图片：${label}`} className="flex min-h-11 min-w-11 max-w-full items-center justify-center rounded-control focus-visible:outline-offset-2 md:min-h-0 md:min-w-0">
          <img
            src={src}
            alt={label}
            loading="lazy"
            decoding="async"
            width={shown?.width}
            height={shown?.height}
            onError={() => setBroken(true)}
            className="max-h-80 max-w-full rounded-control bg-raised object-contain"
          />
        </button>
      )}
      {whole && <Lightbox src={src} alt={label} onClose={() => setWhole(false)} closeTo={opener} />}
    </span>
  );
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};

/** What a link, a card or a meeting is: a block with its name, what it says of itself and where it leads, and it leads there itself. */
function LinkCard({ message, whole }: { message: Message; whole: boolean }) {
  const { url, title, desc } = linkOf(message);
  const named = title || (message.type === 'meeting' ? '会议' : message.type === 'card' ? '卡片' : '链接');
  const inner = (
    <>
      <span className="flex items-center gap-1.5 text-sm text-ink">
        <span className="min-w-0 truncate">{named}</span>
        {url !== null && <Icon name="external" className="size-3.5 shrink-0 text-muted" />}
      </span>
      {desc !== '' && <span className={`mt-1 block text-xs leading-5 break-words text-muted ${whole ? '' : 'line-clamp-2'}`}>{desc}</span>}
      {url !== null && <span className="mt-1 block truncate text-xs text-muted">{hostOf(url)}</span>}
    </>
  );
  const look = 'mt-1 block max-w-sm rounded-control border border-border p-3 text-left';
  return url !== null ? (
    <a href={url} target="_blank" rel="noopener noreferrer" className={`${look} hover:bg-active`}>
      {inner}
    </a>
  ) : (
    <span className={look}>{inner}</span>
  );
}

/**
 * What the message says, and what it carries. A long message is cut on a
 * phone when the page asks for it (`cut`: the page has the way to read it
 * whole); `whole` is the view that leaves nothing out.
 */
export function MessageBody({ message, cut = false, whole = false }: { message: Message; cut?: boolean; whole?: boolean }) {
  // A mail is read by its words, and by its page when the owner asks for it: what is shown is kept here, because the files beside it depend on it.
  const mail = message.channel === 'mail';
  const reading = mailReading(message);
  const [pageShown, setPageShown] = useState(false);
  const [outside, setOutside] = useState(false);
  // A picture a mail put in its page stands beside the words; when the page is shown, it is in the page and not here at all.
  const inPage = new Set(pageShown ? message.attachments.filter((one) => one.inline === 1) : []);
  const pictures = message.attachments.filter((one) => attachmentAction(one) === 'image' && !inPage.has(one));
  const films = message.attachments.filter((one) => attachmentAction(one) === 'video');
  const files = message.attachments.filter((one) => !inPage.has(one) && !pictures.includes(one) && !films.includes(one));
  // What it says: its own words; or, standing in for what it carries nothing of, what it is; or that no words of it were kept (see `bodyWords`).
  const { words, standsIn } = bodyWords(message);
  const shown = wordsShown(message) && !LEADING_BLOCKS.has(message.type);
  const clipped = cut && cutOnPhone(message) ? 'line-clamp-[14] md:line-clamp-none' : '';
  const voice = message.type === 'voice';
  return (
    <>
      {/* A message that is quoted whole can be long too: in a row that is cut, the quote is cut before the words are. */}
      {message.quote !== null && (
        <blockquote className={`mb-1 border-l-2 border-border pl-2 text-xs leading-5 break-words text-muted ${cut && cutOnPhone(message) ? 'line-clamp-4 md:line-clamp-none' : ''}`}>
          {message.quote.senderName === '' ? '' : `${message.quote.senderName}：`}
          {message.quote.text}
        </blockquote>
      )}
      {message.type === 'emoji' && <p className="text-sm leading-6 text-muted">[表情]{message.meta.desc ? ` ${message.meta.desc}` : ''}</p>}
      {LEADING_BLOCKS.has(message.type) && <LinkCard message={message} whole={whole} />}
      {shown && words === '' && voice && <p className="text-sm leading-6 text-muted">语音消息，暂不支持播放。</p>}
      {shown && words !== '' && !mail && <p className={`text-sm leading-6 break-words whitespace-pre-wrap ${standsIn ? 'text-muted' : ''} ${clipped}`}>{words}</p>}
      {/* A mail: its subject above (a conversation of mail is with a person, and each mail has a subject of its own), then its words or its page. */}
      {/* The page is shown, or hidden for the words again. Hidden, the asking for its outside pictures is forgotten with it: each time the page comes back, they are held back until the owner asks — a mail tells whoever sent it that it was opened only while the owner is looking at the page that shows them. */}
      {mail && <MailSubject message={message} />}
      {mail && shown && (
        <MailBody
          message={message}
          reading={reading}
          shown={pageShown}
          outside={outside}
          clipped={clipped}
          onShow={(shown) => {
            setPageShown(shown);
            if (!shown) setOutside(false);
          }}
          onOutside={setOutside}
        />
      )}
      {whole && voice && message.meta.duration !== undefined && <p className="mt-1 text-xs text-muted">语音，{message.meta.duration} 秒</p>}
      {pictures.map((one) => (
        <Picture key={one.id} attachment={one} label={one.filename === '' ? '图片' : one.filename} />
      ))}
      {films.map((one) => (
        // No size is written on it from the archive: what the archive kept is the size of a thumbnail, not of the film. It is shown in a box of the page's own shape
        // (as wide as a picture, in sixteen to nine), and the film lies in it as its shape has it.
        <video key={one.id} controls preload="metadata" src={`/api/attach/${one.id}`} width={MEDIA_BOX.width} height={Math.round((MEDIA_BOX.width * 9) / 16)} className="mt-1 max-w-full rounded-card bg-raised" />
      ))}
      {files.map((one) => (
        <AttachmentCard key={one.id} attachment={one} mayOpenHere={message.channel !== 'mail'} />
      ))}
    </>
  );
}

/** The words and files of a message, to be read whole. */
export function MessageWhole({ message }: { message: Message }) {
  return (
    <div>
      <p className="text-xs text-muted">
        {message.isSelf === 1 ? '我' : message.sender.name === '' ? '（没有名字）' : message.sender.name} · {formatDateTime(message.sentAt)}
      </p>
      <div className="mt-2">
        <MessageBody message={message} whole />
      </div>
      <MakeTodo message={message} />
    </div>
  );
}

export function MessageRow({
  message,
  several,
  onStar,
}: {
  message: Message;
  /** Whether the conversation has several people in it: then who sent it is said. */
  several: boolean;
  onStar?: (id: number, starred: boolean) => void;
}) {
  // The control the page names as the one that opened the message on its own, whoever opened it: the focus comes back to it.
  const opener = useRef<HTMLButtonElement>(null);
  const [whole, setWhole] = useState(false);
  const mine = message.isSelf === 1;
  const name = mine ? '我' : message.sender.name === '' ? '（没有名字）' : message.sender.name;

  if (message.isRevoked === 1 || message.type === 'system') {
    const line = message.isRevoked === 1 ? `${mine ? '我' : several ? name : '对方'}撤回了一条消息` : bodyOf(message) || '[系统消息]';
    return (
      <li data-id={message.id} className="px-4 py-1 text-center text-xs leading-5 break-words text-muted">
        {line}
      </li>
    );
  }

  const openWhole = (event: MouseEvent<HTMLElement>) => {
    if ((event.target as HTMLElement).closest(OWN_PRESS) !== null) return;
    // Words chosen to be carried elsewhere are not a press on the message.
    if (window.getSelection()?.toString()) return;
    setWhole(true);
  };
  const starred = message.starred === 1;

  return (
    <li data-id={message.id} className={`group px-3 py-1.5 md:px-5 ${message.atMe === 1 && !mine ? 'border-l-2 border-data' : 'border-l-2 border-transparent'}`}>
      <div className="flex items-start gap-2.5 md:gap-3">
        {!mine && <Avatar id={message.sender.id ?? 0} name={name} className="mt-0.5 size-6" />}
        {/* What the owner sent stands at the right: the free space of the row is taken up before its bubble. */}
        <div onClick={openWhole} className={`min-w-0 max-w-[85%] ${mine ? 'ml-auto rounded-card bg-raised px-3 py-1.5' : ''}`}>
          <p className={`mb-0.5 flex items-baseline gap-2 ${mine ? 'justify-end' : ''}`}>
            {/* Who sent it may be a long name (a group mail's sender is often "a name, and a department"): it is cut, and does not widen the row. */}
            {(several || mine) && <span className="min-w-0 truncate text-xs font-medium text-ink">{name}</span>}
            <button
              ref={opener}
              type="button"
              onClick={() => setWhole(true)}
              aria-label={`消息详情，${formatDateTime(message.sentAt)}`}
              className="rounded-control text-xs leading-5 text-muted hover:bg-active hover:text-ink"
            >
              {formatClock(message.sentAt)}
            </button>
          </p>
          <MessageBody message={message} cut />
          {/* Forty-four high under a finger, in the room of thirty-two. */}
          {cutOnPhone(message) && (
            <button type="button" onClick={() => setWhole(true)} className="mt-0.5 -my-1.5 flex min-h-11 items-center justify-center text-sm text-ink underline underline-offset-4 md:hidden">
              展开全文
            </button>
          )}
        </div>
        {mine && <Avatar id={message.sender.id ?? 0} name={name} className="mt-0.5 size-6" />}
        {onStar !== undefined && (
          // At the far right of every row: what is free of the row goes before the bubble of an own message, and before the star of any other.
          // Where there is no pointer to hover with (a phone, a tablet), the star is always there, on a phone as wide as the row's own edge;
          // from the tablet width, on a device that can hover, it shows when the row is hovered or it is focused, unless the message is starred.
          <span className={`flex w-8 shrink-0 justify-end md:w-6 md:pointer-coarse:w-8 ${mine ? '' : 'ml-auto'} ${starred ? '' : 'md:pointer-fine:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100'}`}>
            <button
              type="button"
              aria-pressed={starred}
              aria-label="标星"
              onClick={() => onStar(message.id, !starred)}
              className="-mr-3 flex h-11 w-11 items-center justify-center rounded-control text-muted hover:bg-active hover:text-ink md:mr-0 md:h-8 md:w-8 md:pointer-coarse:h-11 md:pointer-coarse:w-11"
            >
              <Icon name="star" className={`size-4 ${starred ? 'fill-ink text-ink' : ''}`} />
            </button>
          </span>
        )}
      </div>
      {whole && (
        <MessageDetail onClose={() => setWhole(false)} closeTo={opener}>
          <MessageWhole message={message} />
        </MessageDetail>
      )}
    </li>
  );
}
