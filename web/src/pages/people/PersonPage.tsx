import { useId } from 'react';
import { Link, useParams } from 'react-router';
import { formatWhen } from '../../lib/format.ts';
import { toHash } from '../../lib/hashState.ts';
import { lineOf } from '../../lib/messages.ts';
import { channelName } from '../../lib/system.ts';
import type { Conversation, FeedItem, PersonDetail } from '../../lib/types.ts';
import { useApi, usePager } from '../../lib/useApi.ts';
import { PageHeader } from '../../shell/PageHeader.tsx';
import { Avatar, ChannelTag, Count, Switch } from '../../shell/parts.tsx';
import { BlockError, EmptyLine, Loading, Said } from '../../shell/States.tsx';
import { secondaryButton } from '../../shell/styles.ts';
import { FeedList } from '../inbox/FeedList.tsx';
import { useChoice } from '../conversation/useChoice.ts';

/**
 * One person: who they are; the single chat they have with the owner, when
 * there is one, with the way into it and the two choices the owner may make
 * of it; and all this person said, in every conversation, newest first. The
 * last is what they said and not what was said back to them: the chat
 * itself, both ways, is what the card leads to.
 */

/** How many messages one page holds. */
const PAGE = 50;

const NOT_READ = { kind: 'broken', title: '没读到联系人', detail: '' } as const;
/** What is said when there is no such person: the workbench's "not found" in the words of this page. */
const NO_ONE = { kind: 'missing', title: '没有这个联系人', detail: '可能已经不在了，或者地址不对。' } as const;

export function PersonPage() {
  const { id } = useParams();
  const number = Number(id);
  // An address that does not name a person (written by hand) says so at once, without asking the workbench.
  if (!Number.isSafeInteger(number) || number <= 0) {
    return (
      <div className="w-full max-w-3xl">
        <PageHeader title="联系人" />
        <section aria-label="联系人" className="mt-6 rounded-card bg-surface p-4">
          <EmptyLine>没有这个联系人：地址里没有一个联系人的编号。</EmptyLine>
        </section>
      </div>
    );
  }
  // Another person is a page of their own: nothing of the old one is kept.
  return <Pane key={number} id={number} />;
}

function Pane({ id }: { id: number }) {
  const one = useApi<PersonDetail>(`/api/people/${id}`);
  const said = usePager<FeedItem>(`/api/people/${id}/messages`, (item) => String(item.message.id), PAGE);
  const saidHeading = useId();
  const person = one.data?.person ?? null;
  const page = `/people/${id}`;
  const name = person === null || person.name === '' ? '（没有名字）' : person.name;

  return (
    <div className="w-full max-w-3xl">
      {person === null ? (
        <PageHeader title="联系人" />
      ) : (
        // The avatar decorates the name and is not said twice: the heading is the name alone.
        <PageHeader title={name} mark={<Avatar id={person.id} name={person.name} className="size-10 text-lg" />} />
      )}

      {person === null ? (
        one.failed ? (
          <section aria-label="联系人" className="mt-6 rounded-card bg-surface p-4">
            <BlockError
              failure={one.failure?.kind === 'missing' ? NO_ONE : (one.failure ?? NOT_READ)}
              onRetry={one.reload}
              hideRetry={one.failure?.kind === 'missing'}
            />
            {one.failure?.kind === 'missing' && (
              <Link to="/people" className="mt-2 inline-flex min-h-11 items-center text-sm text-ink underline underline-offset-4 hover:bg-active">
                回到联系人
              </Link>
            )}
          </section>
        ) : (
          <div className="mt-4 rounded-card bg-surface p-2">
            <Loading rows={3} />
          </div>
        )
      ) : (
        <>
          <p className="mt-1 text-sm text-muted">
            {channelName(person.channel)}
            {person.dept === '' ? '' : ` · ${person.dept}`}
          </p>
          {one.data?.conversation != null && <TheirChat conversation={one.data.conversation} page={page} />}
          <section aria-labelledby={saidHeading} className="mt-4 rounded-card bg-surface">
            <h2 id={saidHeading} className="px-4 pt-3 pb-1 text-sm font-medium">
              说过的消息
            </h2>
            <p className="px-4 pb-2 text-xs text-muted">在所有会话里，最新的在前。</p>
            <FeedList list={said} from={page} empty={`${name}还没有说过话。`} sameSpeaker />
          </section>
        </>
      )}
    </div>
  );
}

/** The single chat the owner has with a person: what it is and what is new in it, the way into it, and whether it is pinned or muted (the choices save themselves, as they do in the inbox). */
function TheirChat({ conversation, page }: { conversation: Conversation; page: string }) {
  const { conversation: chosen, busy, notice, save } = useChoice(conversation.id);
  const talk = chosen ?? conversation;
  const now = Date.now();
  const line = lineOf(talk);
  return (
    <section aria-label="单聊" className="mt-4 rounded-card bg-surface">
      <div className="flex h-11 items-center justify-between gap-3 pr-2 pl-4">
        <h2 className="text-sm font-medium">单聊</h2>
        <Link to={`/c/${talk.id}${toHash({ from: page })}`} className={secondaryButton}>
          打开会话
        </Link>
      </div>
      <p className="flex items-start gap-3 px-4 pb-1">
        <ChannelTag channel={talk.channel} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{talk.title === '' ? '（没有名字的会话）' : talk.title}</span>
          {line !== '' && <span className="mt-0.5 block truncate text-xs text-muted">{line}</span>}
        </span>
        <span className="flex shrink-0 flex-col items-end gap-0.5">
          <span className="text-xs whitespace-nowrap text-muted">{talk.lastMsgAt === 0 ? '' : formatWhen(talk.lastMsgAt, now)}</span>
          <Count count={talk.newCount} />
        </span>
      </p>
      <div className="px-4 pb-2">
        <Switch on={talk.pinned === 1} busy={busy} onChange={(on) => void save({ pinned: on ? 1 : 0 })}>
          置顶
        </Switch>
        <Switch on={talk.muted === 1} busy={busy} onChange={(on) => void save({ muted: on ? 1 : 0 })}>
          静音
        </Switch>
        {notice !== '' && <Said>{notice}</Said>}
      </div>
    </section>
  );
}
