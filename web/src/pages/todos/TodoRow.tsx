import { useState, type MouseEvent } from 'react';
import { Link } from 'react-router';
import type { Changed } from '../../lib/useApi.ts';
import { dueWords, evidenceWords, finishWords, givenWords, isGiven, postponedWords, REASONS, SNOOZE, STATUS_WORDS, tierWords, type Todo, type TodoDetail } from '../../lib/todos.ts';
import { ChannelTag } from '../../shell/parts.tsx';
import { dangerButton, primaryButton, secondaryButton } from '../../shell/styles.ts';

/**
 * One to-do in a list: its title, when it is due (red when overdue), where it came from, how sure the workbench
 * is, and the one or two things the owner can do with it there and then. Saying "not a to-do" opens the five
 * reasons, so that it costs one more press and never a wrong reason.
 *
 * The actions stand beside the words only when the row itself is wide enough - by the nearest container, not by
 * the window: a column of a page is narrow on a wide screen. Otherwise they stand under the words.
 */

const TONES = { overdue: 'text-negative', soon: 'text-data', ok: 'text-muted', none: 'text-muted' } as const;

export function SourceLine({ todo }: { todo: Todo }) {
  const channels = todo.channels.length > 1 ? `${todo.channels.length} 个渠道都收到了` : null;
  return (
    <span className="inline-flex min-w-0 items-center gap-2 text-xs text-muted">
      {todo.channels.map((channel) => (
        <ChannelTag key={channel} channel={channel} />
      ))}
      {todo.conversationTitle !== null ? <span className="max-w-40 truncate">{todo.conversationTitle}</span> : null}
      {todo.senderName !== null && todo.senderName !== '' ? <span>{todo.senderName}</span> : null}
      {channels !== null ? <span>{channels}</span> : null}
      {todo.sourceCount > 1 ? <span>{todo.sourceCount} 条来源</span> : null}
    </span>
  );
}

export function DueLine({ todo, now }: { todo: Todo; now: number }) {
  const due = dueWords(todo.dueAt, todo.dueText, now);
  return (
    <span className={`text-xs ${TONES[due.tone]}`} title={todo.dueText === '' ? undefined : `原文的说法：${todo.dueText}`}>
      {due.words}
    </span>
  );
}

/**
 * Before an act of a row the focus goes to the column the row stands in. The act may rebuild the row in the other
 * column or take it out of the lists, and a button that is gone would leave the focus on the page; on the column
 * it stays where the owner is working, and the next Tab is the first row of it.
 */
const hand = (event: MouseEvent<HTMLButtonElement>) => event.currentTarget.closest<HTMLElement>('[data-stays]')?.focus({ preventScroll: true });
type Act = (path: string, body?: unknown) => Promise<Changed<unknown>>;

/** An act of this row, asked for with the focus handed over first. */
const go = (act: Act, path: string, body?: unknown) => (event: MouseEvent<HTMLButtonElement>) => {
  hand(event);
  void act(path, body);
};

export function TodoRow({
  todo,
  now,
  selected,
  onSelect,
  act,
}: {
  todo: Todo;
  now: number;
  selected: boolean;
  /** Opens this to-do; given the button that was pressed, so that the focus can come back to it when the detail closes. */
  onSelect: (opener: HTMLButtonElement) => void;
  act: Act;
}) {
  const [reasons, setReasons] = useState(false);
  const [snoozing, setSnoozing] = useState(false);
  const [custom, setCustom] = useState('');
  const open = todo.status === 'pending' || todo.status === 'active' || todo.status === 'snoozed';
  // A postponed to-do is one of the confirmed ones: where the others say their state, it says when it comes back.
  const state = postponedWords(todo, now) || STATUS_WORDS[todo.status];
  return (
    <li className={`rounded-card border p-3 ${selected ? 'border-primary' : 'border-transparent'} ${todo.overdue ? 'bg-negative/5' : 'bg-surface'}`}>
      <div className="flex flex-col gap-3 @2xl:flex-row @2xl:items-start @2xl:justify-between">
        <button type="button" onClick={(event) => onSelect(event.currentTarget)} className="min-w-0 flex-1 text-left">
          <span className="line-clamp-2 text-sm font-medium leading-6 text-ink">{todo.title}</span>
          <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            <DueLine todo={todo} now={now} />
            <SourceLine todo={todo} />
            <span className="text-xs text-muted">{state}</span>
            {/* Work given out (2026-12-19) says whom it was given to, and that the other side said it is done: a prompt, never a closing. */}
            {isGiven(todo) ? <span className="text-xs text-ink">{givenWords(todo)}</span> : null}
            {evidenceWords(todo) !== '' ? <span className="text-xs text-data">{evidenceWords(todo)}</span> : null}
            {todo.kind !== '' ? <span className="text-xs text-muted">{todo.kind}</span> : null}
          </span>
          <span className="mt-1 block text-xs text-muted">{tierWords(todo)}</span>
        </button>
        <span className="flex shrink-0 flex-wrap justify-start gap-2 @2xl:justify-end">
          {todo.status === 'pending' ? (
            <button type="button" className={primaryButton} onClick={go(act, `/api/todos/${todo.id}/confirm`)}>
              是
            </button>
          ) : null}
          {open ? (
            <button type="button" className={secondaryButton} onClick={go(act, `/api/todos/${todo.id}/done`)}>
              {finishWords(todo)}
            </button>
          ) : null}
          {todo.status === 'active' || todo.status === 'pending' ? (
            <button type="button" className={secondaryButton} onClick={() => setSnoozing((was) => !was)} aria-expanded={snoozing}>
              延后
            </button>
          ) : null}
          {open ? (
            <button type="button" className={secondaryButton} onClick={() => setReasons((was) => !was)} aria-expanded={reasons}>
              不是
            </button>
          ) : null}
          {todo.status === 'done' || todo.status === 'cancelled' ? (
            <>
              <button type="button" className={secondaryButton} onClick={go(act, `/api/todos/${todo.id}/reopen`)}>
                重开
              </button>
              <button type="button" className={secondaryButton} onClick={go(act, `/api/todos/${todo.id}/undo`)}>
                撤销
              </button>
            </>
          ) : null}
        </span>
      </div>
      {snoozing ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-rule pt-3">
          {SNOOZE.map((one) =>
            one.value === 'pick' ? (
              <span key={one.value} className="inline-flex items-center gap-2">
                <input
                  type="datetime-local"
                  aria-label="选一个时间"
                  value={custom}
                  onChange={(event) => setCustom(event.target.value)}
                  className="h-11 rounded-control border border-rule bg-surface px-2 text-sm"
                />
                <button
                  type="button"
                  className={secondaryButton}
                  disabled={custom === ''}
                  onClick={(event) => {
                    hand(event);
                    void act(`/api/todos/${todo.id}/snooze`, { until: new Date(custom).getTime() });
                  }}
                >
                  到这个时间
                </button>
              </span>
            ) : (
              <button key={one.value} type="button" className={secondaryButton} onClick={go(act, `/api/todos/${todo.id}/snooze`, { until: one.value })}>
                {one.label}
              </button>
            ),
          )}
        </div>
      ) : null}
      {reasons ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-rule pt-3" role="group" aria-label="不是待办的原因">
          {REASONS.map((one) => (
            <button
              key={one.value}
              type="button"
              className={one.value === 'notice' || one.value === 'not_mine' || one.value === 'unrelated' ? dangerButton : secondaryButton}
              onClick={go(act, `/api/todos/${todo.id}/ignore`, { reason: one.value })}
            >
              {one.label}
            </button>
          ))}
        </div>
      ) : null}
      {/* A real link to the to-do, for whoever hears the page: the title button above opens the same sheet. Its name carries the title, so that no two rows have a link of one name. */}
      <Link to={`/todos#${todo.id}`} className="sr-only">
        待办详情：{todo.title}
      </Link>
    </li>
  );
}

/** The detail's list of the messages a to-do came from: each a way into the conversation it was said in. */
export function SourceMessages({ detail }: { detail: TodoDetail }) {
  return (
    <ul className="divide-y divide-rule">
      {detail.sources.map((source) => (
        <li key={`${source.messageId}-${source.role}`} className="py-2">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
            <ChannelTag channel={source.channel} />
            <Link to={`/c/${source.conversationId}`} className="underline underline-offset-4">
              {source.conversationTitle}
            </Link>
            <span>{source.senderName}</span>
            <span>{new Date(source.sentAt).toLocaleString('zh-CN', { hour12: false })}</span>
            <span>{source.role === 'origin' ? '主来源' : source.role === 'duplicate' ? '重复来源' : source.role === 'manual' ? '手工挂上的' : '完成的证据'}</span>
          </div>
          <p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-ink">{source.text}</p>
        </li>
      ))}
    </ul>
  );
}
