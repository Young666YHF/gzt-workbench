import { useEffect, useId, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { countUnit } from '../../lib/format.ts';
import { conversationsPath } from '../../lib/filters.ts';
import { sessionEnded } from '../../lib/failure.ts';
import { canDelete, categoryWords, NO_ANSWER } from '../../lib/topics.ts';
import type { Category, CategoryDetail, Conversation, FeedItem } from '../../lib/types.ts';
import { TWO_COLUMNS, useMedia } from '../../lib/useMedia.ts';
import { useApi, useChange, usePager, type Refused } from '../../lib/useApi.ts';
import { Dialog } from '../../shell/Dialog.tsx';
import { PageHeader } from '../../shell/PageHeader.tsx';
import { BlockError, EmptyLine, Loading, Said } from '../../shell/States.tsx';
import { dangerButton, primaryButton, secondaryButton } from '../../shell/styles.ts';
import { ConversationList } from '../inbox/ConversationList.tsx';
import { FeedList } from '../inbox/FeedList.tsx';
import { ColourDot, ColourPicker, NAME_INPUT, NAME_MOST, useName } from './parts.tsx';

/**
 * One category. Its name is the title of the page, with the ways to change
 * it (its name, its colour) and, for one of the owner's and not of the seven
 * the workbench came with, to delete it. Under them are the conversations in
 * it and the messages of those conversations, the same rows as the feed of
 * everything. A conversation led to from here comes back here.
 *
 * Each change saves itself as it is made, and what could not be done is said
 * where it was asked. Where the landscape tablet's width is, the two lists
 * stand side by side; below it they are shown one at a time, since a list of
 * fifty conversations would push the messages out of reach.
 */

/** How many rows one page of each list holds. */
const PAGE = 50;

/** What is said when the category itself could not be read, before anything is known of it. */
const NOT_READ = { kind: 'broken', title: '没读到分类', detail: '' } as const;

export function TopicPage() {
  const { id } = useParams();
  const number = Number(id);
  // An address that does not name a category (written by hand) says so at once, without asking the workbench.
  if (!Number.isSafeInteger(number) || number <= 0) {
    return (
      <div className="w-full max-w-3xl">
        <PageHeader title="分类" />
        <section aria-label="分类" className="mt-6 rounded-card bg-surface p-4">
          <EmptyLine>没有这个分类：地址里没有一个分类的编号。</EmptyLine>
        </section>
      </div>
    );
  }
  // Another category is a page of its own: nothing of the old one is kept.
  return <Pane key={number} id={number} />;
}

function Pane({ id }: { id: number }) {
  const navigate = useNavigate();
  const one = useApi<CategoryDetail>(`/api/categories/${id}?limit=1`);
  const change = useChange();
  // What the workbench answered to a change since it was read, on top of what it said when it was read.
  const [saved, setSaved] = useState<Category | null>(null);
  const [notice, setNotice] = useState('');
  const [open, setOpen] = useState<'none' | 'name' | 'colour'>('none');
  const [asking, setAsking] = useState(false);
  const [raw, name, setRaw] = useName();
  const rename = useRef<HTMLButtonElement>(null);
  const recolour = useRef<HTMLButtonElement>(null);
  const remove = useRef<HTMLButtonElement>(null);
  // The button the focus comes back to when a way of changing the category closes; it is on screen again only after that.
  const backTo = useRef<'rename' | 'recolour' | null>(null);
  useEffect(() => {
    if (open !== 'none' || backTo.current === null) return;
    (backTo.current === 'rename' ? rename : recolour).current?.focus();
    backTo.current = null;
  }, [open]);

  const category = saved ?? one.data?.category ?? null;

  /** Says why a change was refused, where it was asked. When no answer came, the workbench may have made the change or not: the place where it was asked closes, what the workbench has is read again, and that is said. */
  const notSaved = (answer: Refused) => {
    if (answer.failure.kind !== 'network') {
      // A session that ended is the sign-in page's business: nothing is said of it here.
      if (!sessionEnded(answer.error)) setNotice(categoryWords(answer.error));
      return;
    }
    setOpen('none');
    setAsking(false);
    setSaved(null);
    one.reload();
    setNotice(NO_ANSWER);
  };

  const startName = () => {
    if (change.busy) return;
    setRaw(category?.name ?? '');
    setNotice('');
    setOpen('name');
  };
  const closeName = () => {
    backTo.current = 'rename';
    setOpen('none');
    setNotice('');
  };
  const renameIt = async () => {
    if (name === '' || change.busy) return;
    // The room the owner left around the name is not part of it (the workbench trims it too).
    if (name === category?.name) {
      closeName();
      return;
    }
    const answer = await change.run<Category>('PATCH', `/api/categories/${id}`, { name });
    if (answer.ok) {
      setSaved(answer.data);
      closeName();
      return;
    }
    notSaved(answer);
  };

  const closeColour = () => {
    backTo.current = 'recolour';
    setOpen('none');
    setNotice('');
  };
  const turnColour = () => {
    if (open === 'colour') {
      closeColour();
      return;
    }
    if (change.busy) return;
    setNotice('');
    setOpen('colour');
  };
  const pick = async (color: string) => {
    if (change.busy) return;
    if (color === category?.color) {
      closeColour();
      return;
    }
    const answer = await change.run<Category>('PATCH', `/api/categories/${id}`, { color });
    if (answer.ok) {
      setSaved(answer.data);
      closeColour();
      return;
    }
    notSaved(answer);
  };

  const startAsking = () => {
    if (change.busy) return;
    setNotice('');
    setAsking(true);
  };
  const stopAsking = () => {
    setAsking(false);
    setNotice('');
  };
  const removeIt = async () => {
    if (change.busy) return;
    const answer = await change.run<{ id: number; deleted: boolean }>('DELETE', `/api/categories/${id}`);
    if (answer.ok) {
      // The page of a category that is no more is not one to come back to: the list of categories takes its place.
      void navigate('/topics', { replace: true });
      return;
    }
    notSaved(answer);
  };

  return (
    <div className="w-full max-w-6xl">
      {open === 'name' ? (
        <form
          noValidate
          aria-label="改名"
          onSubmit={(event) => {
            event.preventDefault();
            void renameIt();
          }}
          // Escape gives the name up from anywhere in the form, the buttons included.
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            closeName();
          }}
          className="flex flex-wrap items-center gap-2"
        >
          <input
            value={raw}
            onChange={(event) => setRaw(event.target.value)}
            maxLength={NAME_MOST}
            autoComplete="off"
            aria-label="分类的名字"
            autoFocus
            onFocus={(event) => event.target.select()}
            className={`${NAME_INPUT} min-w-56 flex-1 basis-full md:basis-56`}
          />
          <button type="submit" disabled={name === ''} aria-disabled={change.busy || undefined} className={primaryButton}>
            保存
          </button>
          <button type="button" onClick={closeName} className={secondaryButton}>
            取消
          </button>
          {notice !== '' && (
            <div className="basis-full">
              <Said>{notice}</Said>
            </div>
          )}
        </form>
      ) : (
        <PageHeader title={category?.name ?? '分类'} mark={<ColourDot colour={category?.color} className="size-4 shrink-0" />}>
          {category !== null && (
            <div className="flex flex-wrap items-center gap-2">
              <button ref={rename} type="button" onClick={startName} aria-disabled={change.busy || undefined} className={secondaryButton}>
                改名
              </button>
              <button
                ref={recolour}
                type="button"
                aria-expanded={open === 'colour'}
                onClick={turnColour}
                aria-disabled={change.busy || undefined}
                className={secondaryButton}
              >
                改色
              </button>
              {canDelete(category) && (
                <button ref={remove} type="button" onClick={startAsking} aria-disabled={change.busy || undefined} className={dangerButton}>
                  删除分类
                </button>
              )}
            </div>
          )}
        </PageHeader>
      )}

      {notice !== '' && open === 'none' && !asking && <Said>{notice}</Said>}

      {open === 'colour' && category !== null && (
        <div className="mt-4 rounded-card bg-surface p-4">
          <ColourPicker label="颜色" value={category.color} onPick={(color) => void pick(color)} />
          {notice !== '' && <Said>{notice}</Said>}
        </div>
      )}

      {category === null &&
        (one.failed ? (
          <section aria-label="分类" className="mt-6 rounded-card bg-surface p-4">
            <BlockError failure={one.failure ?? NOT_READ} onRetry={one.reload} hideRetry={one.failure?.kind === 'missing'} />
            {one.failure?.kind === 'missing' && (
              <Link to="/topics" className="mt-2 inline-flex min-h-11 items-center text-sm text-ink underline underline-offset-4 hover:bg-active">
                回到分类
              </Link>
            )}
          </section>
        ) : (
          <div className="mt-4 rounded-card bg-surface p-2">
            <Loading rows={2} />
          </div>
        ))}

      {category !== null && <CategoryLists id={id} conversations={category.conversations} />}

      {asking && category !== null && (
        <Dialog label="删除分类" onClose={stopAsking} closeTo={remove}>
          <div className="max-h-full w-full max-w-sm overflow-y-auto rounded-card bg-surface p-4">
            <h2 className="text-base leading-6 font-medium break-words">删除分类「{category.name}」？</h2>
            <p className="mt-2 text-sm leading-6 text-muted">会话会留着，只是不再属于它。</p>
            {notice !== '' && <Said>{notice}</Said>}
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" onClick={stopAsking} className={secondaryButton}>
                取消
              </button>
              <button type="button" onClick={() => void removeIt()} aria-disabled={change.busy || undefined} className={dangerButton}>
                删除
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}

/** The two lists of a category: the conversations in it, and the messages of those conversations. Below the landscape tablet's width one is shown at a time, the conversations first. */
const BLOCKS = [{ id: 'talks', label: '会话' }, { id: 'feed', label: '消息' }] as const;
type Block = (typeof BLOCKS)[number]['id'];

function CategoryLists({ id, conversations }: { id: number; conversations: number }) {
  const side = useMedia(TWO_COLUMNS);
  const [shown, setShown] = useState<Block>('talks');
  const talks = usePager<Conversation>(conversationsPath({ categoryId: id }), (item) => String(item.id), PAGE);
  const feed = usePager<FeedItem>(`/api/categories/${id}/messages`, (item) => String(item.message.id), PAGE);
  const talksHeading = useId();
  const feedHeading = useId();
  const page = `/topics/${id}`;
  // Both lists are on screen where they stand side by side; below that, the one chosen.
  const off = (block: Block): boolean => !side && shown !== block;

  return (
    <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-[17.5rem_minmax(0,1fr)] xl:grid-cols-[20rem_minmax(0,1fr)]">
      {!side && (
        <nav aria-label="这个分类里的" className="flex gap-6 border-b border-border">
          {BLOCKS.map((one) => (
            <button
              key={one.id}
              type="button"
              aria-pressed={shown === one.id}
              onClick={() => setShown(one.id)}
              // Forty-four wide under a finger on a phone, in the room the two leave each other (the padding is taken back with a margin).
              className={`-mx-2 -mb-px flex h-11 items-center border-b-2 px-2 text-sm ${shown === one.id ? 'border-ink font-medium text-ink' : 'border-transparent text-muted hover:text-ink'}`}
            >
              {one.label}
            </button>
          ))}
        </nav>
      )}
      {/* Each list has its heading when both are on screen; below that the switch above says which is which. */}
      <section aria-labelledby={talksHeading} className={off('talks') ? 'hidden' : 'rounded-card bg-surface'}>
        <h2 id={talksHeading} className="hidden px-4 pt-3 pb-2 text-sm font-medium md:block">
          会话
          {conversations > 0 && <span className="ml-2 text-xs font-normal text-muted">{countUnit(conversations, '个')}</span>}
        </h2>
        <ConversationList list={talks} selected={null} from={page} empty="这个分类里还没有会话。" />
      </section>
      <section aria-labelledby={feedHeading} className={off('feed') ? 'hidden' : 'min-w-0 rounded-card bg-surface'}>
        <h2 id={feedHeading} className="hidden px-4 pt-3 pb-2 text-sm font-medium md:block">
          消息
        </h2>
        <FeedList list={feed} from={page} empty="这个分类里还没有消息。" />
      </section>
    </div>
  );
}
