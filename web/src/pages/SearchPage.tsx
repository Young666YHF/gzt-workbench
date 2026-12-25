import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { apiPost } from '../lib/api.ts';
import { describeFailure, sessionEnded, type Failure } from '../lib/failure.ts';
import { CONVERSATION_TYPES, FEED_FLAGS, TIMES, WITHS, YEAR_MS, fromHash, searchBody, typeWord, type FeedFilters } from '../lib/filters.ts';
import { readHash, toHash, type Params } from '../lib/hashState.ts';
import { previewOf } from '../lib/messages.ts';
import { cjkCount, groupResults, highlightParts, hitWords, keywordsOf, MOST_CJK, searchNotice, truncatedNote } from '../lib/search.ts';
import { useSession } from '../lib/session.tsx';
import type { SearchAnswer, SearchItem } from '../lib/types.ts';
import { channelOf, SYNCED } from '../lib/channels.ts';
import { Icon } from '../shell/Icon.tsx';
import { PageHeader } from '../shell/PageHeader.tsx';
import { ChannelTag, Chip, Pick } from '../shell/parts.tsx';
import { BlockError, EmptyLine, Loading } from '../shell/States.tsx';
import { MessageLine } from './inbox/FeedList.tsx';

/**
 * The search: one box for every channel. The words are asked as they are
 * typed (a pause of four tenths of a second is enough) and at once on Enter;
 * a search that is asked for while another is on its way gives that one up,
 * so that only the last words asked for come on screen. The order, the time
 * and the filters are kept in the address's hash, as in the inbox; the words
 * are kept nowhere, not even there, so that they stay out of the browser's
 * history. Results stand under their conversation, with where the words were
 * found said under each.
 */

/** How many results one page holds. */
const PAGE = 50;
/** How long after the last letter typed the search goes out, when Enter is not pressed. */
const QUIET_MS = 400;
const ALL = '';

type Found = {
  status: 'idle' | 'going' | 'done' | 'failed';
  items: SearchItem[];
  /** How many matches were looked through (two hundred at the most). */
  total: number;
  truncated: boolean;
  /** What went wrong with the first page, in words; null when nothing did. */
  failure: Failure | null;
  /** Whether the words ask for more characters than are looked for at once: trying again as they are cannot come out differently. */
  tooLong: boolean;
  /** What went wrong with a page asked for after the first, in one line; '' when nothing did. */
  notice: string;
  /** Whether a page after the first is on its way. */
  appending: boolean;
  /** The words the results on screen are for. */
  words: string;
  /** The order the results on screen were asked in: it says which matches were looked through when two hundred was not enough. */
  sort: 'time' | 'rank';
};

const NOTHING: Found = { status: 'idle', items: [], total: 0, truncated: false, failure: null, tooLong: false, notice: '', appending: false, words: '', sort: 'time' };

/**
 * The words of the last search, for as long as the page is open in this tab:
 * a conversation opened from the results leads back to the search, which
 * asks for them again. They are kept here and nowhere else, so that they
 * stay out of the browser's history.
 */
let lastWords = '';

export function SearchPage() {
  const { csrfToken, refresh } = useSession();
  const location = useLocation();
  const navigate = useNavigate();
  const hash = readHash(location.hash);
  const sort = hash.sort === 'rank' ? 'rank' : 'time';
  const time = hash.time === 'all' ? 'all' : 'year';
  // The filters are one object for as long as the address is the same, so that the search is not asked for again with every rendering of the page.
  // “Without the notices” is the calendar’s own exclusion, led to the inbox with: the search leaves it out of what it takes from the address, and shows nothing of it.
  const filters = useMemo(() => {
    const { noNotices, ...rest } = fromHash('all', hash) as FeedFilters;
    void noNotices;
    return rest;
  }, [location.hash]);
  const [words, setWords] = useState(lastWords);
  useEffect(() => {
    lastWords = words;
  }, [words]);
  // Whether a word is being put together through an input method. Each letter of its spelling passes through the box; none of them is a thing to look for.
  const [composing, setComposing] = useState(false);
  const [found, setFound] = useState<Found>(NOTHING);
  // The search on its way: given up when another is asked for, and set down when it has come or failed. It is kept between renderings too, so that a press in the same instant as another is told that a page is on its way.
  const control = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setHash = (change: Params) => void navigate({ pathname: '/search', hash: toHash({ ...hash, ...change }) }, { preventScrollReset: true });
  // A flag in the hash: on when it says 1; turning it sets it or clears it.
  const flag = (name: string, on: boolean) => setHash({ [name]: on ? '' : '1' });

  /** Asks the workbench for the page of the search that begins at the `from`-th result. */
  const ask = useCallback(
    (q: string, from = 0) => {
      // The search on its way is given up: its answer would be for words that are no longer asked.
      control.current?.abort();
      const mine = new AbortController();
      control.current = mine;
      // "The last year" is counted from the moment of the search.
      const since = time === 'year' ? Date.now() - YEAR_MS : undefined;
      // What is on screen stays until the answer comes, said to be on its way.
      setFound((prev) => ({ ...prev, status: from === 0 ? 'going' : prev.status, appending: from !== 0, failure: null, notice: '' }));
      apiPost<SearchAnswer>('/api/search', searchBody(q, { ...filters, since }, { sort, limit: PAGE, offset: from }), csrfToken, { signal: mine.signal })
        .then((answer) => {
          if (mine.signal.aborted) return;
          if (control.current === mine) control.current = null;
          setFound((prev) => ({ status: 'done', items: from === 0 ? answer.items : [...prev.items, ...answer.items], total: answer.total, truncated: answer.truncated, failure: null, tooLong: false, notice: '', appending: false, words: q, sort }));
        })
        .catch((err: unknown) => {
          if (mine.signal.aborted) return;
          if (control.current === mine) control.current = null;
          // A session that ended is the sign-in page's business, not this block's: the session is asked again, and the results keep quiet.
          if (sessionEnded(err)) {
            void refresh();
            return;
          }
          // A page after the first that did not come is said in one line under what is on screen; a first page that did not come is said in the block.
          if (from === 0) setFound({ ...NOTHING, status: 'failed', failure: describeFailure(err), words: q });
          else setFound((prev) => ({ ...prev, notice: searchNotice(err), appending: false }));
        });
    },
    [csrfToken, filters, refresh, sort, time],
  );

  /** Searches for `q`, unless there is nothing to look for or more than is looked for at once. */
  const search = useCallback(
    (q: string) => {
      // Nothing is on its way any more: the search that was is given up.
      const giveUp = () => {
        control.current?.abort();
        control.current = null;
      };
      if (keywordsOf(q).length === 0) {
        giveUp();
        setFound(NOTHING);
        return;
      }
      // More Chinese characters than are looked for at once are not asked for: the workbench would only refuse them.
      if (cjkCount(q) > MOST_CJK) {
        giveUp();
        setFound({ ...NOTHING, status: 'failed', tooLong: true, failure: { kind: 'refused', title: `搜索词里的汉字超过 ${MOST_CJK} 个`, detail: '把词拆开再搜。' }, words: q });
        return;
      }
      ask(q);
    },
    [ask],
  );

  // Asked as the words are typed, when nothing is typed for a moment; and again, the same way, when the order, the time or a filter changes.
  // While a word is being composed nothing is asked for: the whole word is, when it is done.
  useEffect(() => {
    if (composing) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      search(words);
    }, QUIET_MS);
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, [words, search, composing]);
  useEffect(
    () => () => {
      control.current?.abort();
    },
    [],
  );

  // Enter asks at once; the pause that would have asked is cancelled. The Enter that finishes a word of the input method is not this one.
  const searchNow = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    if (composing) return;
    search(words);
  };
  // The sentence at the end of everything found: when the way to more was pressed and the last page came, the way gives way to it, and the focus goes with it.
  const said = useRef<HTMLParagraphElement>(null);
  const pressed = useRef(false);
  const whole = found.status === 'done' && found.items.length > 0 && found.items.length >= found.total;
  useEffect(() => {
    if (found.appending || !pressed.current) return;
    pressed.current = false;
    if (whole) said.current?.focus();
  }, [found.appending, whole]);
  const more = () => {
    // While a page is on its way (the next one, or the first page of words other than those on screen) a press asks for nothing: what it would ask for is of words that are no longer asked. The way is kept between renderings too, so that a press in the same instant as the last one is told.
    if (control.current !== null || found.appending || found.status === 'going') return;
    pressed.current = true;
    ask(found.words, found.items.length);
  };

  const keywords = keywordsOf(found.words);
  const groups = groupResults(found.items);
  const resultsHeading = useId();

  return (
    <div className="flex w-full max-w-3xl flex-col gap-4">
      <PageHeader title="搜索" />
      <div className="flex flex-wrap gap-2">
        <div className="relative min-w-56 flex-1">
          <Icon name="search" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
          <input
            type="search"
            value={words}
            onChange={(event) => setWords(event.target.value)}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) searchNow();
            }}
            aria-label="搜索"
            placeholder="输入一个字开始"
            autoComplete="off"
            className="h-11 w-full rounded-control border border-control bg-surface pr-3 pl-9 text-sm text-ink placeholder:text-muted focus:border-ink md:h-9"
          />
        </div>
        <Pick label="排序" value={sort} options={[{ value: 'time', label: '按时间' }, { value: 'rank', label: '按相关度' }]} onChange={(value) => setHash({ sort: value })} />
        <Pick label="时间" value={time} options={TIMES.map((one) => ({ value: one.value, label: one.label }))} onChange={(value) => setHash({ time: value })} />
      </div>
      <div className="flex gap-2 overflow-x-auto [scrollbar-width:none]">
        {FEED_FLAGS.map((one) => (
          <Chip key={one.key} on={hash[one.key] === '1'} onClick={() => flag(one.key, hash[one.key] === '1')}>
            {one.label}
          </Chip>
        ))}
        <Pick label="会话类型" value={hash.convType ?? ALL} options={[{ value: ALL, label: '全部类型' }, ...CONVERSATION_TYPES]} onChange={(value) => setHash({ convType: value })} />
        <Pick label="带什么" value={hash.with ?? ALL} options={[{ value: ALL, label: '不限内容' }, ...WITHS]} onChange={(value) => setHash({ with: value })} />
        {/* The results of the two channels stand side by side; each can be read on its own. */}
        <Pick label="渠道" value={channelOf(hash.channel)} options={[{ value: ALL, label: '全部渠道' }, ...SYNCED.map((one) => ({ value: one.id, label: one.name }))]} onChange={(value) => setHash({ channel: value })} />
      </div>

      <section aria-labelledby={resultsHeading} aria-busy={found.status === 'going'} className="rounded-card bg-surface">
        <h2 id={resultsHeading} className="sr-only">{`搜索结果${found.status === 'done' ? `，${found.total} 条` : ''}`}</h2>
        {found.status === 'idle' ? (
          <div className="p-4">
            <EmptyLine>输入一个字开始。</EmptyLine>
          </div>
        ) : found.status === 'failed' ? (
          <div className="p-4">
            <BlockError failure={found.failure ?? { kind: 'broken', title: '没有搜成', detail: '' }} onRetry={searchNow} hideRetry={found.tooLong} />
          </div>
        ) : found.status === 'going' && found.items.length === 0 ? (
          <div className="p-2">
            <Loading rows={5} />
          </div>
        ) : found.items.length === 0 ? (
          <div className="p-4">
            <EmptyLine>没有找到。</EmptyLine>
          </div>
        ) : (
          <>
            {groups.map((group) => {
              const title = group.conversation.title === '' ? '（没有名字的会话）' : group.conversation.title;
              return (
                <section key={group.conversation.id} aria-label={title} className="border-t border-border first:border-t-0">
                  <h3 className="flex items-center gap-2 px-4 py-2.5 text-sm font-medium">
                    <ChannelTag channel={group.conversation.channel} />
                    {/* The whole name is the way into the conversation, from its newest message on, led from this search as the rows below are: forty-four high and wide under a finger on a phone, without making the row taller (the room is borrowed from the row's own padding and given back with margins). */}
                    <Link to={`/c/${group.conversation.id}${toHash({ ...hash, from: '/search' })}`} className="-mx-2 -my-2.5 flex min-h-11 min-w-11 items-center px-2 hover:underline md:mx-0 md:my-0 md:min-h-0 md:min-w-0 md:px-0">
                      <span className="truncate">{title}</span>
                    </Link>
                    <span className="shrink-0 text-xs font-normal text-muted">{typeWord(group.conversation.type)}</span>
                  </h3>
                  <ul className="divide-y divide-rule">
                    {group.items.map((item) => (
                      <li key={item.message.id}>
                        <MessageLine message={item.message} conversation={group.conversation} where={false} from="/search" body={<HitBody item={item} keywords={keywords} />} />
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })}
            {found.notice !== '' && (
              <p role="status" className="px-4 pt-3 text-sm text-muted">
                {found.notice}
              </p>
            )}
            {found.appending ? (
              // On its way, the way stays and says so: a press on it asks for nothing (see `more`), and the focus on it is kept.
              <button type="button" onClick={more} aria-disabled="true" aria-busy="true" className="h-11 w-full text-sm text-muted hover:bg-active hover:text-ink aria-disabled:cursor-default md:h-9">
                读取中…
              </button>
            ) : found.items.length < found.total ? (
              // While the first page of other words is on its way, the way stays and takes no press (see `more`).
              <button type="button" onClick={more} aria-disabled={found.status === 'going' || undefined} aria-busy={found.status === 'going' || undefined} className="h-11 w-full text-sm text-muted hover:bg-active hover:text-ink aria-disabled:cursor-default md:h-9">
                更多结果（已显示 {found.items.length} 条{found.truncated ? `，${truncatedNote(found.sort)}` : ''}）
              </button>
            ) : (
              <p ref={said} tabIndex={-1} className="px-4 py-3 text-xs text-muted focus:outline-none">
                共 {found.total} 条{found.truncated ? `，${truncatedNote(found.sort)}；把词加多可以缩小范围。` : '，已是全部'}
              </p>
            )}
          </>
        )}
      </section>
    </div>
  );
}

/** What was found of a message: its beginning with the words in the colour of data, and where they were found. */
function HitBody({ item, keywords }: { item: SearchItem; keywords: string[] }) {
  const text = previewOf(item.message, { paragraphs: 3, fileNames: false });
  return (
    <>
      <span className="line-clamp-3 whitespace-pre-line">
        {highlightParts(text, keywords).map((part, at) =>
          part.hit ? (
            <mark key={at} className="bg-transparent font-medium text-data">
              {part.text}
            </mark>
          ) : (
            <span key={at}>{part.text}</span>
          ),
        )}
      </span>
      <span className="mt-0.5 block text-xs text-muted">命中：{hitWords(item.hits, item.message.type) || '没有显示出来的内容'}</span>
    </>
  );
}
