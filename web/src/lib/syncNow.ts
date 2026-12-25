/**
 * What the system page says after "sync now" was pressed, from what came of
 * the asking, and when the button has nothing to add.
 */
import { channelName, type ChannelStatus, type SyncNowAnswer } from './system.ts';

/** How the asking of a sync came out: it ran to the end; one was already going; the workbench cannot sync now; or no answer that says came. */
export type SyncNow = { done: true } | { busy: true } | { unavailable: true } | { lost: true };

/**
 * What the answer came to. A run that ended answers with how each channel
 * stands (200); one already going is a conflict (`sync busy`); a workbench
 * that cannot sync now says so (`sync unavailable`). Anything else, and no
 * answer at all, says nothing of how the channel stands.
 */
export function cameOf(status: number | null, code: string): SyncNow {
  if (status === 200) return { done: true };
  if (status === 409 && code === 'sync busy') return { busy: true };
  if (status === 503 && code === 'sync unavailable') return { unavailable: true };
  return { lost: true };
}

/** The channels whose run did not come through, as the answer of "sync now" says of them: it failed (`error`), or the channel did not run (`stopped`). */
export function failedOf(answer?: SyncNowAnswer): ChannelStatus[] {
  return (answer?.channels ?? []).filter((one) => one.status === 'error' || one.status === 'stopped');
}

/** The channels that were going on already when "sync now" was asked, and still were when it answered: their run is not begun again, and the stream says when it ends. */
export function goingOf(answer?: SyncNowAnswer): ChannelStatus[] {
  return (answer?.channels ?? []).filter((one) => one.status === 'running');
}

const names = (ones: ChannelStatus[]): string => ones.map((one) => channelName(one.channel)).join('、');

/**
 * The one sentence the page holds until the stream says how each channel
 * stands. `answer` is what came with the end of the runs; without it nothing
 * is known of the channels, and only that the asking came to its end is said.
 * "已同步。" only when every channel the answer speaks of ran and ended well: a
 * channel whose run failed or did not run is named (the reason is written
 * under the channel's own name, in its row), and so is one still going on.
 */
export function syncNowWords(result: SyncNow, answer?: SyncNowAnswer): string {
  switch (true) {
    case 'done' in result: {
      const failed = failedOf(answer);
      const going = goingOf(answer);
      if (failed.length === 0 && going.length === 0) return '已同步。';
      // What did not come through is said by what became of it: it failed, or the channel did not run.
      const errored = failed.filter((one) => one.status === 'error');
      const halted = failed.filter((one) => one.status === 'stopped');
      const said = [
        ...(errored.length > 0 ? [`${names(errored)}同步出错，原因见下`] : []),
        ...(halted.length > 0 ? [`${names(halted)}没有在同步，原因见下`] : []),
        ...(going.length > 0 ? [`${names(going)}正在同步，结束后这里会自己更新`] : []),
      ];
      const rest = (answer?.channels.length ?? 0) - failed.length - going.length;
      return `${said.join('；')}${rest > 0 ? '；其余已同步' : ''}。`;
    }
    case 'busy' in result:
      return '已经在同步了，结束后这里会自己更新。';
    case 'unavailable' in result:
      return '现在不能同步。';
    default:
      return '没有等到结果，状态未知；过一会儿会自己更新。';
  }
}

/** Whether what is said after the asking is said in the negative colour: nothing that says came, the workbench could not sync now, or the run of a channel did not come through. A channel still going on is no trouble. */
export function wentWrong(result: SyncNow, answer?: SyncNowAnswer): boolean {
  return 'unavailable' in result || 'lost' in result || failedOf(answer).length > 0;
}

/**
 * Whether "sync now" has nothing to add: every channel that has a sync is
 * going on already. While one is free, the button runs that one; a channel in
 * trouble can be asked all the same. A channel the workbench said nothing of
 * (one that is not synced) is left out of the count, and where there is no
 * other, something may still come.
 */
export function nothingToAdd(states: Array<ChannelStatus | null | undefined>): boolean {
  const withSync = states.filter((state): state is ChannelStatus => state !== null && state !== undefined);
  return withSync.length > 0 && withSync.every((state) => state.status === 'running');
}
