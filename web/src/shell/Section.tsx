import type { ReactNode } from 'react';

/**
 * One question of a page: what it is about, and the panel that answers it.
 * Side by side only when the panel keeps its full width beside the description;
 * below that the description stands above the panel. `action` is the one
 * thing that can be done about the question as a whole, at the right of its
 * title; `aside` is a note under the description.
 */
export function Section({ title, description, action, children, aside }: { title: string; description: ReactNode; action?: ReactNode; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="grid gap-y-4 border-t border-border py-8 @min-[70rem]:grid-cols-[minmax(0,5fr)_minmax(0,9fr)] @min-[70rem]:gap-x-8">
      <div className="@min-[70rem]:pt-3">
        {/* Without an action the row is the heading alone, as tall as it is. */}
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h2 className="text-base font-medium">{title}</h2>
          {action}
        </div>
        <p className="mt-2 text-sm leading-5 text-muted">{description}</p>
        {aside}
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

/** The white surface a block's content sits on. Blocks inside it may switch layout on its width. */
export function Panel({ children }: { children: ReactNode }) {
  return <div className="@container rounded-card bg-surface p-4">{children}</div>;
}

/** What a block says while it holds nothing yet: the frame stays, one sentence sits in it, and the way on is a button at the far edge. */
export function EmptyState({ children, action }: { children: ReactNode; action: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
      <p className="text-base leading-6">{children}</p>
      <div className="shrink-0">{action}</div>
    </div>
  );
}
