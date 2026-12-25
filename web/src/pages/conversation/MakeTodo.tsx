import { useState } from 'react';
import { Link } from 'react-router';
import { bodyOf } from '../../lib/messages.ts';
import type { Message } from '../../lib/types.ts';
import { useChange } from '../../lib/useApi.ts';
import type { TodoDetail } from '../../lib/todos.ts';
import { secondaryButton } from '../../shell/styles.ts';

/**
 * "由此新建待办" on a message's own page: makes a to-do of it, with the first forty characters of what was said
 * as its title, and says so with a way to the page of to-dos. The message is never sent anywhere for this.
 */
export function MakeTodo({ message }: { message: Message }) {
  const change = useChange();
  const [made, setMade] = useState<number | null>(null);
  const title = bodyOf(message).replace(/\s+/gu, ' ').trim().slice(0, 40) || '由消息新建待办';
  if (made !== null) {
    return (
      <p className="mt-3 text-sm">
        已加成待办。
        <Link to={`/todos#${made}`} className="ml-2 underline underline-offset-4">
          去看待办页
        </Link>
      </p>
    );
  }
  return (
    <div className="mt-3 flex items-center gap-3">
      <button
        type="button"
        className={secondaryButton}
        aria-busy={change.busy}
        onClick={() => {
          void change.run<TodoDetail>('POST', '/api/todos', { title, messageId: message.id }).then((outcome) => {
            if (outcome.ok) setMade(outcome.data.id);
          });
        }}
      >
        由此新建待办
      </button>
      {change.failure !== null ? <span className="text-xs text-negative">{change.failure.title}</span> : null}
    </div>
  );
}
