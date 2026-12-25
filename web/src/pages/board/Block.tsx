import type { ReactNode } from 'react';

/**
 * One of the board's blocks: a white surface, its title, room for one action in the title row, and what stands under the title.
 * `pad` is the padding inside it: the page's own unless a block needs another (the calendar's is narrower on a phone, so that its days are wide enough to press).
 */
export function Block({ title, aside, children, className, pad = 'p-4' }: { title: string; aside?: ReactNode; children: ReactNode; className?: string; pad?: string }) {
  return (
    <section className={`flex flex-col rounded-card bg-surface ${pad} ${className ?? ''}`}>
      <header className="flex min-h-9 items-center justify-between gap-3">
        <h2 className="text-base font-medium">{title}</h2>
        {aside}
      </header>
      {children}
    </section>
  );
}
