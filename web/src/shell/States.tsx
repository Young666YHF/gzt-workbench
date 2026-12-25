import type { ReactNode } from 'react';
import type { Failure } from '../lib/failure.ts';

/**
 * What a block says while it holds nothing yet, or could not get what it
 * came for. A screen that only works with its data on it is half built: each
 * of these keeps the block's frame, and says one true sentence.
 */

/** The final layout with each value replaced by a flat grey bar at its size: no shimmer, and no shift when the data lands. */
export function Loading({ rows = 3, label = '读取中' }: { rows?: number; label?: string }) {
  return (
    <div role="status" aria-label={label} className="animate-none">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="flex h-14 items-center gap-3" aria-hidden="true">
          <span className="size-6 shrink-0 rounded-full bg-raised" />
          <span className="flex min-w-0 flex-1 flex-col gap-2">
            <span className="h-3 w-24 rounded-full bg-raised" />
            <span className="h-3 w-2/5 rounded-full bg-raised" />
          </span>
        </div>
      ))}
    </div>
  );
}

/**
 * A block that could not be read: what went wrong, in the words of its
 * cause, and the way to try again. It stays inside the block that failed; it
 * is never a banner over the page. The negative colour is on one small mark.
 * The way to try again is left out only where trying again as it stands
 * could not come out differently (`hideRetry`).
 */
export function BlockError({ failure, onRetry, hideRetry = false }: { failure: Failure; onRetry: () => void; hideRetry?: boolean }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2 text-sm">
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-negative" />
      <p className="text-ink">{failure.title}</p>
      {failure.detail !== '' && <p className="w-full text-muted">{failure.detail}</p>}
      {!hideRetry && (
        <button type="button" onClick={onRetry} className="-my-2 h-11 rounded-control px-2 text-ink underline underline-offset-4 hover:bg-active md:my-0 md:h-8">
          重试
        </button>
      )}
    </div>
  );
}

/** A block with nothing in it yet: its frame stays, and one sentence says so. */
export function EmptyLine({ children }: { children: ReactNode }) {
  return <div className="rounded-card border border-dashed border-control px-4 py-2.5 text-sm leading-6 text-muted">{children}</div>;
}

/** What is said under a form, or under the controls of a block, of something that could not be done: a small red mark and the sentence. It is said as it changes, for whoever hears the page. */
export function Said({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <p role="status" className={`mt-2 flex items-start gap-2 text-sm ${className ?? ''}`}>
      <span aria-hidden="true" className="mt-2 size-2 shrink-0 rounded-full bg-negative" />
      {children}
    </p>
  );
}
