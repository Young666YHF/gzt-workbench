import { useRef, useState } from 'react';
import { apiPost, ApiError } from '../../lib/api.ts';
import { formatSize } from '../../lib/format.ts';
import { failureNotice, sessionEnded } from '../../lib/failure.ts';
import { useSession } from '../../lib/session.tsx';
import { attachmentAction } from '../../lib/messages.ts';
import type { Attachment } from '../../lib/types.ts';
import { Icon } from '../../shell/Icon.tsx';

/**
 * A file of a message: what it is, and what may be done with it, which
 * follows what the workbench found when it looked at it (see
 * `attachmentAction`). Opened in a new tab, it is shown by the browser when
 * it can; anything else is a download. The actions are words in links, so
 * that they work without the page's script and say what they do.
 */

/** An action's look: a word on a small outlined ground, forty-four high on a phone. While its work is on its way the word is muted, and a press is ignored (not `disabled`: the focus stays on it). */
const ACTION = 'inline-flex h-11 items-center rounded-control px-2 text-sm text-ink underline underline-offset-4 hover:bg-active aria-disabled:cursor-default aria-disabled:text-muted md:h-8';

export function AttachmentCard({ attachment, mayOpenHere = true }: { attachment: Attachment; /** Whether "在电脑上打开" is offered: not for a mail's attachment, which is a part of its original and no file in a folder of its own. */ mayOpenHere?: boolean }) {
  const { csrfToken, refresh } = useSession();
  const [notice, setNotice] = useState('');
  // Whether a press on "在电脑上打开" is on its way: another is ignored meanwhile, so that one window is not opened twice.
  // It is kept between renderings too (the page draws the first press only after the moment of it): a second press in the same instant as the first is ignored as well.
  const onItsWay = useRef(false);
  const [going, setGoing] = useState(false);
  const action = attachmentAction(attachment);
  const noun = attachment.kind === 'image' ? '图片' : attachment.kind === 'video' ? '视频' : '文件';
  const name = attachment.filename === '' ? noun : attachment.filename;
  const glyph = attachment.kind === 'image' ? 'image' : attachment.kind === 'video' ? 'play' : 'file';

  const openHere = async () => {
    if (onItsWay.current) return;
    onItsWay.current = true;
    setGoing(true);
    setNotice('');
    try {
      await apiPost(`/api/attach/${attachment.id}/open-local`, {}, csrfToken);
    } catch (err) {
      if (sessionEnded(err)) {
        // The session ended: that is the sign-in page's business, not this card's.
        void refresh();
      } else {
        // Only a session at the desk may have a window opened on this computer. Anything else is said as every failed call is, with how long to wait when the workbench says so.
        setNotice(err instanceof ApiError && err.code === 'local only' ? '只在电脑前的会话里能用。' : `没能在电脑上打开：${failureNotice(err)}`);
      }
    } finally {
      onItsWay.current = false;
      setGoing(false);
    }
  };

  return (
    <div className="mt-1.5 max-w-sm rounded-control border border-border p-2.5">
      <div className="flex items-center gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-control bg-raised" aria-hidden="true">
          <Icon name={glyph} className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm" title={name}>
            {name}
          </span>
          <span className="block text-xs text-muted">
            {!attachment.hasFile ? `${noun}不在这台电脑上` : attachment.size > 0 ? formatSize(attachment.size) : '大小未知'}
          </span>
        </span>
      </div>
      {action !== 'none' && (
        <div className="mt-1.5 flex flex-wrap gap-x-3">
          {action === 'open' && (
            <a href={`/api/attach/${attachment.id}`} target="_blank" rel="noopener noreferrer" className={ACTION}>
              打开
            </a>
          )}
          {action === 'download' && (
            <a href={`/api/attach/${attachment.id}?download=1`} download className={ACTION}>
              下载
            </a>
          )}
          {mayOpenHere && (
            <button type="button" onClick={() => void openHere()} aria-disabled={going || undefined} aria-busy={going || undefined} className={ACTION}>
              在电脑上打开
            </button>
          )}
        </div>
      )}
      {notice !== '' && (
        <p role="status" className="mt-1 text-xs text-muted">
          {notice}
        </p>
      )}
    </div>
  );
}
