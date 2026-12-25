import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  DRAFT_WORDS,
  DROPPED_WORDS,
  NO_SOURCE_WORDS,
  copyText,
  failureWords,
  isFixed,
  lineKind,
  linesOf,
  lookupSources,
  plainOf,
  shownWhole,
  turnWords,
  waitingWords,
  type AskThread,
  type AskTurn,
  type Line,
} from '../../lib/ask.ts';
import { Dialog } from '../../shell/Dialog.tsx';
import { dangerButton, secondaryButton, sentenceLink } from '../../shell/styles.ts';
import { LookupSources, SourceMark, SummaryFacts } from './Sources.tsx';

/**
 * A question of the asking page with its turns (2026-12-22), from the top down: what was asked on a grey block, and
 * the answer under it, as wide as the column. An answer is plain text, shown as it was written, with blank lines for
 * its paragraphs: nothing a model wrote is made into markup, and no address in it is made a link. Its sources are
 * numbers that go to the rows under it.
 *
 * The scroll of the column is the page's; this only says what each turn is. `onGo` is asked for the row a number names.
 */

const REMOVE_WORDS = '删掉这一问和它的 N 轮回答？删了找不回来。';

/** 「复制」: the answer as it is shown, without the numbers of its sources. It says what came of it where it stands. */
function CopyButton({ text }: { text: string }) {
  const [came, setCame] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCame('copied');
      timer.current = setTimeout(() => setCame('idle'), 2000);
    } catch {
      setCame('failed');
    }
  };
  return (
    // On a phone the reach is forty-four wide and high, in the room the line leaves (taken back with a margin), so that the line it stands in stays as it was.
    <button type="button" aria-label={came === 'idle' ? '复制这段回答' : undefined} onClick={() => void copy()} className="-mx-2 -my-3 flex min-h-11 min-w-11 items-center justify-center shrink-0 px-2 py-3 text-xs text-muted hover:bg-active hover:text-ink md:mx-0 md:my-0 md:min-h-0 md:min-w-0 md:py-0">
      <span role="status">{came === 'copied' ? '已复制' : came === 'failed' ? '没能复制，请选中文字自己复制' : '复制'}</span>
    </button>
  );
}

/** The words of a line with its numbers as buttons. */
function Words({ line, onGo }: { line: Line; onGo: (n: number) => void }) {
  return (
    <Fragment>
      {line.map((part, at) => ('text' in part ? <Fragment key={at}>{part.text}</Fragment> : <SourceMark key={at} numbers={part.marks} onGo={onGo} />))}
    </Fragment>
  );
}

/** How long a turn took, in words. */
const tookWords = (ms: number) => (ms < 1000 ? '不到 1 秒' : ms < 60_000 ? `${(ms / 1000).toFixed(1)} 秒` : `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1000)} 秒`);

/** The answer of a lookup: plain text with its numbers, and under it what it points at. */
function LookupAnswer({ turn, now, highlight, onGo }: { turn: AskTurn; now: number; highlight: number | null; onGo: (n: number) => void }) {
  // An answer that says things and cites nothing looks like any other, and says here that it has no source.
  const unsourced = lookupSources(turn.sources) && turn.sources.none && !isFixed(turn.answer);
  return (
    <div className="mt-3">
      {unsourced && <p className="text-xs text-muted">{NO_SOURCE_WORDS}</p>}
      <p className="mt-1 text-base leading-7 whitespace-pre-wrap break-words">
        <Words line={turn.parts} onGo={onGo} />
      </p>
      <LookupSources turn={turn} now={now} highlight={highlight} />
    </div>
  );
}

/** The answer of a summary: a draft. Each line that cites a fact is shown with its number; a line that says something and cites nothing is not shown as a line of it. */
function SummaryAnswer({ turn, now, highlight, onGo }: { turn: AskTurn; now: number; highlight: number | null; onGo: (n: number) => void }) {
  const lines = linesOf(turn.parts);
  // A draft where no line cites anything is shown whole, with that said above it (2026-12-23: the comment said so, the code did not).
  const whole = shownWhole(turn.sources);
  return (
    <div className="mt-3">
      <p className="text-xs text-muted">{DRAFT_WORDS}</p>
      {whole && <p className="mt-1 text-xs text-muted">{NO_SOURCE_WORDS}</p>}
      <div className="mt-1 text-base leading-7 whitespace-pre-wrap break-words">
        {lines.map((line, at) => {
          const kind = lineKind(line);
          if (kind === 'blank') return <Fragment key={at}>{'\n'}</Fragment>;
          if (kind === 'dropped' && !whole) {
            return (
              <span key={at} className="text-xs text-muted">
                {DROPPED_WORDS}
                {'\n'}
              </span>
            );
          }
          return (
            <Fragment key={at}>
              <Words line={line} onGo={onGo} />
              {'\n'}
            </Fragment>
          );
        })}
      </div>
      <SummaryFacts turn={turn} now={now} highlight={highlight} />
    </div>
  );
}

/** One turn: what was asked, and what came of it. `first` says it is the first of its question, which a summary shows by its time. */
function Turn({ turn, first, now, onGo, highlight, onRetry, onSettings }: { turn: AskTurn; first: boolean; now: number; onGo: (n: number) => void; highlight: number | null; onRetry: (turn: AskTurn) => void; onSettings: (opener: HTMLElement | null) => void }) {
  const waiting = waitingWords(turn);
  const failure = turn.status === 'failed' ? failureWords(turn.error) : null;
  const summary = turn.kind === 'summary';
  // The way to the settings of the page, for a failure they can change: the focus comes back to it.
  const settingsButton = useRef<HTMLButtonElement>(null);
  // What is copied: a lookup as it is shown; a summary only the lines that are shown.
  const copied = summary ? copyText(linesOf(turn.parts), shownWhole(turn.sources)) : plainOf(turn.parts);
  const meta = turn.status === 'done' ? [turn.model, tookWords(turn.tookMs), `${turn.tokens} token`].join(' · ') : '';
  let said: ReactNode = null;
  if (turn.status === 'done') said = summary ? <SummaryAnswer turn={turn} now={now} highlight={highlight} onGo={onGo} /> : <LookupAnswer turn={turn} now={now} highlight={highlight} onGo={onGo} />;
  else if (waiting !== null) {
    said = (
      <p className="mt-3 text-sm leading-6 text-muted" aria-busy="true">
        {waiting}
      </p>
    );
  } else if (failure !== null) {
    said = (
      <div className="mt-3">
        <p className="text-sm leading-6">{failure.text}</p>
        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
          {failure.again && (
            <button type="button" onClick={() => onRetry(turn)} className={secondaryButton}>
              再试一次
            </button>
          )}
          {failure.link === 'system' && (
            <Link to="/system" className={sentenceLink}>
              去系统页
            </Link>
          )}
          {failure.link === 'settings' && (
            <button ref={settingsButton} type="button" onClick={() => onSettings(settingsButton.current)} className={sentenceLink}>
              问答设置
            </button>
          )}
        </div>
      </div>
    );
  }
  return (
    // The turn is somewhere to put the focus (a turn asked again, the way back from a conversation): it says nothing of it when it has it.
    <li id={`turn-${turn.id}`} tabIndex={-1} className="px-4 py-4 outline-none">
      {/* What was asked, on a grey block, whole. A turn that asks a failed one again repeats nothing of it. */}
      {turn.retryOf === undefined ? (
        <p className="rounded-card bg-raised px-3 py-2 text-sm leading-6 break-words">{turnWords(turn, first)}</p>
      ) : (
        <p className="text-xs text-muted">再试一次</p>
      )}
      <div className="mt-3">
        <div className="flex items-start justify-between gap-3">
          <p className="min-w-0 flex-1 text-xs leading-5 text-muted">{meta}</p>
          {turn.status === 'done' && copied.trim() !== '' && <CopyButton text={copied} />}
        </div>
        {said}
      </div>
    </li>
  );
}

/**
 * The question and its turns. `answering` says a turn of it is waiting or being answered: it cannot be removed then.
 */
export function ThreadView({ thread, turns, now, onGo, highlight, onRetry, onSettings, onRemove, answering }: {
  thread: AskThread;
  turns: AskTurn[];
  now: number;
  onGo: (n: number, turn: number) => void;
  highlight: { turn: number; n: number } | null;
  onRetry: (turn: AskTurn) => void;
  onSettings: (opener: HTMLElement | null) => void;
  onRemove: () => Promise<unknown>;
  answering: boolean;
}) {
  const [askRemove, setAskRemove] = useState(false);
  const removeButton = useRef<HTMLButtonElement>(null);
  // A press that comes while the removal is on its way is ignored.
  const leaving = useRef(false);
  return (
    <div className="flex h-full flex-col">
      <div className="flex min-h-11 shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-1.5">
        <h2 className="min-w-0 truncate text-base font-medium">{thread.title}</h2>
        <span className="flex shrink-0 items-center gap-2">
          {/* While a turn is being answered the question is not removed: the way to it says why beside it. */}
          {answering && <span className="text-xs text-muted">等它答完</span>}
          <button
            ref={removeButton}
            type="button"
            aria-disabled={answering || undefined}
            onClick={() => {
              if (!answering) setAskRemove(true);
            }}
            className={dangerButton}
          >
            删掉这一问
          </button>
        </span>
      </div>
      <ol className="divide-y divide-rule">
        {turns.map((turn, at) => (
          <Turn key={turn.id} turn={turn} first={at === 0} now={now} onGo={(n) => onGo(n, turn.id)} highlight={highlight?.turn === turn.id ? highlight.n : null} onRetry={onRetry} onSettings={onSettings} />
        ))}
      </ol>
      {askRemove && (
        // The workbench's own confirmation (one of its dialogs): the focus stays in it, and comes back to what opened it.
        <Dialog label="删掉这一问" onClose={() => setAskRemove(false)} closeTo={removeButton}>
          <div className="w-full max-w-sm rounded-card bg-surface p-4">
            <p className="text-base leading-6">{REMOVE_WORDS.replace('N', String(turns.length))}</p>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" onClick={() => setAskRemove(false)} className={secondaryButton}>
                算了
              </button>
              <button
                type="button"
                onClick={() => {
                  if (leaving.current) return;
                  leaving.current = true;
                  // What came of it is the page's: the dialog is closed at once, and the focus is not left in what may be gone.
                  setAskRemove(false);
                  void onRemove().finally(() => {
                    leaving.current = false;
                  });
                }}
                className={dangerButton}
              >
                删掉
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
