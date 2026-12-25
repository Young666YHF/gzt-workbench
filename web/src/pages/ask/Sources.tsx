import { Fragment, type ReactNode } from 'react';
import { Link } from 'react-router';
import { toHash } from '../../lib/hashState.ts';
import { formatWhen } from '../../lib/format.ts';
import { DAY_MISS_WORDS, FACT_GROUPS, REVOKED_WORDS, hadDayMiss, isFixed, isLookup, lookedAt, lookupSources, scopeWords, searchedWords, toDoWords, type AskTurn, type FactRow, type MessageRowOf, type TodoSource } from '../../lib/ask.ts';
import { Avatar, ChannelTag } from '../../shell/parts.tsx';

/**
 * The sources of an answer of the asking page (2026-12-22): a number in the text, which is a button that goes to the
 * row it names, and the rows themselves. A row is one whole link: a message leads to its conversation, opened around
 * it, from this page and back to the question and the turn; a to-do leads to the to-do.
 *
 * What is shown of a source is read as it stands now, never from what was kept with the turn: a message that was taken
 * back says so, and says nothing of what it said.
 */

/** The id of the row a number of an answer names. */
export const rowId = (turn: number, n: number) => `source-${turn}-${n}`;

/** The row of a source that was last led away from, by its question and its turn. */
let ledFrom: { thread: number; turn: number; n: number } | null = null;
/** A row was led away from: the way back puts the focus on it. */
export function rowLedFrom(thread: number, turn: number, n: number | undefined) {
  if (n !== undefined) ledFrom = { thread, turn, n };
}
/** What row was last led away from, in a question and a turn; null when there was none. */
export const ledFromRow = () => ledFrom;

/** The mark of a source in an answer: a small blue number under a line, said as 「出处 2」. On a phone its reach is forty-four high and twenty-four wide at the least, in the room the lines leave each other (taken back with a margin), so that the line it stands in stays as it was. */
export function SourceMark({ numbers, onGo }: { numbers: number[]; onGo: (n: number) => void }) {
  return (
    <Fragment>
      {numbers.map((n, at) => (
        // A room of its own between two numbers on a phone: eight pixels at the least.
        <Fragment key={n}>
          {at > 0 && ' '}
          <button
            type="button"
            aria-label={`出处 ${n}`}
            onClick={() => onGo(n)}
            className="-mx-0.5 -my-2 inline-block min-h-11 min-w-6 px-0.5 py-2 text-sm text-data underline underline-offset-4 hover:bg-active md:-my-0 md:min-h-0 md:min-w-0 md:py-0"
          >
            {n}
          </button>
        </Fragment>
      ))}
    </Fragment>
  );
}

/** A row of a source: where a number of the answer leads, drawn with an edge for a moment after it was led to. */
function Row({ turn, n, highlight, children }: { turn: AskTurn; n: number; highlight: number | null; children: ReactNode }) {
  return (
    <div id={rowId(turn.id, n)} tabIndex={-1} className={`rounded-control outline-none ${highlight === n ? 'ring-2 ring-primary' : ''}`}>
      {children}
    </div>
  );
}



/** Of a to-do, the fields its row shows. */
type ToDoRowOf = Pick<TodoSource, 'id' | 'title' | 'status' | 'dueText' | 'assignee'>;

/** A message as a row, as a row of the feed is: who sent it, where, when, and the beginning of what it said. */
function MessageRow({ row, turn, now }: { row: MessageRowOf; turn: AskTurn; now: number }) {
  return (
    <Link to={`/c/${row.conversationId}${toHash({ thread: String(turn.threadId), turn: String(turn.id), around: String(row.id), from: '/ask' })}`} onClick={() => rowLedFrom(turn.threadId, turn.id, row.n)} className="flex min-h-11 gap-3 px-3 py-2 hover:bg-active">
      <Avatar id={row.conversationId} name={row.sender} className="mt-0.5 hidden size-7 text-xs md:block" />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className="min-w-0 max-w-[60%] truncate text-sm font-medium">{row.sender === '' ? '（没有名字）' : row.sender}</span>
          <ChannelTag channel={row.channel} />
          {row.convType !== 'single' && <span className="min-w-0 truncate text-xs text-muted">{row.conversationTitle}</span>}
          <span className="ml-auto shrink-0 text-xs text-muted">{formatWhen(row.sentAt, now)}</span>
        </span>
        {/* Two lines of what it said; a message that was taken back says so, and nothing of what it said. */}
        <span className={`mt-0.5 line-clamp-2 block text-sm leading-5 break-words ${row.revoked ? 'text-muted' : ''}`}>{row.revoked ? REVOKED_WORDS : row.text}</span>
      </span>
    </Link>
  );
}

/** A to-do as a row: what it is, how it stands, and by when. It leads to the to-do; `said` is a second line under it. */
function ToDoRow({ row, said }: { row: ToDoRowOf; said?: ReactNode }) {
  return (
    <Link to={`/todos#${row.id}`} className="flex min-h-11 items-center gap-3 px-3 py-2 hover:bg-active">
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{row.title}</span>
        {said}
      </span>
      <span className="shrink-0 text-xs text-muted">{toDoWords(row)}</span>
    </Link>
  );
}

/** One line of the facts a summary was written from. */
function Fact({ fact, turn, now, highlight }: { fact: FactRow; turn: AskTurn; now: number; highlight: number | null }) {
  if (fact.kind === 'numbers') return null;
  if (fact.kind === 'message') {
    return (
      <Row turn={turn} n={fact.n} highlight={highlight}>
        <MessageRow row={fact} turn={turn} now={now} />
      </Row>
    );
  }
  // A piece of work given out that was answered: the to-do, and under it what the other side said (the message it was said in).
  const answered = fact.kind === 'evidence' ? fact.message : null;
  return (
    <Row turn={turn} n={fact.n} highlight={highlight}>
      <ToDoRow
        row={fact}
        said={
          answered === null ? undefined : (
            <span className="block truncate text-xs text-muted">{answered.revoked ? REVOKED_WORDS : `${answered.sender}：${answered.text}`}</span>
          )
        }
      />
    </Row>
  );
}

/** The heading of a group of sources that stands closed until it is opened; forty-four high under a finger. */
function Group({ name, children }: { name: string; children: ReactNode }) {
  return (
    <details className="border-t border-rule">
      <summary className="min-h-11 cursor-pointer py-2.5 text-xs text-muted hover:text-ink md:min-h-0 md:py-2">{name}</summary>
      <ul className="divide-y divide-rule pb-1">{children}</ul>
    </details>
  );
}

/** The most rows a group lists; a row the answer cites is listed all the same, wherever it stands. */
const MOST_LISTED = 20;

/**
 * What a lookup's answer points at. Only what the answer cites is listed under 「依据」; where nothing was cited the
 * messages that were found are listed instead, under 「找过的消息」; where the workbench itself answered (nothing found),
 * it says where it looked and by what words.
 */
export function LookupSources({ turn, now, highlight }: { turn: AskTurn; now: number; highlight: number | null }) {
  if (!isLookup(turn.request) || !lookupSources(turn.sources)) return null;
  const { messages, around, earlier, todos, none } = turn.sources;
  if (isFixed(turn.answer)) {
    return (
      <p className="mt-3 text-xs leading-5 text-muted">
        {scopeWords(turn.request, now)}
        <br />
        {`这次查过的词：${searchedWords(turn.request) || '没有可搜的词'}`}
      </p>
    );
  }
  if (none) {
    return (
      <div className="mt-3">
        {hadDayMiss(turn.request) && <p className="mt-2 text-xs leading-5 text-muted">{DAY_MISS_WORDS}</p>}
        <h3 className="text-xs text-muted">找过的消息</h3>
        <ul className="divide-y divide-rule">
          {lookedAt(turn.sources).map((row) => (
            <li key={`m-${row.id}`}>
              <Row turn={turn} n={row.n} highlight={highlight}>
                <MessageRow row={row} turn={turn} now={now} />
              </Row>
            </li>
          ))}
        </ul>
      </div>
    );
  }
  const rows: { key: string; n: number; row: ReactNode }[] = [];
  for (const [name, of] of [['m', messages], ['a', around], ['e', earlier]] as const) {
    for (const row of of) {
      if (row.cited) rows.push({ key: `${name}-${row.id}`, n: row.n, row: <MessageRow row={row} turn={turn} now={now} /> });
    }
  }
  for (const row of todos) {
    if (row.cited && row.n !== undefined) rows.push({ key: `t-${row.id}`, n: row.n, row: <ToDoRow row={row} /> });
  }
  return (
    <>
      {hadDayMiss(turn.request) && <p className="mt-3 text-xs leading-5 text-muted">{DAY_MISS_WORDS}</p>}
      <Group name={`依据（${rows.length} 条）`}>
        {rows.map((one) => (
          <li key={one.key}>
            <Row turn={turn} n={one.n} highlight={highlight}>
              {one.row}
            </Row>
          </li>
        ))}
      </Group>
    </>
  );
}

type Numbers = { received?: { wecom?: number; mail?: number; qmx?: number }; sent?: number; made?: number; finished?: number; open?: number; overdue?: number; givenDue?: number };

/** The numbers of a summary as a row: what the workbench counted, from the same statements the board reads. */
function NumbersRow({ turn, highlight }: { turn: AskTurn; highlight: number | null }) {
  if (lookupSources(turn.sources)) return null;
  const numbers = (turn.sources.numbers ?? {}) as Numbers;
  const received = numbers.received ?? {};
  const said = [
    `收到消息 ${(received.wecom ?? 0) + (received.mail ?? 0) + (received.qmx ?? 0)} 条（企微 ${received.wecom ?? 0}、邮件 ${received.mail ?? 0}、密信 ${received.qmx ?? 0}），本人发出 ${numbers.sent ?? 0} 条`,
    `新建待办 ${numbers.made ?? 0} 件，完成 ${numbers.finished ?? 0} 件`,
    `现在开着 ${numbers.open ?? 0} 件，其中逾期 ${numbers.overdue ?? 0} 件`,
    `派出去的活里已到期还没有回音的 ${numbers.givenDue ?? 0} 件`,
  ];
  const first = turn.sources.facts.find((fact) => fact.kind === 'numbers');
  return (
    <div id={first === undefined ? undefined : rowId(turn.id, first.n)} tabIndex={-1} className={`rounded-control px-3 py-2 text-xs leading-5 text-muted outline-none ${first !== undefined && highlight === first.n ? 'ring-2 ring-primary' : ''}`}>
      {said.map((line) => (
        <span key={line} className="block">
          {line}
        </span>
      ))}
    </div>
  );
}

/**
 * The facts a summary was written from, in the eight groups the workbench gathers them by, each closed until it is
 * opened; a group lists twenty rows at the most (and after them any row the answer cites), and says how many it brought.
 */
export function SummaryFacts({ turn, now, highlight }: { turn: AskTurn; now: number; highlight: number | null }) {
  if (lookupSources(turn.sources)) return null;
  const { facts, brought, cited } = turn.sources;
  return (
    <div className="mt-3">
      {FACT_GROUPS.map((group) => {
        const of = facts.filter((fact) => fact.group === group.key);
        if (of.length === 0) return null;
        // Twenty at the most, and after them any row the answer cites.
        const listed = of.slice(0, MOST_LISTED).concat(of.slice(MOST_LISTED).filter((fact) => cited.includes(fact.n)));
        const count = brought[group.key];
        const name = `${group.label}（带了 ${count?.shown ?? of.length} 条${count !== undefined && count.of > count.shown ? `，共 ${count.of} 条` : ''}）`;
        return (
          <Group key={group.key} name={name}>
            {group.key === 'numbers' ? (
              <li>
                <NumbersRow turn={turn} highlight={highlight} />
              </li>
            ) : (
              listed.map((fact) => (
                <li key={`${group.key}-${fact.n}`}>
                  <Fact fact={fact} turn={turn} now={now} highlight={highlight} />
                </li>
              ))
            )}
          </Group>
        );
      })}
    </div>
  );
}
