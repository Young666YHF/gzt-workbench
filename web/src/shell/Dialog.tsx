import { useEffect, useRef, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon.tsx';

/**
 * What covers the page while one thing is looked at on its own: a picture at
 * its full size, a message read whole, what the owner chose for a
 * conversation, or the phone's "更多". They are dialogs, not the browser's
 * full screen (the workbench's policy does not allow that), and they close on
 * Escape, on the button, and, where the page shows beside them, on a press
 * beside what they show. While one is open the focus stays in it; when it
 * closes the focus comes back to what opened it.
 */

/** What can be reached by Tab inside a dialog. */
const REACHABLE = 'a[href], button, video, audio, select, input, [tabindex]:not([tabindex="-1"])';

const CLOSE = 'flex h-11 w-11 shrink-0 items-center justify-center rounded-control';

export function Dialog({
  label,
  labelShown = false,
  side = false,
  page = false,
  onClose,
  closeTo,
  children,
}: {
  label: string;
  /** Whether the name is written at the head of the dialog (a sheet has room for it; a picture has none). */
  labelShown?: boolean;
  /** `true`: a sheet that stands at the right over the page, with the page dimmed behind; `false`: the whole window. */
  side?: boolean;
  /** `true` (with no `side`): the whole window covered with paper, as the phone's "更多" is; nothing of the page is in reach while it stands. */
  page?: boolean;
  onClose: () => void;
  closeTo: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  // What a press inside of is not a press beside the dialog.
  const inside = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const latest = useRef(onClose);
  useEffect(() => {
    latest.current = onClose;
  });

  useEffect(() => {
    button.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      // One dialog may stand over another (a picture opened from a sheet): only the one on top answers.
      const onTop = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (onTop.length === 0 || onTop[onTop.length - 1] !== root.current) return;
      if (event.key === 'Escape') {
        latest.current();
        return;
      }
      // The focus goes round what the dialog holds, and does not leave it for the page behind.
      if (event.key !== 'Tab' || root.current === null) return;
      const able = [...root.current.querySelectorAll<HTMLElement>(REACHABLE)].filter((one) => !one.hasAttribute('disabled'));
      const first = able[0];
      const last = able.at(-1);
      if (first === undefined || last === undefined) return;
      const on = document.activeElement;
      const outside = !root.current.contains(on);
      if ((event.shiftKey && (on === first || outside)) || (!event.shiftKey && (on === last || outside))) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      closeTo.current?.focus();
    };
  }, [closeTo]);

  const beside = (event: MouseEvent<HTMLElement>) => {
    if (inside.current?.contains(event.target as Node) !== true) latest.current();
  };
  // On a sheet the button sits on paper; over a picture it sits on the dark that covers the page, in both modes (the roles that turn over in the dark mode would be invisible there).
  const onPaper = side || page;
  const closeButton = (
    <button ref={button} type="button" onClick={onClose} aria-label="关闭" className={`${CLOSE} ${onPaper ? 'text-muted hover:bg-active hover:text-ink' : 'text-on-shade hover:bg-shade-hover'}`}>
      <Icon name="close" className="size-5" />
    </button>
  );

  // The dialog is put directly under the body, wherever in the page it was opened: the main of the shell is a query container, and a query container is
  // what "fixed" is fixed to for everything inside it, so a dialog left there would cover only the main, leaving the navigation at the foot or at the side live.
  const frame = side ? (
    <div ref={root} role="dialog" aria-modal="true" aria-label={label} onMouseDown={beside} className="fixed inset-0 z-40">
      <div aria-hidden="true" className="absolute inset-0 bg-shade/40" />
      <div ref={inside} className="absolute inset-y-0 right-0 flex w-full max-w-sm flex-col border-l border-border bg-surface">
        <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border pl-4 pr-2">
          {labelShown && <h2 className="min-w-0 truncate text-base font-medium">{label}</h2>}
          {closeButton}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      </div>
    </div>
  ) : page ? (
    // Paper over the whole window: nothing of the page is in reach while it stands, so there is nothing beside it to press.
    <div ref={root} role="dialog" aria-modal="true" aria-label={label} className="fixed inset-0 z-40 flex flex-col overscroll-contain bg-ground">
      <div className="flex h-14 shrink-0 items-center justify-between px-5">
        {labelShown && <h2 className="text-base font-medium">{label}</h2>}
        {closeButton}
      </div>
      <div ref={inside} className="min-h-0 flex-1 overflow-y-auto">
        {children}
      </div>
    </div>
  ) : (
    <div ref={root} role="dialog" aria-modal="true" aria-label={label} onMouseDown={beside} className="fixed inset-0 z-40 flex flex-col bg-shade/80">
      <div className="flex h-14 shrink-0 items-center justify-end px-3">{closeButton}</div>
      <div ref={inside} className="flex min-h-0 flex-1 items-center justify-center p-3">
        {children}
      </div>
    </div>
  );
  return createPortal(frame, document.body);
}

/** A picture as large as the page holds it. */
export function Lightbox({ src, alt, onClose, closeTo }: { src: string; alt: string; onClose: () => void; closeTo: RefObject<HTMLElement | null> }) {
  return (
    <Dialog label="图片" onClose={onClose} closeTo={closeTo}>
      <img src={src} alt={alt} className="max-h-full max-w-full rounded-card object-contain" />
    </Dialog>
  );
}

/** One message on its own, read whole: its words without a cut, and its files with their actions. */
export function MessageDetail({ onClose, closeTo, children }: { onClose: () => void; closeTo: RefObject<HTMLElement | null>; children: ReactNode }) {
  return (
    <Dialog label="消息详情" onClose={onClose} closeTo={closeTo}>
      <div className="max-h-full w-full max-w-xl overflow-y-auto rounded-card bg-surface p-4">{children}</div>
    </Dialog>
  );
}
