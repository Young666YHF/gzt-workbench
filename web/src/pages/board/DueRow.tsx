import { useState, type MouseEvent } from 'react';
import { Link } from 'react-router';
import type { Changed } from '../../lib/useApi.ts';
import { finishWords, postponedWords, SNOOZE, STATUS_WORDS, type Todo } from '../../lib/todos.ts';
import { secondaryButton } from '../../shell/styles.ts';
import { DueLine } from '../todos/TodoRow.tsx';

/**
 * One to-do of the two lists of the board (2026-12-22): its title, which is the way into its detail; when it is due and
 * in what state it is; and the two things the owner does with a to-do there most often, finishing it and putting it
 * off, at the right of its second line and in the same place on every row. Saying yes, saying no, reopening and
 * undoing are the page of to-dos's, where the title leads.
 *
 * While a change is on its way the buttons keep the focus and say so (`aria-disabled`), and a press is not passed on:
 * the change of the first press is what the lists are read again for.
 */

/** An act of a row, as the page of to-dos gives its rows one. */
type Act = (path: string, body?: unknown) => Promise<Changed<unknown>>;

/**
 * Before an act of a row the focus goes to the list the row stands in. The act may take the row out of the list, and a
 * button that is gone would leave the focus on the page; on the list it stays where the owner is working.
 */
const hand = (event: MouseEvent<HTMLButtonElement>) => event.currentTarget.closest<HTMLElement>('[data-stays]')?.focus({ preventScroll: true });

export function DueRow({ todo, now, act, busy }: { todo: Todo; now: number; act: Act; busy: boolean }) {
  const [snoozing, setSnoozing] = useState(false);
  const [custom, setCustom] = useState('');
  const open = todo.status === 'pending' || todo.status === 'active' || todo.status === 'snoozed';
  const canPutOff = todo.status === 'active' || todo.status === 'pending';
  /** An act of this row, asked for once however many times it is pressed while the first is on its way. */
  const go = (path: string, body?: unknown) => (event: MouseEvent<HTMLButtonElement>) => {
    hand(event);
    if (busy) return;
    void act(path, body)?.then((outcome) => {
      // When it is done the choices of putting off fold: a to-do put off is often still due in the week, and its row stays.
      if (outcome?.ok) setSnoozing(false);
    });
  };
  return (
    <li className="py-1.5">
      <div className="flex items-center gap-2">
        <Link to={`/todos#${todo.id}`} title={todo.title} className="-mx-2 flex min-w-0 flex-1 flex-col justify-center gap-0.5 rounded-control px-2 py-1.5 hover:bg-active">
          <span className="line-clamp-2 text-sm leading-6 text-ink">{todo.title}</span>
          <span className="flex items-center gap-3 text-xs">
            <DueLine todo={todo} now={now} />
            <span className="ml-auto shrink-0 text-muted">{postponedWords(todo, now) || STATUS_WORDS[todo.status]}</span>
          </span>
        </Link>
        <span className="flex shrink-0 items-center gap-2">
          {open ? (
            <button type="button" className={secondaryButton} aria-disabled={busy || undefined} onClick={go(`/api/todos/${todo.id}/done`)}>
              {finishWords(todo)}
            </button>
          ) : null}
          {canPutOff ? (
            <button type="button" className={secondaryButton} aria-disabled={busy || undefined} aria-expanded={snoozing} onClick={() => setSnoozing((was) => !was)}>
              延后
            </button>
          ) : null}
        </span>
      </div>
      {snoozing && canPutOff ? (
        <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-rule pt-2" role="group" aria-label="延后到什么时候">
          {SNOOZE.map((one) =>
            one.value === 'pick' ? (
              <span key={one.value} className="inline-flex items-center gap-2">
                <input
                  type="datetime-local"
                  aria-label="选一个时间"
                  value={custom}
                  onChange={(event) => setCustom(event.target.value)}
                  className="h-11 rounded-control border border-rule bg-surface px-2 text-sm md:h-9"
                />
                <button
                  type="button"
                  className={secondaryButton}
                  // What cannot be asked for at all is disabled, as on the page of to-dos; the rest of the row never is.
                  disabled={custom === ''}
                  aria-disabled={busy || undefined}
                  onClick={go(`/api/todos/${todo.id}/snooze`, { until: new Date(custom).getTime() })}
                >
                  到这个时间
                </button>
              </span>
            ) : (
              <button key={one.value} type="button" className={secondaryButton} aria-disabled={busy || undefined} onClick={go(`/api/todos/${todo.id}/snooze`, { until: one.value })}>
                {one.label}
              </button>
            ),
          )}
        </div>
      ) : null}
    </li>
  );
}
