import { useRef, useState, type RefObject } from 'react';
import { Link } from 'react-router';
import { apiGet } from '../../lib/api.ts';
import { sessionEnded } from '../../lib/failure.ts';
import { formatDay, formatWhen } from '../../lib/format.ts';
import { useSession } from '../../lib/session.tsx';
import type { ApiState } from '../../lib/useApi.ts';
import type { AskOverview } from '../../lib/ask.ts';

/**
 * The questions that were asked, the newest first, by day (2026-12-22). Each is one link of two lines: what it is
 * called (the first thirty characters of what was asked), and when it was last asked, how many turns it holds, and
 * whether one is being answered. The newest hundred come with the page; 「更早的」 asks for the hundred before them.
 */

type Row = AskOverview['threads'][number];

const ITEM = 'flex min-h-11 flex-col justify-center rounded-card px-3 py-1.5';
const ITEM_IDLE = 'text-muted transition-colors hover:text-ink';
const ITEM_ACTIVE = 'bg-active text-ink';

/** What a question is called in the list: one line, thirty characters at the most. */
const titleOf = (row: Row) => ([...row.title].length > 30 ? `${[...row.title].slice(0, 30).join('')}…` : row.title);

/** How the last turn of a question stands, in the words of the list. */
const standing = (row: Row): string => (row.last.status === 'working' ? '正在答 · ' : row.last.status === 'waiting' ? '排队中 · ' : '');

export function History({ overview, openId, now, listRef }: { overview: ApiState<AskOverview>; openId: number | null; now: number; listRef: RefObject<HTMLElement | null> }) {
  const { refresh } = useSession();
  // The questions older than the newest hundred, as 「更早的」 asked for them, and whether more are had.
  const [older, setOlder] = useState<{ rows: Row[]; more: boolean }>({ rows: [], more: false });
  const reading = useRef(false);
  // A question that came back into the newest hundred (a new turn in it) is not listed twice.
  const first = overview.data?.threads ?? [];
  const known = new Set(first.map((row) => row.id));
  const rows = [...first, ...older.rows.filter((row) => !known.has(row.id))];
  const more = older.rows.length > 0 ? older.more : (overview.data?.more ?? false);
  const last = rows.at(-1);

  const earlier = async () => {
    if (reading.current || !more || last === undefined) return;
    reading.current = true;
    try {
      const page = await apiGet<AskOverview>(`/api/ask?before=${last.id}`);
      setOlder((prev) => ({ rows: [...prev.rows, ...page.threads.filter((row) => !prev.rows.some((one) => one.id === row.id))], more: page.more }));
    } catch (err) {
      // A session that ended is the sign-in page's business; anything else is left to the next press.
      if (sessionEnded(err)) void refresh();
    } finally {
      reading.current = false;
    }
  };

  // The questions by the day of their last turn, the newest day first.
  const days: { day: string; rows: Row[] }[] = [];
  for (const row of rows) {
    const day = formatDay(row.updatedAt, now);
    if (days.at(-1)?.day === day) days.at(-1)?.rows.push(row);
    else days.push({ day, rows: [row] });
  }

  return (
    <nav aria-label="问过的问题" ref={listRef} tabIndex={-1} className="outline-none">
      {overview.data === null ? (
        <p className="px-3 py-2 text-sm text-muted">{overview.failed ? '历史没有读到。' : '正在读取。'}</p>
      ) : rows.length === 0 ? (
        <p className="px-3 py-2 text-sm text-muted">还没有问过。</p>
      ) : (
        days.map((group) => (
          // The name of the day stays at the top of the column while its questions pass under it.
          <section key={group.day} aria-label={group.day}>
            <h3 className="sticky top-0 bg-surface px-3 py-1 text-xs leading-5 text-muted">{group.day}</h3>
            <ul>
              {group.rows.map((row) => (
                <li key={row.id}>
                  <Link to={`/ask#thread=${row.id}`} aria-current={row.id === openId ? 'page' : undefined} className={`${ITEM} ${row.id === openId ? ITEM_ACTIVE : ITEM_IDLE}`}>
                    <span className="truncate text-sm">{titleOf(row)}</span>
                    <span className="truncate text-xs tabular-nums">
                      {standing(row)}
                      {formatWhen(row.updatedAt, now)} · {row.turns} 轮
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
      {more && (
        <button type="button" onClick={() => void earlier()} aria-disabled={reading.current || undefined} className="-mx-2 mb-2 h-11 px-2 text-sm text-muted hover:bg-active hover:text-ink md:h-9">
          更早的
        </button>
      )}
    </nav>
  );
}
