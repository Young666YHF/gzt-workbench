import { useEffect, useRef, useState } from 'react';
import { ApiError, apiPost } from '../../lib/api.ts';
import { collectorNote, describeChannel } from '../../lib/channelsView.ts';
import { useEvent } from '../../lib/EventStreamProvider.tsx';
import { STREAM_OPENED } from '../../lib/eventStream.ts';
import { sessionEnded } from '../../lib/failure.ts';
import { useSession } from '../../lib/session.tsx';
import { useRefreshOn } from '../../lib/useApi.ts';
import { cameOf, nothingToAdd, syncNowWords, wentWrong } from '../../lib/syncNow.ts';
import { channelName, channelsOf, withLive, type ChannelStatus, type Status, type SyncNowAnswer } from '../../lib/system.ts';
import type { ApiState } from '../../lib/useApi.ts';
import { Icon } from '../../shell/Icon.tsx';
import { ChannelMark } from '../../shell/parts.tsx';
import { BlockError, Loading } from '../../shell/States.tsx';
import { Panel, Section } from '../../shell/Section.tsx';
import { secondaryButton } from '../../shell/styles.ts';

/**
 * The channels of the system page: one row for each of the three, saying how
 * its sync stands, what went wrong when something did, and how long ago its
 * source was written to; while a run goes on, how far it has got. What the
 * stream of events says of a channel stands over what the page read.
 *
 * "立即同步" asks the workbench to run the sync of every channel now, and
 * waits for the end of the runs; what comes of them is said under the
 * button: that all is synced, or which channel's run failed. A run that was
 * going on already is not begun again, and when it ends the stream says so.
 */

const NOT_READ = { kind: 'broken', title: '没读到通道', detail: '' } as const;

/** What became of asking for a sync: nothing yet, on its way, or one sentence (in the negative colour when something is wrong). */
type Asking = 'idle' | 'going' | { said: string; trouble: boolean };

export function ChannelsSection({ read }: { read: ApiState<Status> }) {
  const { csrfToken, refresh } = useSession();
  // What the stream last said of each channel. It stands over what was read, and is dropped when a read begins: the answer of that read is newer than the moment it began.
  const [live, setLive] = useState<Record<string, ChannelStatus>>({});
  const [asking, setAsking] = useState<Asking>('idle');
  // Whether this page's own asking for a run is on its way, kept between renderings too: a second press in the same instant as the first is ignored as well.
  const asked = useRef(false);
  useEffect(() => {
    if (read.loading) setLive({});
  }, [read.loading]);
  useEvent<ChannelStatus>('sync.status', (state) => setLive((prev) => ({ ...prev, [state.channel]: state })));
  // A stream that dropped and came back may have missed the end of a run: the status is read again, or a row could say 正在同步 for as long as the stream was down.
  useRefreshOn(STREAM_OPENED, read.reload);

  const rows = read.data === null ? [] : channelsOf(read.data.channels, live);
  // While every channel is going on already, by itself (the workbench syncs on its own schedule), the button can add nothing; while one is free, it runs that one.
  const going = asking === 'going' || nothingToAdd(rows.map(({ state }) => state));

  const syncNow = async () => {
    // While there is nothing to add (above), the button says that a sync is going on and sends nothing.
    if (going || asked.current) return;
    asked.current = true;
    setAsking('going');
    try {
      let status: number | null = null;
      let code = '';
      let answer: SyncNowAnswer | undefined;
      try {
        const result = await apiPost<SyncNowAnswer>('/api/system/sync-now', {}, csrfToken);
        answer = result;
        // The answer says how each channel stands once its run has ended, and that stands over what was read and over what the stream said.
        setLive((prev) => withLive(prev, result));
        status = 200;
      } catch (err) {
        if (sessionEnded(err)) {
          // The session ended: that is the sign-in page's business.
          setAsking('idle');
          void refresh();
          return;
        }
        if (err instanceof ApiError) {
          status = err.status;
          code = err.code;
        }
      }
      const came = cameOf(status, code);
      // A channel whose run failed is named: that everything is synced would not be true of it.
      setAsking({ said: syncNowWords(came, answer), trouble: wentWrong(came, answer) });
    } finally {
      asked.current = false;
    }
  };

  const said = typeof asking === 'object' ? asking : null;
  const now = Date.now();

  return (
    <Section
      title="通道"
      description="企业微信、集团邮箱、量子密信各一路。采集怎么进行、出了什么错，都在这里。同步由工作台自己按时做，也可以在这里请它现在做一次。"
      action={
        <button type="button" onClick={() => void syncNow()} aria-disabled={going || undefined} aria-busy={going} className={secondaryButton}>
          {going ? '正在同步' : '立即同步'}
        </button>
      }
      aside={said !== null && (
        <p role="status" className={`mt-3 text-sm leading-5 ${said.trouble ? 'text-negative' : 'text-muted'}`}>
          {said.said}
        </p>
      )}
    >
      <Panel>
        {read.data === null ? (
          read.failed ? <BlockError failure={read.failure ?? NOT_READ} onRetry={read.reload} /> : <Loading rows={3} />
        ) : (
          <ul className="divide-y divide-rule">
            {rows.map(({ channel, state }) => {
              const name = channelName(channel);
              const words = state === null ? null : describeChannel(state, now);
              // Of a channel in trouble the mark of it is the negative one: the rest of its row, and the other rows, are as they always are.
              const trouble = state?.status === 'error';
              return (
                <li key={channel} className="py-3">
                  <div className="flex items-center gap-3">
                    {trouble ? <Icon name="alert" className="size-4 shrink-0 text-negative" /> : <ChannelMark channel={channel} />}
                    <span className="text-sm">{name}</span>
                    <span className="ml-auto text-right text-sm text-muted">{words === null ? '未接入' : words.line}</span>
                  </div>
                  {state?.status === 'running' && (
                    <div className="mt-2 pl-5">
                      <progress max={1} value={state.progress} aria-label={`${name}同步的进度`} className="block h-1.5 w-full" />
                      <span className="mt-1 block text-xs text-muted">{Math.round(state.progress * 100)}%</span>
                    </div>
                  )}
                  {words !== null && words.note !== '' && <p className={`mt-0.5 pl-5 break-words text-xs leading-5 ${trouble ? 'text-negative' : 'text-muted'}`}>{words.note}</p>}
                  {words !== null && words.archive !== '' && <p className="pl-5 text-xs leading-5 text-muted">{words.archive}</p>}
                  {state !== null && collectorNote(state) !== '' && <p className="pl-5 break-words text-xs leading-5 text-muted">{collectorNote(state)}</p>}
                </li>
              );
            })}
          </ul>
        )}
      </Panel>
    </Section>
  );
}
