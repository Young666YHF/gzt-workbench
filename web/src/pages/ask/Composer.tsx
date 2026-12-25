import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useChange } from '../../lib/useApi.ts';
import { refusalOf } from '../../lib/ask.ts';
import { CHANNELS, MOST_NOTE_CHARACTERS, MOST_QUESTION_CHARACTERS, PERIODS, SPANS, isLookup, periodRange, requestFor, sendsOnEnter, tooLong, usageWords, type AskChannel, type AskMode, type AskOverview, type AskPeriod, type AskSpan, type AskThread, type AskTurn } from '../../lib/ask.ts';
import { Chip, Pick } from '../../shell/parts.tsx';
import { primaryButton, sentenceLink } from '../../shell/styles.ts';

/**
 * Where a question is typed on the asking page (2026-12-22), in three rows at the most: what the next thing typed is
 * sent as (a lookup, or a summary); the box and the button; and the scope (a lookup's channel and time, a summary's
 * period).
 *
 * Nothing is sent until the button is pressed, or Enter where there is a mouse and a keyboard (Shift+Enter ends a
 * line). The Enter that finishes a word of an input method is no Enter: it is kept out three ways.
 *
 * What was typed and chosen is kept for as long as this tab has the page loaded: going to a conversation to see a
 * source, and coming back, finds it as it was.
 */

/** The Enter that follows the end of a word of an input method, this close behind it, is not this page's. */
const COMPOSED_GRACE_MS = 100;

/** What the owner typed and chose, kept between visits of the page in this tab. `focus` says the box is to have the focus when it is next made (an example chosen, a new question begun, a turn just sent). */
const kept = {
  draft: '',
  mode: 'lookup' as AskMode,
  channel: 'all' as AskChannel,
  span: 'all' as AskSpan,
  period: 'week' as AskPeriod,
  custom: { since: '', until: '' },
  focus: false,
};

/** The box is to have the focus when it is next made. */
export function askFocus() {
  kept.focus = true;
}

/** The words of the box for a lookup. */
const LOOKUP_PLACEHOLDER = '要查的事，最好带上人名、文件名或日子';
/** The words of the box for a first draft of a summary: nothing has to be typed. */
const DRAFT_PLACEHOLDER = '不填也行。要侧重什么、给谁看，写在这里';
/** The words of the box for a revision. */
const REVISION_PLACEHOLDER = '要怎么改？比如：再短一点';

/** The period of the page's own that holds exactly these two days; `custom` where none does. */
const periodOf = (since: string, until: string, now: number): AskPeriod =>
  PERIODS.map((one) => one.value).find((value): value is AskPeriod => {
    if (value === 'custom') return false;
    const range = periodRange(value, now, { since, until });
    return range !== null && range.since === since && range.until === until;
  }) ?? 'custom';

/** The board led here to summarise a day or this week (2026-12-22): the page is filled in for it. Nothing is sent until the owner presses. */
export function arriveSummary(value: string) {
  kept.mode = 'summary';
  if (value === 'week') {
    kept.period = 'week';
    return;
  }
  kept.period = 'custom';
  kept.custom = { since: value, until: value };
}

/** A question is opened: the scope is filled in as its first turn was sent, so that the next turn goes the same way. */
export function fillFrom(first: AskTurn | undefined, now: number) {
  if (first === undefined) return;
  if (isLookup(first.request)) {
    kept.mode = 'lookup';
    kept.channel = first.request.channel;
    kept.span = first.request.span;
    return;
  }
  kept.mode = 'summary';
  if (first.request.since !== undefined) {
    const until = first.request.until ?? first.request.since;
    kept.period = periodOf(first.request.since, until, now);
    kept.custom = { since: first.request.since, until };
  }
}

/** One of the examples of the start of the page was chosen: it is put in the box, the switch is set for it, and the focus goes to the box. Nothing is sent. */
export function chooseExample(words: string, summary: boolean) {
  kept.draft = words;
  kept.mode = summary ? 'summary' : 'lookup';
  if (summary) kept.period = 'week';
  kept.focus = true;
}

import type { Refused } from '../../lib/ask.ts';

export function Composer({ now, thread, answering, overview, notice, onSent, onSettings }: {
  now: number;
  /** The question that is open; null on the start of the page. */
  thread: AskThread | null;
  /** A turn of the open question is waiting or being answered. */
  answering: boolean;
  overview: AskOverview | null;
  /** What the page says above the box, in its own words; null where it says nothing. */
  notice: string | null;
  /** A turn was kept: its question and the turn. */
  onSent: (thread: number, turn: number) => void;
  /** Opens the settings of the page; the control that asked is where the focus comes back to. */
  onSettings: (opener: HTMLElement | null) => void;
}) {
  const change = useChange();
  const box = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(kept.draft);
  const [mode, setMode] = useState(kept.mode);
  const [channel, setChannel] = useState(kept.channel);
  const [span, setSpan] = useState(kept.span);
  const [period, setPeriod] = useState(kept.period);
  const [custom, setCustom] = useState(kept.custom);
  const [refused, setRefused] = useState<Refused | null>(null);
  useEffect(() => {
    kept.draft = draft;
    kept.mode = mode;
    kept.channel = channel;
    kept.span = span;
    kept.period = period;
    kept.custom = custom;
  }, [draft, mode, channel, span, period, custom]);
  // The box was asked for the focus before it was made (an example chosen, a new question, a turn just sent): it has it now.
  useEffect(() => {
    if (!kept.focus) return;
    kept.focus = false;
    box.current?.focus();
  }, []);
  // Whether the box has the focus, by what it was told: a box that is taken out of the page while it has the focus is not told so, and by the time this box is let go of it is out of the page, so `document.activeElement` no longer names it.
  const focused = useRef(false);
  // The box is made anew when a question is opened or its scope is filled in: where it had the focus, the new one takes it.
  useEffect(
    () => () => {
      if (focused.current) kept.focus = true;
    },
    [],
  );
  // Whether a word is being put together through an input method, and when the last one ended.
  const composing = useRef(false);
  const composedAt = useRef(0);
  // A press that comes while a change is on its way is ignored; the state alone cannot tell two presses of one instant apart.
  const inFlight = useRef(false);
  const usageButton = useRef<HTMLButtonElement>(null);
  // Whether Enter sends: read once, from the device the page is on.
  const [fine] = useState(() => window.matchMedia('(pointer: fine)').matches);
  const onEnter = sendsOnEnter(fine);

  // The switch says how the next thing typed is sent, whatever the question that is open is. A summary typed in the
  // thread of a summary is a revision (no time of its own); typed anywhere else it is a first draft with its own time,
  // and begins a question of its own. A lookup typed in the thread of a summary begins a question too.
  const summary = mode === 'summary';
  const revision = summary && thread?.kind === 'summary';
  const begins = thread === null || thread.kind !== mode;
  // The box holds the question of a lookup, the note to a first draft (nothing has to be typed), or what a revision asks.
  const most = summary && !revision ? MOST_NOTE_CHARACTERS : MOST_QUESTION_CHARACTERS;
  const tooMuch = tooLong(draft, most);
  const nothing = draft.trim() === '' && !(summary && !revision);
  const scope = requestFor(mode, { channel, span, period, custom, now }, thread);
  const settings = overview?.settings ?? { dailyAsks: 50, dailyTokens: 500_000, format: '' };
  const placeholder = !summary ? LOOKUP_PLACEHOLDER : revision ? REVISION_PLACEHOLDER : DRAFT_PLACEHOLDER;
  const label = !summary ? '问' : revision ? '改' : '开始写';

  const send = async () => {
    if (inFlight.current || scope === null || tooMuch || nothing) return;
    inFlight.current = true;
    /**
     * It was kept: what was sent is gone from the box, and the answer is on its way below. The box is where the focus
     * is for the turn after. A question is begun: the box is made anew, and the new one is told to take the focus. A
     * turn is added to the question that is open: the box stays and takes the focus now (its button, which may have
     * been pressed, is disabled until there is something to send, and what is disabled loses the focus).
     */
    const keptTurn = (of: number, turn: number) => {
      setRefused(null);
      setDraft('');
      if (begins) askFocus();
      else box.current?.focus();
      onSent(of, turn);
    };
    try {
      if (begins) {
        // A question is begun. What the page sent may be refused: said once, above the box, with the way to where it can be changed.
        const made = await change.run<{ thread: AskThread; turn: AskTurn }>('POST', '/api/ask/threads', { request: scope, question: draft.trim() });
        if (!made.ok) {
          setRefused(refusalOf(made.error, made.failure.title));
          return;
        }
        keptTurn(made.data.thread.id, made.data.turn.id);
        return;
      }
      // A turn is added to the question that is open.
      const added = await change.run<{ turn: AskTurn }>('POST', `/api/ask/threads/${thread?.id ?? 0}/turns`, { question: draft.trim(), request: scope });
      if (!added.ok) {
        setRefused(refusalOf(added.error, added.failure.title));
        return;
      }
      keptTurn(thread?.id ?? 0, added.data.turn.id);
    } finally {
      inFlight.current = false;
    }
  };

  // While a change is on its way the button is not asked again (it keeps the focus); while the turn before is being answered it waits.
  const canSend = scope !== null && !tooMuch && !nothing;
  const hold = answering && !begins;
  // The token figure of the day is written in the words of the usage line.
  const usage = overview === null ? null : usageWords(overview.today, settings);

  return (
    <div className="shrink-0 px-4 pt-2 pb-3">
      {notice !== null && (
        <p role="alert" className="mb-2 text-xs leading-5 text-muted">
          {notice}
        </p>
      )}
      {refused !== null && (
        <p role="alert" className="mb-2 flex flex-wrap items-center gap-x-2 text-xs leading-5 text-negative">
          <span>{refused.words}</span>
          {refused.link === 'settings' && (
            <button type="button" onClick={() => onSettings(null)} className={sentenceLink}>
              问答设置
            </button>
          )}
          {refused.link === 'system' && (
            <Link to="/system" className={sentenceLink}>
              去系统页
            </Link>
          )}
        </p>
      )}
      {/* The first row: what the next thing typed is sent as. */}
      <div role="group" aria-label="问法" className="flex gap-2">
        <Chip on={!summary} onClick={() => setMode('lookup')}>
          查一件事
        </Chip>
        <Chip on={summary} onClick={() => setMode('summary')}>
          写总结
        </Chip>
      </div>
      {/* The second row: the box and the button. The box grows with what is typed, to four lines; what is longer scrolls inside it. */}
      <div className="mt-2 flex items-end gap-2">
        <textarea
          ref={box}
          autoComplete="off"
          rows={Math.min(4, Math.max(1, draft.split('\n').length))}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
            composedAt.current = Date.now();
          }}
          onFocus={() => {
            focused.current = true;
          }}
          onBlur={() => {
            focused.current = false;
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.shiftKey || !onEnter) return;
            // The Enter that finishes a word of an input method is not this page's: three guards.
            if (event.nativeEvent.isComposing || composing.current || Date.now() - composedAt.current < COMPOSED_GRACE_MS) return;
            event.preventDefault();
            void send();
          }}
          aria-label={label === '问' ? '问的话' : '对总结的要求'}
          placeholder={placeholder}
          className="max-h-33 min-h-11 field-sizing-content w-full resize-none rounded-control border border-control bg-surface px-3 py-2.5 text-sm leading-6 text-ink placeholder:text-muted focus:border-ink md:min-h-9"
        />
        <button type="button" disabled={!canSend} aria-disabled={hold || change.busy || undefined} onClick={() => void send()} className={primaryButton}>
          {label}
        </button>
      </div>
      {/* The third row: the scope. */}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {!summary && (
          <>
            <Pick label="渠道" value={channel} options={CHANNELS} onChange={(value) => setChannel(value as AskChannel)} />
            <Pick label="时间" value={span} options={SPANS} onChange={(value) => setSpan(value as AskSpan)} />
          </>
        )}
        {summary && !revision && (
          <>
            <Pick label="时段" value={period} options={PERIODS} onChange={(value) => setPeriod(value as AskPeriod)} />
            {period === 'custom' && (
              <>
                <input
                  autoComplete="off"
                  type="date"
                  aria-label="开始的日子"
                  value={custom.since}
                  max={custom.until === '' ? undefined : custom.until}
                  onChange={(event) => setCustom({ ...custom, since: event.target.value })}
                  className="h-11 rounded-control border border-control bg-surface px-2 text-sm md:h-8"
                />
                <span aria-hidden="true" className="text-sm text-muted">
                  到
                </span>
                <input
                  autoComplete="off"
                  type="date"
                  aria-label="结束的日子"
                  value={custom.until}
                  min={custom.since === '' ? undefined : custom.since}
                  onChange={(event) => setCustom({ ...custom, until: event.target.value })}
                  className="h-11 rounded-control border border-control bg-surface px-2 text-sm md:h-8"
                />
              </>
            )}
          </>
        )}
      </div>
      {/* What is said under the box: how Enter behaves here, that the turn before is still being answered, and what is too long or no time at all. */}
      <p className="mt-1 text-xs leading-5 text-muted">
        {onEnter && '回车发送，Shift+回车换行。'}
        {hold && '等上一轮答完。'}
        {tooMuch && `最多 ${most} 字。`}
        {scope === null && CUSTOM_WORDS}
      </p>
      {usage !== null && (
        <p className="mt-1 text-xs leading-5 text-muted">
          {/* The usage of the day against the allowance is the way to the settings of the page. */}
          <button ref={usageButton} type="button" onClick={() => onSettings(usageButton.current)} className={sentenceLink}>
            {usage}
          </button>
        </p>
      )}
    </div>
  );
}

/** Said where the time chosen for a summary is no time the workbench takes. */
const CUSTOM_WORDS = '选的日子不合要求：要选真实的日子，最多 62 天，最后一天不晚于今天。';
