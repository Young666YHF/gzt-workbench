import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useEvent } from '../../lib/EventStreamProvider.tsx';
import { STREAM_OPENED } from '../../lib/eventStream.ts';
import { readHash, toHash, type Params } from '../../lib/hashState.ts';
import { failureWords, scopeOf, toldFor, type AskOverview, type AskTurn, type ThreadAnswer, type Told } from '../../lib/ask.ts';
import { useApi, useChange, useRefreshOn } from '../../lib/useApi.ts';
import { useWidth } from '../../lib/useWidth.ts';
import { Dialog } from '../../shell/Dialog.tsx';
import { PageHeader } from '../../shell/PageHeader.tsx';
import { BlockError, Loading } from '../../shell/States.tsx';
import { primaryButton, secondaryButton, sentenceLink } from '../../shell/styles.ts';
import { AskSettings } from './AskSettings.tsx';
import { Composer, arriveSummary, askFocus, chooseExample, fillFrom } from './Composer.tsx';
import { History } from './History.tsx';
import { ledFromRow, rowId } from './Sources.tsx';
import { ThreadView } from './ThreadView.tsx';

/**
 * The asking page (2026-12-22): a question is typed, kept, and answered in the background; every answer can be
 * followed back to what the workbench has on record.
 *
 * The page is as tall as the window, as the inbox is: the turns scroll in their own column and the box where a
 * question is typed does not scroll. From the content's own width of 768 there are two columns — the history at the
 * left, the question at the right — and below it one, with the history in a sheet.
 *
 * Which question is open is in the address's hash, by its number alone (`#thread=12`, and `turn=45` for one of its
 * turns): what was asked never reaches the address, the history of the browser, or the log of the server. An address
 * that names a time to summarise (`#summary=…`, from the board) only fills the page in: a refresh, a way back, or
 * another page leading here never sends a turn. Only the button does.
 *
 * What the stream of events says is read again once for each event: the open question when it changed, and the
 * overview besides (the history shows how each question's last turn stands).
 */

/** What is said on the start of the page, in two lines: what it does, and for whom. */
const INTRO = ['就三个渠道的消息问一件事：谁让你交什么、什么时候开的会、文件发给了谁。', '或者让它按待办和消息，写一段时间的工作总结。'];
/** Three things to ask, of no one in particular. The last is a summary. */
const EXAMPLES: { words: string; summary: boolean }[] = [
  { words: '上周有哪些会要开？', summary: false },
  { words: '值班表什么时候交？', summary: false },
  { words: '本周工作总结', summary: true },
];
/** Said on the start of the page, just above the box: what is sent to a model, and what never is. */
const REMINDER_WORDS = '问的时候，找到的消息原文，和写总结时这段时间里你发的、发给你的消息，都会发给答话的那个模型。静音的会话、应用通知、勾了「不抽待办」的会话不在问答的范围里。';
const NO_MODEL_WORDS = '清单里没有管问答的模型。';
const LIMIT_WORDS = '今天的问答额度用完了。明天再来，或者在问答设置里调高。';
/** How near the bottom of the column the owner is for a new answer to be followed. */
const NEAR_BOTTOM = 80;
/** What stands at the top of the column when a new answer is not followed. */
const CAME = '有新的回答';
/** For how long the row a number led to keeps its edge. */
const MARKED_MS = 1500;
/** From what width of the content the page has two columns. */
const TWO_COLUMNS = 768;



/** The number of the open question in the hash, or null. */
const openOf = (hash: Record<string, string>) => (/^\d+$/u.test(hash.thread ?? '') ? Number(hash.thread) : null);

export function AskPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const hash = readHash(location.hash);
  const openId = openOf(hash);
  const [place, width] = useWidth<HTMLDivElement>();
  const wide = width !== null && width >= TWO_COLUMNS;
  const overview = useApi<AskOverview>('/api/ask');
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyButton = useRef<HTMLButtonElement>(null);
  const settingsLink = useRef<HTMLButtonElement>(null);
  // The list of the history: somewhere to put the focus when the open question is removed.
  const historyList = useRef<HTMLElement>(null);
  const [sheet, setSheet] = useState<{ opener: HTMLElement | null } | null>(null);
  // The open question says here how it is read again; on the start of the page there is none.
  const rereadOpen = useRef<() => void>(() => {});
  const openNow = useRef(openId);
  openNow.current = openId;
  // Counted each time the box is to take what was kept for it (an example chosen, a question opened): the box is made anew, and reads what was kept.
  const [filled, setFilled] = useState(0);
  const refill = useCallback(() => setFilled((count) => count + 1), []);
  const now = Date.now();

  const setHash = useCallback(
    (change: Params) => {
      // An address that named a time to summarise names a question from the moment one is opened or begun here, and nothing more.
      const current = change.thread === undefined ? readHash(location.hash) : { ...readHash(location.hash), summary: '' };
      void navigate({ pathname: '/ask', hash: toHash({ ...current, ...change }) }, { preventScrollReset: true });
    },
    [location.hash, navigate],
  );
  /** A new question: the start of the page, with the focus in its box. */
  const startNew = () => {
    askFocus();
    setHash({ thread: '', turn: '' });
    refill();
  };
  const openSettings = (opener: HTMLElement | null) => setSheet({ opener });

  // The board led here to summarise a day or this week: the page is filled in for it, and the address keeps saying so.
  // A refresh, a way back, or another page leading here fills it in again, and none of them sends a turn: only the
  // button does. From the moment a question is opened or begun here the address is the page's own (`setHash`).
  const summary = hash.summary;
  useEffect(() => {
    if (summary === undefined) return;
    arriveSummary(summary);
    refill();
  }, [summary, refill]);
  // The sheet of the history (in one column) closes when the address changes: a question was opened from it, and
  // left open it covered what was opened (walked on 2026-12-22 at 375).
  useEffect(() => {
    setHistoryOpen(false);
  }, [location.hash]);

  // What the stream said of this page since the last reading: turns begun, ended or failed, or a question removed. It
  // is kept as it comes, in a listener of this page's own: the reading again below waits half a second and takes the
  // burst together (a turn says "begun" and "ended" close together, and the end of one is said in the same instant as
  // the beginning of the next — to look at the last alone left the open question unanswered on the page, found in review on 2026-12-23).
  const told = useRef<Told[]>([]);
  useEvent<Told>('ask', (data) => {
    told.current.push(data);
  });
  const reread = useCallback(() => {
    const burst = told.current;
    told.current = [];
    const forOpen = toldFor(burst, openNow.current);
    if (forOpen === 'gone') {
      // The open question was removed from somewhere else: the page goes back to its start.
      void navigate({ pathname: '/ask', hash: '' }, { preventScrollReset: true });
    } else if (forOpen === 'again') rereadOpen.current();
    // The history shows of each question how its last turn stands and when it was asked last.
    overview.reload();
    // The day's count and whether anything would be asked may have changed too.
  }, [navigate, overview.reload]);
  useRefreshOn('ask', reread);
  // The stream that dropped and is up again: what came while it was down was told to nobody.
  const rereadAll = useCallback(() => {
    overview.reload();
    rereadOpen.current();
  }, [overview.reload]);
  useRefreshOn(STREAM_OPENED, rereadAll);

  const data = overview.data;
  // Why nothing can be asked, where that is so: said above the box, with the way to where it can be changed.
  const cannot = data === null ? null : !data.ready ? NO_MODEL_WORDS : data.today.asks >= data.settings.dailyAsks ? LIMIT_WORDS : null;
  const settings = data?.settings ?? null;

  return (
    // As tall as the window above the navigation at the foot, where there is one, and the whole window's worth under the page's title where there is not (as the inbox is).
    <div className="flex h-[calc(100dvh-5.5rem-env(safe-area-inset-bottom))] flex-col lg:h-[calc(100dvh-2.5rem)]">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <PageHeader title="问答" />
        {/* In one column the history is a sheet, and the start of the page is gone to from its head. */}
        {!wide && (
          <span className="flex gap-2">
            <button ref={historyButton} type="button" onClick={() => setHistoryOpen(true)} className={secondaryButton}>
              历史
            </button>
            {openId !== null && (
              <button type="button" onClick={startNew} className={primaryButton}>
                新的一问
              </button>
            )}
          </span>
        )}
      </header>
      {/* Two columns from this content's own width (a container query); the width is measured too, for what is drawn differently. */}
      <div ref={place} className="@container mt-3 grid min-h-0 flex-1 grid-cols-1 gap-3 @3xl:grid-cols-[17.5rem_minmax(0,1fr)]">
        {wide && (
          <aside aria-label="问答的历史" className="col-start-1 row-start-1 flex min-h-0 flex-col rounded-card bg-surface">
            <div className="px-3 pt-3">
              <button type="button" onClick={startNew} className={`${primaryButton} w-full`}>
                新的一问
              </button>
            </div>
            <div className="mt-2 min-h-0 flex-1 overflow-y-auto">
              <History overview={overview} openId={openId} now={now} listRef={historyList} />
            </div>
            <div className="border-t border-border px-3 py-1">
              <button ref={settingsLink} type="button" onClick={() => openSettings(settingsLink.current)} className={sentenceLink}>
                问答设置
              </button>
            </div>
          </aside>
        )}
        <section aria-label={openId === null ? '新的一问' : '打开的一问'} className={`col-start-1 row-start-1 flex min-h-0 flex-col @3xl:col-start-2 ${openId === null ? '' : 'overflow-hidden rounded-card bg-surface'}`}>
          {openId === null ? (
            <Start overview={data} notice={cannot} filled={filled} onFill={refill} onSent={(thread) => setHash({ thread: String(thread) })} onSettings={openSettings} />
          ) : (
            <OpenThread
              key={openId}
              id={openId}
              wanted={/^\d+$/u.test(hash.turn ?? '') ? Number(hash.turn) : null}
              overview={data}
              notice={cannot}
              filled={filled}
              onFill={refill}
              now={now}
              tellReread={rereadOpen}
              onSent={() => setHash({ thread: String(openId) })}
              onSettings={openSettings}
              onRemoved={() => {
                void navigate({ pathname: '/ask', hash: '' }, { preventScrollReset: true });
                // The focus goes to the list of the history where it is on screen; where it is in a sheet, to the button that opens it.
                (historyList.current?.isConnected ? historyList.current : historyButton.current)?.focus();
              }}
            />
          )}
        </section>
      </div>
      {historyOpen && !wide && (
        <Dialog label="历史" labelShown side onClose={() => setHistoryOpen(false)} closeTo={historyButton}>
          <div className="flex h-full flex-col">
            <div className="min-h-0 flex-1 overflow-y-auto">
              <History overview={overview} openId={openId} now={now} listRef={historyList} />
            </div>
            <div className="border-t border-border px-4 py-1">
              <button type="button" onClick={() => setHistoryOpen(false)} className={sentenceLink}>
                回到问答
              </button>
              <button type="button" onClick={() => openSettings(null)} className={`${sentenceLink} ml-4`}>
                问答设置
              </button>
            </div>
          </div>
        </Dialog>
      )}
      {sheet !== null && settings !== null && <AskSettings settings={settings} closeTo={{ current: sheet.opener }} onClose={() => setSheet(null)} onSaved={() => overview.reload()} />}
    </div>
  );
}

/** The start of the page, where no question is open: what the page does, three things to ask, and above the box what is sent to a model. On the ground, not on a card. */
function Start({ overview, notice, filled, onFill, onSent, onSettings }: { overview: AskOverview | null; notice: string | null; filled: number; onFill: () => void; onSent: (thread: number, turn: number) => void; onSettings: (opener: HTMLElement | null) => void }) {
  const choose = (example: { words: string; summary: boolean }) => {
    chooseExample(example.words, example.summary);
    onFill();
  };
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-128 py-2">
          <p className="text-base leading-7">{INTRO[0]}</p>
          <p className="mt-1 text-base leading-7">{INTRO[1]}</p>
          <ul aria-label="可以这样问" className="mt-5 flex flex-col items-start gap-2">
            {EXAMPLES.map((example) => (
              <li key={example.words}>
                {/* An example is put in the box, and the box is where the focus goes: nothing is sent by it. */}
                <button type="button" onClick={() => choose(example)} className={secondaryButton}>
                  {example.words}
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>
      <div className="shrink-0 rounded-card bg-surface">
        <p className="mx-4 pt-2 text-xs leading-5 text-muted">{REMINDER_WORDS}</p>
        <Composer key={`start-${filled}`} now={Date.now()} thread={null} answering={false} overview={overview} notice={notice} onSent={onSent} onSettings={onSettings} />
      </div>
    </>
  );
}

/** The question that is open, with its turns in a column of their own and the box under it. */
function OpenThread({ id, wanted, overview, notice, filled, onFill, now, tellReread, onSent, onSettings, onRemoved }: {
  id: number;
  /** A turn the address names (the way back from a conversation): the column goes to it. */
  wanted: number | null;
  overview: AskOverview | null;
  /** Why nothing can be asked, where that is so; null where it is not so. */
  notice: string | null;
  filled: number;
  onFill: () => void;
  now: number;
  tellReread: RefObject<() => void>;
  onSent: () => void;
  onSettings: (opener: HTMLElement | null) => void;
  onRemoved: () => void;
}) {
  const read = useApi<ThreadAnswer>(`/api/ask/threads/${id}`);
  const change = useChange();
  const column = useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = useState<{ turn: number; n: number } | null>(null);
  // What is said once to whoever hears the page: that a turn was answered, or was not.
  const [said, setSaid] = useState('');
  // Whether an answer came while the owner was reading higher up.
  const [came, setCame] = useState(false);
  // How each turn stood the last time the question was looked at, and whether this question was placed in its column yet.
  const before = useRef(new Map<number, string>());
  const placed = useRef(false);
  const marked = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (marked.current !== null) clearTimeout(marked.current);
    },
    [],
  );
  useEffect(() => {
    tellReread.current = () => read.reload();
  }, [read.reload, tellReread]);

  const turns = read.data?.turns ?? [];
  const answering = turns.some((turn) => turn.status === 'waiting' || turn.status === 'working');

  // The box is filled in as the first turn was sent, once the question is known (the component is made anew for another question).
  useEffect(() => {
    if (read.data === null) return;
    fillFrom(read.data.turns[0], now);
    onFill();
    // Only when the question first becomes known: its turns are read again many times.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read.data === null]);

  // What came of the turns since the last look. A turn just added (the owner's own, or one asked again) is followed
  // down; an answer is followed when its owner is near the bottom of the column, and said at the top otherwise.
  useEffect(() => {
    if (read.data === null) return;
    const added = read.data.turns.filter((turn) => !before.current.has(turn.id));
    const news = read.data.turns.filter((turn) => {
      const was = before.current.get(turn.id);
      return (was === 'waiting' || was === 'working') && (turn.status === 'done' || turn.status === 'failed');
    });
    for (const turn of read.data.turns) before.current.set(turn.id, turn.status);
    const box = column.current;
    if (box === null) return;
    if (!placed.current) {
      placed.current = true;
      // The first look: to the turn the address names, or to the end of the question. The way back from a conversation
      // names the question and the turn only: to the row of the source the page was led away from, when it was.
      const led = wanted === null ? null : ledFromRow();
      if (led !== null && led.thread === id && led.turn === wanted && document.getElementById(rowId(wanted, led.n)) !== null) {
        go(led.n, wanted);
        return;
      }
      const to = wanted === null ? null : document.getElementById(`turn-${wanted}`);
      if (to !== null) {
        to.scrollIntoView({ block: 'start' });
        to.focus({ preventScroll: true });
      } else box.scrollTop = box.scrollHeight;
      return;
    }
    if (added.length > 0) {
      box.scrollTop = box.scrollHeight;
      // A turn that asks a failed one again is where the focus goes (it says so itself): the button that asked for it is gone.
      // A turn the owner sent from the box is not: the focus stays where the owner put it, in the box for the turn after.
      const last = added.at(-1);
      if (last !== undefined && last.retryOf !== undefined) document.getElementById(`turn-${last.id}`)?.focus({ preventScroll: true });
      return;
    }
    if (news.length === 0) return;
    const last = news.at(-1);
    setSaid(last?.status === 'done' ? '答完了。' : `没有答上：${failureWords(last?.error ?? '').text}`);
    if (box.scrollHeight - box.scrollTop - box.clientHeight <= NEAR_BOTTOM) box.scrollTop = box.scrollHeight;
    else setCame(true);
  }, [read.data, wanted]);

  /** The number of a source was pressed: the column goes to its row, which is opened if it stands closed, gets the focus, and is drawn with an edge for a moment. */
  const go = (n: number, turn: number) => {
    const row = document.getElementById(rowId(turn, n));
    if (row === null) return;
    // A row may stand in a group that is closed: it is opened first.
    const group = row.closest('details');
    if (group !== null) group.open = true;
    row.scrollIntoView({ block: 'center' });
    row.focus({ preventScroll: true });
    setHighlight({ turn, n });
    if (marked.current !== null) clearTimeout(marked.current);
    marked.current = setTimeout(() => setHighlight(null), MARKED_MS);
  };

  /** A failed turn is asked again as it was: a new turn of this question, with the same words and the same scope. */
  const retry = async (turn: AskTurn) => {
    setSaid('');
    await change.run<{ turn: AskTurn }>('POST', `/api/ask/threads/${id}/turns`, { question: turn.question, request: { ...scopeOf(turn.request), retryOf: turn.id } });
    if (read.data !== null) read.reload();
  };

  /** The question is removed with its turns; a question that is gone already is as good as removed. */
  const remove = async () => {
    const outcome = await change.run('DELETE', `/api/ask/threads/${id}`);
    if (outcome.ok || (outcome.error instanceof Error && 'code' in outcome.error && outcome.error.code === 'not found')) onRemoved();
  };

  return (
    <>
      {came && (
        <button
          type="button"
          onClick={() => {
            if (column.current !== null) column.current.scrollTop = column.current.scrollHeight;
            setCame(false);
          }}
          className="flex h-9 w-full shrink-0 items-center justify-center bg-active text-sm"
        >
          {CAME}
        </button>
      )}
      <div ref={column} className="min-h-0 flex-1 overflow-y-auto">
        {/* The one place that is said to whoever hears the page, when the state of a turn changes. */}
        <p role="status" className="sr-only">
          {said}
        </p>
        {read.data === null ? (
          read.failed ? (
            <div className="p-4">
              <BlockError failure={read.failure ?? { kind: 'broken', title: '没有读到这一问', detail: '' }} onRetry={() => read.reload()} />
            </div>
          ) : (
            <div className="p-2">
              <Loading rows={5} />
            </div>
          )
        ) : (
          <ThreadView thread={read.data.thread} turns={turns} now={now} onGo={go} highlight={highlight} onRetry={(turn) => void retry(turn)} onSettings={onSettings} onRemove={remove} answering={answering} />
        )}
      </div>
      <div className="shrink-0 border-t border-border">
        <Composer key={`thread-${id}-${filled}`} now={now} thread={read.data?.thread ?? { id, kind: 'lookup', title: '', createdAt: 0, updatedAt: 0 }} answering={answering} overview={overview} notice={notice} onSent={() => {
          onSent();
          // The turn is shown at once, as a turn asked again is: waiting for the server's word of its beginning left it
          // unseen for as long as another turn was being answered (2026-12-23, found in review).
          read.reload();
        }} onSettings={onSettings} />
      </div>
    </>
  );
}
