import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { STREAM_OPENED } from '../../lib/eventStream.ts';
import { countUnit } from '../../lib/format.ts';
import { firstPageOutstanding } from '../../lib/pager.ts';
import { useApi, useChange, useMinuteRefresh, usePager, useRefreshOn, useWholeList, type ApiState, type Changed } from '../../lib/useApi.ts';
import { failedListFailure, isGiven, isWaiting, refusalWords, type Todo, type TodoOverview } from '../../lib/todos.ts';
import { MakeGiven } from './MakeGiven.tsx';
import { TodoDetailPanel } from './TodoDetail.tsx';
import { TodoRow } from './TodoRow.tsx';
import { PageHeader } from '../../shell/PageHeader.tsx';
import { Dialog } from '../../shell/Dialog.tsx';
import { BlockError, EmptyLine, Loading } from '../../shell/States.tsx';
import { secondaryButton } from '../../shell/styles.ts';

/**
 * The page of to-dos. What matters most stands side by side, each whole: the confirmed to-dos on the left - the
 * postponed ones among them, said so where they stand - and the ones waiting to be confirmed on the right. Both
 * columns are one reading of the open to-dos, so that what the owner does on one row is seen at once by the other
 * column, by the figures above and by the number in the navigation. What is finished is folded under the two until
 * it is asked for. A to-do that is opened stands over the page as a sheet, and the focus comes back to its row.
 * The two stand side by side from a main of 896 pixels (a laptop's window); under that, one above the other.
 *
 * Work the owner gave out (2026-12-19) waits with the others for his yes, said so on its row; confirmed, it stands
 * in a third list on the right, where one can also be entered by hand. It is his to keep track of, not to do: it is
 * in none of the figures above, which count what he has to do. The third list stands under the two from a laptop's
 * window in and beside them from a wide screen (1152 pixels of main); under a laptop's window, one above the other.
 */
const EVENTS = ['todo.new', 'todo.due', 'todo.changed', 'todo.evidence', STREAM_OPENED];
const keyOf = (todo: Todo) => String(todo.id);

type Act = (path: string, body?: unknown, method?: 'POST' | 'PATCH') => Promise<Changed<unknown>>;
/** Opens a to-do, and keeps the button that opened it for the focus to come back to. */
type Open = (id: number, opener: HTMLButtonElement) => void;

/**
 * One column: a whole list under its title, with how many it holds. What came the time before stays while it is
 * read again; a reading that failed is said once by the page, above the two. `action` is the one thing that can be
 * done about the list as a whole, at the right of its title; `under` is what opens there when it is asked for.
 */
function Column({ title, todos, state, empty, selected, onOpen, act, now, action, under }: { title: string; todos: Todo[]; state: ApiState<Todo[]>; empty: string; selected: number | null; onOpen: Open; act: Act; now: number; action?: ReactNode; under?: ReactNode }) {
  return (
    // The rows judge their own width by this container, not by the window; and it is where the focus goes when an act of a row is pressed (`data-stays`).
    <section aria-label={title} data-stays tabIndex={-1} className="@container min-w-0 outline-none">
      {/* The title's row is as tall in every list, with an action or without, so that the first rows of the lists stand on one line. */}
      <div className="flex min-h-9 items-center justify-between gap-3">
        <h2 className="text-base font-medium">
          {title}
          {state.data !== null ? <span className="ml-2 text-sm font-normal text-muted">{countUnit(todos.length, '件')}</span> : null}
        </h2>
        {action}
      </div>
      {under}
      <div className="mt-2">
        {state.data === null ? (
          state.failed ? null : (
            <Loading rows={4} />
          )
        ) : todos.length === 0 ? (
          <EmptyLine>{empty}</EmptyLine>
        ) : (
          <ul className="flex flex-col gap-2">
            {todos.map((todo) => (
              <TodoRow key={todo.id} todo={todo} now={now} selected={selected === todo.id} onSelect={(opener) => onOpen(todo.id, opener)} act={act} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

/** The finished, cancelled and expired to-dos, a page at a time, read only while they are unfolded - and read again with the rest of the page. */
function ClosedList({ act, register, selected, onOpen, now }: { act: Act; register: (reload: () => void) => void; selected: number | null; onOpen: Open; now: number }) {
  const pager = usePager<Todo>('/api/todos?status=closed', keyOf, 30);
  useEffect(() => {
    register(() => pager.reload());
    return () => register(() => {});
  }, [pager.reload, register]);
  return (
    // Where the focus goes when an act of one of these rows is pressed, as the columns are.
    <div data-stays tabIndex={-1} className="mt-4 outline-none">
      {pager.failure !== null ? <BlockError failure={failedListFailure({ data: pager.items, failure: pager.failure })} onRetry={pager.reload} /> : null}
      {/* A first page that did not come is the error alone: it is not a list with nothing in it. */}
      {firstPageOutstanding(pager) ? (
        <Loading rows={3} />
      ) : pager.failure !== null && pager.items.length === 0 ? null : pager.items.length === 0 ? (
        <EmptyLine>这里现在一条也没有。</EmptyLine>
      ) : (
        <ul className="flex flex-col gap-2">
          {pager.items.map((todo) => (
            <TodoRow key={todo.id} todo={todo} now={now} selected={selected === todo.id} onSelect={(opener) => onOpen(todo.id, opener)} act={act} />
          ))}
        </ul>
      )}
      {pager.next !== null ? (
        <div className="mt-3 flex justify-center">
          <button type="button" className={secondaryButton} onClick={pager.loadMore} aria-busy={pager.loading}>
            {pager.loading ? '正在读取' : '加载更多'}
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function TodosPage() {
  // The open to-dos in one reading: the two columns are cut out of it, so they always tell of the same moment.
  const open = useWholeList<Todo>('/api/todos');
  const overview = useApi<TodoOverview>('/api/todos/overview');
  const change = useChange();
  const [selected, setSelected] = useState<number | null>(null);
  // Goes up whenever the open detail is to be read again: after an act, or when the stream says something changed.
  const [seen, setSeen] = useState(0);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [closedShown, setClosedShown] = useState(false);
  // Whether the form that enters work given out by hand is open, and the way in that opened it, for the focus to come back to.
  const [entering, setEntering] = useState(false);
  const addGiven = useRef<HTMLButtonElement>(null);
  // The button of the row that opened the detail, kept with the number of the to-do it opened.
  const opener = useRef<{ id: number; element: HTMLButtonElement } | null>(null);
  // What the focus comes back to when the sheet closes; decided as it closes.
  const backTo = useRef<HTMLElement | null>(null);
  // The element the focus came back to as the sheet last closed, to see whether a reading of the lists took it away.
  const back = useRef<HTMLElement | null>(null);
  // The finished ones read themselves again while they are unfolded; the list on the page puts its way of being read again here.
  const closedReload = useRef<() => void>(() => {});
  const register = useCallback((reload: () => void) => {
    closedReload.current = reload;
  }, []);

  // A link may name a to-do in the address ("#12"): it is opened, wherever it is in the list.
  const location = useLocation();
  useEffect(() => {
    const named = Number(location.hash.slice(1));
    if (location.hash !== '' && Number.isInteger(named) && named > 0) setSelected(named);
  }, [location.hash]);

  const reload = useCallback(() => {
    open.reload();
    overview.reload();
    closedReload.current();
  }, [open.reload, overview.reload]);
  useRefreshOn(EVENTS, () => {
    reload();
    setSeen((count) => count + 1);
  });
  useMinuteRefresh(() => {
    reload();
    setSeen((count) => count + 1);
  });

  const act = useCallback(
    async (path: string, body?: unknown, method: 'POST' | 'PATCH' = 'POST') => {
      const outcome = await change.run(method, path, body ?? {});
      if (outcome.ok) {
        // The columns and the figures are read again; the open detail is read again too, and stays open.
        setRefusal(null);
        reload();
        setSeen((count) => count + 1);
      } else {
        const said = refusalWords(outcome.error);
        setRefusal(said ?? `${outcome.failure.title}：${outcome.failure.detail}`);
        // The words for a wrong state or a missing row say the list was updated; make that true.
        if (said !== null) {
          reload();
          setSeen((count) => count + 1);
        }
      }
      return outcome;
    },
    [change.run, reload],
  );
  /** The form of entry by hand is over, one way or the other: it folds, and the focus goes on to the way in that stands again. */
  const foldEntry = () => {
    setEntering(false);
    // The form is still on screen as this is told; the button is in its place after the next drawing.
    requestAnimationFrame(() => addGiven.current?.focus({ preventScroll: true }));
  };
  const onOpen: Open = (id, element) => {
    opener.current = { id, element };
    setSelected(id);
  };
  /**
   * Closes the sheet. The focus comes back to the button that opened this to-do, if it is still in the page and
   * opened this very one; else to that to-do's own row, wherever it stands now (it may have moved to the other
   * column, or have been opened from an address); else to the first column - never to the page behind.
   */
  const close = () => {
    const id = selected;
    const mine = opener.current;
    if (mine !== null && mine.id === id && mine.element.isConnected) backTo.current = mine.element;
    else backTo.current = document.querySelector<HTMLButtonElement>(`a[href="/todos#${id}"]`)?.closest('li')?.querySelector<HTMLButtonElement>('button') ?? document.querySelector<HTMLElement>('[data-stays]');
    back.current = backTo.current;
    setSelected(null);
  };
  // A to-do finished in the sheet, and the sheet closed before the lists were read again: the focus came back to a
  // row that the reading then takes away, and it would fall to the page. It goes to the column instead.
  useEffect(() => {
    if (back.current !== null && !back.current.isConnected && document.activeElement === document.body) {
      document.querySelector<HTMLElement>('[data-stays]')?.focus({ preventScroll: true });
      back.current = null;
    }
  }, [open.data]);

  const openTodos = open.data ?? [];
  // A postponed to-do is one of the confirmed ones, so it stands with them and not apart. Work given out waits with
  // the others for the owner's yes; confirmed, it stands apart: it is his to keep track of, not to do.
  // Cut by whether the owner said yes, not by status alone: a piece put off before he said yes still waits with the others (found in review).
  const mine = openTodos.filter((one) => !isWaiting(one) && !isGiven(one));
  const waiting = openTodos.filter((one) => isWaiting(one));
  const given = openTodos.filter((one) => !isWaiting(one) && isGiven(one));
  const digest = overview.data?.digest;
  const counts = overview.data?.counts;
  const now = Date.now();

  return (
    <div className="mx-auto flex w-full max-w-[96rem] flex-col gap-4 p-4">
      <PageHeader title="待办" />
      <section aria-label="待办概况" className="grid grid-cols-3 gap-3">
        {[
          { label: '待确认', value: counts?.pending },
          { label: '今天到期', value: counts?.today },
          { label: '逾期', value: counts?.overdue },
        ].map((one) => (
          <div key={one.label} className="rounded-card bg-surface p-4">
            <div className="text-xs text-muted">{one.label}</div>
            <div className={`mt-1 text-2xl tabular-nums ${one.label === '逾期' && (one.value ?? 0) > 0 ? 'text-negative' : 'text-data'}`}>{one.value ?? '—'}</div>
          </div>
        ))}
      </section>
      {digest !== null && digest !== undefined && digest.text !== '' ? <p className="rounded-card bg-surface p-3 text-sm text-muted">{digest.text}</p> : null}
      {refusal !== null ? (
        <p role="alert" className="rounded-card bg-surface p-3 text-sm text-negative">
          {refusal}
        </p>
      ) : null}
      {/* The two columns are one reading, so a reading that failed is said once, for both; what came the time before stays under it. */}
      {open.failed ? (
        <div className="rounded-card bg-surface p-2">
          <BlockError failure={failedListFailure(open)} onRetry={open.reload} />
        </div>
      ) : null}
      <div className="grid grid-cols-1 items-start gap-4 @4xl:grid-cols-2 @6xl:grid-cols-3">
        <Column title="待办" todos={mine} state={open} empty="现在没有进行中的待办。" selected={selected} onOpen={onOpen} act={act} now={now} />
        <Column title="待确认" todos={waiting} state={open} empty="没有等着确认的。" selected={selected} onOpen={onOpen} act={act} now={now} />
        {/* Work given out stands under the two from a laptop's window in, and beside them from a wide screen in. The way in is at the right of its title, and the form opens under the title. */}
        <div className="min-w-0 @4xl:col-span-2 @6xl:col-span-1">
          <Column
            title="我派出去的"
            todos={given}
            state={open}
            empty="没有派出去还没闭环的活。"
            selected={selected}
            onOpen={onOpen}
            act={act}
            now={now}
            action={entering ? undefined : <button type="button" className={secondaryButton} ref={addGiven} onClick={() => setEntering(true)}>补录一件</button>}
            under={entering ? <MakeGiven act={act} onDone={foldEntry} /> : null}
          />
        </div>
      </div>
      <section aria-label="已完成、已取消、已过期" className="rounded-card bg-surface p-4">
        <button type="button" className={secondaryButton} aria-expanded={closedShown} onClick={() => setClosedShown((was) => !was)}>
          已完成、已取消、已过期
        </button>
        <p className="mt-3 text-xs leading-5 text-muted">
          撤销和重开限三十天内。消息详情里也可以
          <Link to="/inbox" className="underline underline-offset-4">
            由此新建待办
          </Link>
          。
        </p>
        {closedShown ? <ClosedList act={act} register={register} selected={selected} onOpen={onOpen} now={now} /> : null}
      </section>
      {selected !== null ? (
        <Dialog label="待办详情" labelShown side onClose={close} closeTo={backTo}>
          <TodoDetailPanel id={selected} todos={openTodos} seen={seen} onSelect={setSelected} onRetry={() => setSeen((count) => count + 1)} act={act} />
        </Dialog>
      ) : null}
    </div>
  );
}
