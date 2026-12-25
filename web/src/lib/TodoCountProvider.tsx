import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { apiGet } from './api.ts';
import { useEvent } from './EventStreamProvider.tsx';
import { useMinuteRefresh } from './useApi.ts';
import { STREAM_OPENED } from './eventStream.ts';
import { evidenceNotice, nextNotice, type TodoOverview } from './todos.ts';

/**
 * How many to-dos wait for the owner, and what was just said about one. One place reads the overview for the
 * whole shell: the number beside "待办", the sentence of the morning report, and a line shown when something
 * comes due. It listens to the same stream of events as the pages.
 */

type TodoCount = {
  pending: number | null;
  overdue: number | null;
  digest: string | null;
  reload: () => void;
};

const CountContext = createContext<TodoCount>({ pending: null, overdue: null, digest: null, reload: () => {} });

export const useTodoCount = (): TodoCount => useContext(CountContext);

export function TodoCountProvider({ children }: { children: ReactNode }) {
  const [overview, setOverview] = useState<TodoOverview | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reload = useCallback(() => {
    apiGet<TodoOverview>('/api/todos/overview')
      .then(setOverview)
      .catch(() => {});
  }, []);
  useEffect(reload, [reload]);
  useMinuteRefresh(reload);

  // And when the stream comes back: what was said while it was down was said to nobody.
  useEvent(['todo.new', 'todo.changed', STREAM_OPENED], reload);
  // A notice stays twelve seconds; a new one starts that time again. What is on screen is kept by hand, for the next
  // one is weighed against it: the fixed sentence is not let over words of their own.
  const shown = useRef<string | null>(null);
  const show = (words: string) => {
    const next = nextNotice(shown.current, words);
    if (next === shown.current) return;
    shown.current = next;
    setNotice(next);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      shown.current = null;
      setNotice(null);
    }, 12000);
  };
  useEvent('todo.due', (data) => {
    reload();
    const said = data as { kind?: string; text?: string };
    // A reminder of work given out brings its own words (2026-12-19); of a to-do of the owner's own, one fixed sentence as before.
    const own = (said.text ?? '') !== '' ? String(said.text) : '有一条待办到点了，去看看。';
    show(said.kind === 'digest' ? `早报：${said.text ?? ''}` : said.kind === 'missed' ? (said.text ?? '') : own);
  });
  // The other side answered about work the owner gave out: the owner is told who, of what, and what was said, and closes the loop or does not.
  useEvent('todo.evidence', (data) => {
    reload();
    const said = data as { title?: string; assignee?: string; reason?: string };
    show(evidenceNotice(said));
  });
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  return (
    <CountContext.Provider value={{ pending: overview?.counts.pending ?? null, overdue: overview?.counts.overdue ?? null, digest: overview?.digest?.text ?? null, reload }}>
      {children}
      {notice !== null ? (
        <p role="status" aria-live="polite" className="fixed inset-x-4 bottom-20 z-30 mx-auto max-w-md rounded-card bg-ink px-4 py-3 text-sm text-surface shadow-lg lg:bottom-6">
          {notice}
        </p>
      ) : null}
    </CountContext.Provider>
  );
}
