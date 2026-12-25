import { useEffect, type ReactNode } from 'react';

/**
 * The title row every page opens with: the page's name, and room for what is true of it right now. `mark` stands before the name inside its heading (a category's colour).
 */
export function PageHeader({ title, mark, children }: { title: string; mark?: ReactNode; children?: ReactNode }) {
  useEffect(() => {
    document.title = `${title} · 个人工作台`;
  }, [title]);

  return (
    <header className="flex min-h-9 flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <h1 className="flex min-w-0 items-center gap-2 text-2xl leading-9 font-semibold break-words">
        {mark}
        <span>{title}</span>
      </h1>
      {children}
    </header>
  );
}
