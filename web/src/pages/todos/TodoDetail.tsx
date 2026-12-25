import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { apiGet } from '../../lib/api.ts';
import type { Changed } from '../../lib/useApi.ts';
import { evidenceWords, finishWords, givenWords, isGiven, mergeChoices, mergeLabel, REASONS, reasonWords, SNOOZE, STATUS_WORDS, tierWords, type Todo, type TodoDetail } from '../../lib/todos.ts';
import { SourceMessages } from './TodoRow.tsx';
import { BlockError, Loading } from '../../shell/States.tsx';
import { dangerButton, primaryButton, secondaryButton } from '../../shell/styles.ts';

/**
 * One to-do in full: what it asks for, what is to be handed over and to whom, the sentence it rests on, the
 * messages it came from, and what has happened to it. It is read again whenever `seen` goes up - after an act of
 * the owner's, or when the stream says something changed - so that it never shows a to-do as it was. A title or a
 * due time being typed is kept across such a reading: only what the owner has not touched follows the new reading.
 * Saving sends only what was changed, so that mending a typo in the title does not touch the due time or the words
 * the message said of it.
 *
 * It stands inside the sheet that the page of to-dos opens over its lists: the sheet has the heading and the way
 * out, so this brings only what there is to read and to do, and its padding.
 *
 * Work the owner gave out (2026-12-19) says whom it was given to. When the person it was given to says it is done,
 * that word is shown here with a way into the conversation where it was said: it is a prompt to the owner, and the
 * loop is closed only by his own button, called closing the loop there.
 */
const OPEN: string[] = ['pending', 'active', 'snoozed'];
const CLOSED: string[] = ['done', 'cancelled'];

/** The value a field of date and time takes for a moment: local time, to the minute. */
const fieldOf = (at: number) => new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0, 16);

/** The frame of the content of the sheet: it can take the focus, and has no ring of its own. */
const FRAME = { tabIndex: -1, className: 'flex flex-col gap-4 p-4 outline-none' } as const;

export function TodoDetailPanel({
  id,
  todos,
  seen,
  onSelect,
  onRetry,
  act,
}: {
  id: number;
  todos: Todo[];
  seen: number;
  onSelect: (id: number) => void;
  /** Reads this to-do again: the way to try again when it did not come. */
  onRetry: () => void;
  act: (path: string, body?: unknown, method?: 'POST' | 'PATCH') => Promise<Changed<unknown>>;
}) {
  const [detail, setDetail] = useState<TodoDetail | null>(null);
  const [failure, setFailure] = useState(false);
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [into, setInto] = useState('');
  // What the owner has typed since the to-do was last read, and so is not to be overwritten by a new reading of it.
  const typed = useRef<{ id: number | null; title: boolean; due: boolean }>({ id: null, title: false, due: false });
  const root = useRef<HTMLDivElement>(null);
  /**
   * An act inside the sheet. The focus goes to the content of the sheet first: the block that held the pressed
   * button may go with the to-do's new state, and the focus must not fall to the page behind the sheet.
   */
  const after = (work: () => unknown) => () => {
    root.current?.focus({ preventScroll: true });
    void work();
  };

  useEffect(() => {
    if (id !== typed.current.id) typed.current = { id, title: false, due: false };
    let live = true;
    apiGet<TodoDetail>(`/api/todos/${id}`)
      .then((data) => {
        if (!live) return;
        setDetail(data);
        setFailure(false);
        if (!typed.current.title) setTitle(data.title);
        if (!typed.current.due) setDue(data.dueAt === null ? '' : fieldOf(data.dueAt));
      })
      .catch(() => {
        if (live) setFailure(true);
      });
    return () => {
      live = false;
    };
  }, [id, seen]);

  if (failure) {
    return (
      <div ref={root} {...FRAME}>
        <BlockError failure={{ kind: 'broken', title: '没读到这条待办', detail: '可以再试一次。' }} onRetry={() => after(onRetry)()} />
      </div>
    );
  }
  if (detail === null || detail.id !== id) {
    return (
      <div ref={root} {...FRAME}>
        <Loading rows={4} />
      </div>
    );
  }

  const open = OPEN.includes(detail.status);
  // Only what is given as this one is can be merged into: work given out never with a to-do of the owner's own, and one
  // person's work never with another's (the workbench refuses both; found in review on 2026-12-19).
  const others = mergeChoices(detail, todos);
  // The one chosen to merge into, if it is still among them: a choice does not outlive the to-do chosen.
  const chosen = others.find((one) => String(one.id) === into);
  const dueChanged = due !== (detail.dueAt === null ? '' : fieldOf(detail.dueAt));
  const save = () => {
    // Only what was changed is sent: the due time and its wording are left alone when only the title was mended.
    const body: { title?: string; dueAt?: number | null; dueText?: string } = {};
    if (title !== detail.title) body.title = title;
    if (dueChanged) {
      body.dueAt = due === '' ? null : new Date(due).getTime();
      body.dueText = '';
    }
    if (Object.keys(body).length === 0) return Promise.resolve(null);
    return act(`/api/todos/${detail.id}`, body, 'PATCH').then((outcome) => {
      if (outcome.ok) typed.current = { id, title: false, due: false };
      return outcome;
    });
  };
  const merge = () =>
    act(`/api/todos/${detail.id}/merge`, { into: Number(into) }).then((outcome) => {
      // What is left is the other one: it is opened in this one's place, and the choice is gone with the merge.
      if (outcome.ok) {
        setInto('');
        onSelect(Number(into));
      }
      return outcome;
    });

  return (
    <div ref={root} {...FRAME}>
      <h3 className="text-base font-medium leading-6 text-ink">{detail.title}</h3>
      {isGiven(detail) ? <p className="text-sm text-ink">{givenWords(detail)}</p> : null}
      {evidenceWords(detail) !== '' ? <p className="text-sm text-data">{evidenceWords(detail)}</p> : null}
      <p className="text-xs text-muted">
        {STATUS_WORDS[detail.status]} · {tierWords(detail)}
        {detail.mergedInto !== null ? ` · 已并进第 ${detail.mergedInto} 条` : ''}
        {detail.dismissedReason !== '' ? ` · ${reasonWords(detail.dismissedReason)}` : ''}
      </p>
      {detail.detail !== '' ? <p className="whitespace-pre-wrap text-sm leading-6">{detail.detail}</p> : null}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
        {detail.deliverable !== '' ? (
          <>
            <dt className="text-muted">要交的东西</dt>
            <dd>{detail.deliverable}</dd>
          </>
        ) : null}
        {detail.deliverTo !== '' ? (
          <>
            <dt className="text-muted">交给谁</dt>
            <dd>{detail.deliverTo}</dd>
          </>
        ) : null}
        {detail.basis !== '' ? (
          <>
            <dt className="text-muted">依据原句</dt>
            <dd className="whitespace-pre-wrap">{detail.basis}</dd>
          </>
        ) : null}
      </dl>

      {/* Changing a to-do is for one that is still open: the workbench refuses it for a finished or cancelled one. */}
      {open ? (
        <form
          className="flex flex-col gap-2 border-t border-rule pt-3"
          onSubmit={(event) => {
            event.preventDefault();
            after(save)();
          }}
        >
          <label className="text-xs text-muted" htmlFor="todo-title">
            标题
          </label>
          <input
            id="todo-title"
            value={title}
            onChange={(event) => {
              typed.current.title = true;
              setTitle(event.target.value);
            }}
            maxLength={200}
            className="h-11 rounded-control border border-rule bg-surface px-3 text-sm"
          />
          <label className="text-xs text-muted" htmlFor="todo-due">
            截止（改了时间，原来那句说法就不再跟着显示）
          </label>
          <input
            id="todo-due"
            type="datetime-local"
            value={due}
            onChange={(event) => {
              typed.current.due = true;
              setDue(event.target.value);
            }}
            className="h-11 rounded-control border border-rule bg-surface px-3 text-sm"
          />
          <div className="flex flex-wrap gap-2">
            <button type="submit" className={primaryButton} disabled={title.trim() === '' || (title === detail.title && !dueChanged)}>
              保存修改
            </button>
            <button type="button" className={secondaryButton} onClick={after(() => act(`/api/todos/${detail.id}/done`))}>
              {finishWords(detail)}
            </button>
          </div>
        </form>
      ) : null}
      {CLOSED.includes(detail.status) ? (
        <div className="flex flex-wrap gap-2 border-t border-rule pt-3">
          <button type="button" className={secondaryButton} onClick={after(() => act(`/api/todos/${detail.id}/reopen`))}>
            重开
          </button>
          <button type="button" className={secondaryButton} onClick={after(() => act(`/api/todos/${detail.id}/undo`))}>
            撤销
          </button>
        </div>
      ) : null}

      {detail.status === 'pending' || detail.status === 'active' ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-rule pt-3">
          <span className="text-xs text-muted">延后到</span>
          {SNOOZE.filter((one) => one.value !== 'pick').map((one) => (
            <button key={one.value} type="button" className={secondaryButton} onClick={after(() => act(`/api/todos/${detail.id}/snooze`, { until: one.value }))}>
              {one.label}
            </button>
          ))}
        </div>
      ) : null}

      {open ? (
        <div className="flex flex-col gap-2 border-t border-rule pt-3">
          <span className="text-xs text-muted">不是待办（选一个原因）</span>
          <div className="flex flex-wrap gap-2">
            {REASONS.map((one) => (
              <button key={one.value} type="button" className={secondaryButton} onClick={after(() => act(`/api/todos/${detail.id}/ignore`, { reason: one.value }))}>
                {one.label}
              </button>
            ))}
          </div>
          {others.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <select aria-label="并进另一条" value={into} onChange={(event) => setInto(event.target.value)} className="h-11 w-full min-w-0 rounded-control border border-rule bg-surface px-2 text-sm">
                <option value="">并进另一条…</option>
                {others.map((one) => (
                  <option key={one.id} value={one.id}>
                    {mergeLabel(one)}
                  </option>
                ))}
              </select>
              <button type="button" className={dangerButton} disabled={into === '' || chosen === undefined} onClick={after(merge)}>
                合并
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="border-t border-rule pt-3">
        <h3 className="text-sm font-medium">来源消息</h3>
        <SourceMessages detail={detail} />
      </div>
      <div className="border-t border-rule pt-3">
        <h3 className="text-sm font-medium">发生过什么</h3>
        <ul className="mt-1 divide-y divide-rule text-xs text-muted">
          {detail.events.flatMap((event, index) =>
            event.message === null
              ? [
                  <li key={index} className="flex justify-between gap-3 py-1">
                    <span>{event.action}{event.reason === '' ? '' : ` · ${event.reason}`}</span>
                    <span>{new Date(event.at).toLocaleString('zh-CN', { hour12: false })}</span>
                  </li>,
                ]
              : [
                  // The other side's word, and where it was said.
                  <li key={index} className="flex justify-between gap-3 py-1">
                    <span>
                      {event.reason}
                      <Link to={`/c/${event.message.conversationId}`} className="ml-2 underline underline-offset-4">
                        {event.message.conversationTitle}
                      </Link>
                      <span className="ml-2">{event.message.senderName}</span>
                    </span>
                    <span>{new Date(event.message.sentAt).toLocaleString('zh-CN', { hour12: false })}</span>
                  </li>,
                  <li key={`${index}-said`} className="whitespace-pre-wrap pb-2 text-sm leading-6 text-ink">
                    {event.message.text}
                  </li>,
                ],
          )}
        </ul>
      </div>
    </div>
  );
}
