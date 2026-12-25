import { useRef, useState, type FormEvent, type MouseEvent } from 'react';
import type { Changed } from '../../lib/useApi.ts';
import { givenEntry } from '../../lib/todos.ts';
import { primaryButton, secondaryButton } from '../../shell/styles.ts';

/**
 * A piece of work the owner gave out, entered by hand (2026-12-19): whom it was given to, what it is, and when it
 * is due if that was said. It is running at once in the list of work given out: there is nothing of the model's to
 * confirm.
 *
 * The focus goes to the list before the act is asked for, and before the form folds: the form is gone when the
 * piece is entered, and the focus must not fall to the page with it. `onDone` is told when it is over, either way,
 * and the list decides where the focus goes on from there.
 */
export function MakeGiven({ act, onDone }: { act: (path: string, body?: unknown, method?: 'POST' | 'PATCH') => Promise<Changed<unknown>>; onDone: () => void }) {
  const [assignee, setAssignee] = useState('');
  // One piece per press: a second submit while the first is on its way would make a second one (found in review).
  const inFlight = useRef(false);
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const hand = (event: MouseEvent<HTMLButtonElement>) => event.currentTarget.closest<HTMLElement>('[data-stays]')?.focus({ preventScroll: true });
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      event.currentTarget.closest<HTMLElement>('[data-stays]')?.focus({ preventScroll: true });
      const outcome = await act('/api/todos', givenEntry({ assignee, title, due }));
      if (!outcome.ok) return;
      setAssignee('');
      setTitle('');
      setDue('');
      onDone();
    } finally {
      inFlight.current = false;
    }
  };
  return (
    <form aria-label="补录一件派出去的活" onSubmit={(event) => void submit(event)} className="mt-2 flex max-w-xl flex-col gap-2 rounded-card bg-surface p-3">
      <label className="text-xs text-muted" htmlFor="given-assignee">
        交给谁
      </label>
      <input id="given-assignee" value={assignee} maxLength={50} required autoFocus onChange={(event) => setAssignee(event.target.value)} className="h-11 rounded-control border border-rule bg-surface px-3 text-sm" />
      <label className="text-xs text-muted" htmlFor="given-title">
        什么事
      </label>
      <input id="given-title" value={title} maxLength={200} required onChange={(event) => setTitle(event.target.value)} className="h-11 rounded-control border border-rule bg-surface px-3 text-sm" />
      <label className="text-xs text-muted" htmlFor="given-due">
        截止（可以不填）
      </label>
      {/* No earliest time: a piece entered after the fact is often already due. */}
      <input id="given-due" type="datetime-local" value={due} onChange={(event) => setDue(event.target.value)} className="h-11 rounded-control border border-rule bg-surface px-3 text-sm" />
      <p className="text-xs leading-5 text-muted">补录的活不挂在会话上，对方在聊天里说完成不会提示；到期照常提醒。</p>
      <div className="flex gap-2">
        <button type="submit" className={primaryButton} disabled={assignee.trim() === '' || title.trim() === ''}>
          记下
        </button>
        <button
          type="button"
          className={secondaryButton}
          onClick={(event) => {
            hand(event);
            onDone();
          }}
        >
          不记了
        </button>
      </div>
    </form>
  );
}
