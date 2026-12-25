import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { formatWhen } from '../../lib/format.ts';
import { peoplePath } from '../../lib/filters.ts';
import { MOST_FOUND, peopleTally } from '../../lib/people.ts';
import { firstPageOutstanding } from '../../lib/pager.ts';
import type { PeopleAnswer, Person } from '../../lib/types.ts';
import { useApi, usePager } from '../../lib/useApi.ts';
import { Icon } from '../../shell/Icon.tsx';
import { PageHeader } from '../../shell/PageHeader.tsx';
import { Avatar, ChannelTag, Count } from '../../shell/parts.tsx';
import { BlockError, EmptyLine, Loading } from '../../shell/States.tsx';
import { ListFoot } from '../inbox/ConversationList.tsx';

/**
 * The people: everyone who has a single chat with the owner, in the order of
 * the list of conversations, a page at a time; and, for a word in the box,
 * everyone whose name holds it (those who never had a single chat with the
 * owner among them), the fifty the workbench answers, with how many matched
 * said above them. The word is asked for when nothing is typed for a moment,
 * and at once on Enter. It is kept nowhere but this tab, as the words of a
 * search are, so that a person's page leads back to the list as it was.
 */

/** How long after the last letter typed the word goes out, when Enter is not pressed. */
const QUIET_MS = 300;
/** The most letters a word may hold, as the workbench takes it. */
const WORD_MOST = 100;

const NOT_READ = { kind: 'broken', title: '没读到联系人', detail: '' } as const;

/**
 * The word of the last search, for as long as the page is open in this tab.
 * It is kept here and nowhere else, so that it stays out of the browser's
 * history.
 */
let lastWord = '';

export function PeoplePage() {
  const [word, setWord] = useState(lastWord);
  useEffect(() => {
    lastWord = word;
  }, [word]);
  // The word that was asked for; it follows the one typed after a pause, or at once on Enter.
  const [asked, setAsked] = useState(word.trim());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Whether a word is being put together through an input method: each letter of its spelling passes through the box, and is not a word to look for.
  const [composing, setComposing] = useState(false);

  // The word goes out when nothing is typed for a moment; while one is being composed, only when it is done.
  useEffect(() => {
    if (composing) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      setAsked(word.trim());
    }, QUIET_MS);
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, [word, composing]);

  const askNow = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    if (composing) return;
    setAsked(word.trim());
  };

  return (
    <div className="w-full max-w-3xl">
      <PageHeader title="联系人" />
      <div className="relative mt-4">
        <Icon name="search" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
        <input
          type="search"
          value={word}
          onChange={(event) => setWord(event.target.value)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={(event) => {
            // The Enter that finishes a word of the input method is not the one that asks.
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            askNow();
          }}
          maxLength={WORD_MOST}
          aria-label="找人"
          placeholder="输入名字里的字"
          autoComplete="off"
          className="h-11 w-full rounded-control border border-control bg-surface pr-3 pl-9 text-sm text-ink placeholder:text-muted focus:border-ink md:h-9"
        />
      </div>
      <section aria-label="联系人" className="mt-4 rounded-card bg-surface">
        {/* Another word is another list: nothing of the one before stays on screen under it. */}
        {asked === '' ? <Everyone /> : <Found key={asked} word={asked} />}
      </section>
    </div>
  );
}

/** Everyone who has a single chat with the owner, a page at a time. */
function Everyone() {
  const people = usePager<Person>(peoplePath(), (one) => String(one.id), 50);
  // The first page has nothing to show yet (never read, or read again with nothing on screen): its place is kept by the grey bars.
  if (firstPageOutstanding(people)) {
    return (
      <div className="p-2">
        <Loading rows={8} />
      </div>
    );
  }
  if (people.failed && people.items.length === 0) {
    return (
      <div className="p-4">
        <BlockError failure={people.failure ?? NOT_READ} onRetry={people.reload} />
      </div>
    );
  }
  if (people.items.length === 0) {
    return (
      <div className="p-4">
        <EmptyLine>还没有联系人。</EmptyLine>
      </div>
    );
  }
  return (
    <>
      <PeopleRows people={people.items} />
      <ListFoot list={people} noun="人" />
    </>
  );
}

/** Those whose name holds the word: one page, and how many matched. */
function Found({ word }: { word: string }) {
  const found = useApi<PeopleAnswer>(peoplePath({ q: word, limit: MOST_FOUND }));
  if (found.data === null) {
    return found.failed ? (
      <div className="p-4">
        <BlockError failure={found.failure ?? NOT_READ} onRetry={found.reload} />
      </div>
    ) : (
      <div className="p-2">
        <Loading rows={5} />
      </div>
    );
  }
  if (found.data.items.length === 0) {
    return (
      <div className="p-4">
        <EmptyLine>{`没有名字里有「${word}」的人。`}</EmptyLine>
      </div>
    );
  }
  return (
    <>
      {/* Said above the rows: when some were left out, that is known before reading them. */}
      <p className="px-4 pt-3 pb-1 text-xs text-muted">{peopleTally(found.data.total, found.data.items.length, found.data.truncated)}</p>
      <PeopleRows people={found.data.items} />
    </>
  );
}

/** A row for each person: who they are, and at the far right when the last message of their chat came and how much of it is new. Someone found by a word who never had a single chat with the owner has neither. */
function PeopleRows({ people }: { people: Person[] }) {
  const now = Date.now();
  return (
    <ul className="divide-y divide-rule">
      {people.map((one) => (
        <li key={one.id}>
          <Link to={`/people/${one.id}`} className="flex min-h-16 items-center gap-3 px-4 py-2.5 hover:bg-active">
            <ChannelTag channel={one.channel} />
            <Avatar id={one.id} name={one.name} className="size-8 text-sm" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{one.name === '' ? '（没有名字）' : one.name}</span>
              <span className="mt-0.5 block truncate text-xs text-muted">{one.dept}</span>
            </span>
            <span className="flex shrink-0 flex-col items-end gap-0.5">
              <span className="text-xs whitespace-nowrap text-muted">{one.conversationId === null ? '没有单聊' : one.lastMsgAt === 0 ? '' : formatWhen(one.lastMsgAt, now)}</span>
              <Count count={one.newCount} />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
