import { mailReading, mailSrc, mailWords } from '../../lib/mailbox.ts';
import type { Message } from '../../lib/types.ts';
import { secondaryButton } from '../../shell/styles.ts';

/**
 * The words of a mail, the way to its page, and the way to its original.
 *
 * A mail begins as its words. A mail that has a page of its own offers it: the page is shown in a frame that is a
 * sandbox, without "allow-same-origin", so the document gets no origin of its own and reads no cookie and no store
 * of the workbench, and may run nothing (what the server sends with it says the same). The page is not even loaded
 * until the owner asks for it.
 *
 * The outside pictures of that page are left out until the owner asks for them too: by them a mail can tell whoever
 * sent it that it was opened, and from where.
 *
 * What is shown is kept by the page that shows the mail (the words or the page, the outside pictures or not): the
 * files of the mail beside it depend on it.
 */

/** The frame's own height: a document without an origin cannot be measured from the page, so it scrolls where it is instead of running the page on. */
const FRAME = 'mt-1 block h-[28rem] w-full max-w-full rounded-card border border-border bg-raised';
const WORDS = 'text-sm leading-6 break-words whitespace-pre-wrap';

export function MailSubject({ message }: { message: Message }) {
  const subject = message.meta.subject ?? '';
  return <p className="text-sm leading-6 break-words">{subject === '' ? '（没有主题）' : subject}</p>;
}

/** `words` is the words of the mail as its body shows them; `clipped` is what cuts a long one on a phone. */
export function MailBody({
  message,
  reading,
  shown,
  outside,
  clipped = '',
  onShow,
  onOutside,
}: {
  message: Message;
  reading: ReturnType<typeof mailReading>;
  /** Whether the page is shown in the place of the words. */
  shown: boolean;
  /** Whether the page was asked for with its outside pictures. */
  outside: boolean;
  clipped?: string;
  onShow: (shown: boolean) => void;
  onOutside: (outside: boolean) => void;
}) {
  const words = mailWords(message);
  return (
    <>
      {shown ? (
        // The sandbox is written here as well as in what the server answers with the document: whoever embeds it, it is a sandbox.
        <iframe src={mailSrc(message.id, outside)} title="邮件网页" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerPolicy="no-referrer" className={FRAME} />
      ) : (
        // Its words, as the mail says them; a mail that says nothing says that.
        <p className={`${WORDS} ${clipped}`}>{words === '' ? '（无正文）' : words}</p>
      )}
      {/* What may be switched or taken stands under the mail: the page and its outside pictures for a mail that has a page, and the original for a mail whose original is on this computer. */}
      {(reading.page || message.original === 1) && (
        <span className="mt-1 flex flex-wrap gap-2">
          {reading.page && (
            <button type="button" aria-pressed={shown} onClick={() => onShow(!shown)} className={secondaryButton}>
              {shown ? '看纯文本' : '看网页版'}
            </button>
          )}
          {/* Asked for by hand, and only once the page is on screen: each is fetched by the workbench from outside. */}
          {shown && reading.outside > 0 && (
            <button type="button" aria-pressed={outside} onClick={() => onOutside(!outside)} className={secondaryButton}>
              {outside ? '不显示外部图片' : `显示外部图片（${reading.outside}）`}
            </button>
          )}
          {/* The mail as the server keeps it, with what the words and the page leave out. Asked for with the session, like anything else of the workbench; and a download, not a navigation: an answer that is not the file (a session that ended) does not take the tab out of the workbench. */}
          {message.original === 1 && (
            <a href={`/api/mail/${message.id}/raw`} download className={secondaryButton}>
              下载原件
            </a>
          )}
        </span>
      )}
    </>
  );
}
