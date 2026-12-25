/**
 * Several channels' syncs held in one hand, with the ways of one.
 *
 * The workbench starts them together once it listens, stops them together
 * before the database closes, and asks them together for "sync now"; the pages
 * ask for each by its channel. One channel that cannot be started, or has no
 * way to run on request, costs that channel alone: the others are started and
 * can be stopped, and where a channel cannot answer, null stands.
 *
 * Nothing here throws but `stop`: it says the first failure of a channel's
 * stop, and only once every channel has been stopped and waited for.
 */
import { sanitizeError } from '../logging/log.js';

/**
 * @param {({ start?: Function, stop?: Function, runNow?: Function, state: Function } | null | undefined)[]} list
 *   each channel's sync, in the order the pages list the channels; a missing one is left out
 */
export function groupSyncs(list) {
  const members = list.filter((one) => one !== null && one !== undefined);

  /** How a channel that could not be started is said to have ended. The words of the error as the log keeps them. */
  const notStarted = (err) => ({ status: 'error', how: 'not started', conversations: [], error: sanitizeError(err) });

  return {
    /**
     * Starts every channel at once. Resolves, once every first run has ended,
     * with how each of them ended, in the order the channels were given; a
     * channel whose start threw is resolved with an error of its own.
     *
     * A channel whose start throws is told at once to `onFailed`, with how it
     * is said to have ended and its place among the channels: the others may
     * be busy with a first import for minutes, and whoever started them
     * should not learn of it only then.
     * @param {(outcome: object, place: number) => void} [onFailed]
     * @returns {Promise<object[]>}
     */
    async start(onFailed) {
      return Promise.all(
        members.map(async (one, place) => {
          try {
            const first = one.start();
            return first && typeof first.then === 'function' ? await first : (first ?? null);
          } catch (err) {
            const outcome = notStarted(err);
            onFailed?.(outcome, place);
            return outcome;
          }
        }),
      );
    },

    /**
     * Asks every channel to stop and waits for every one of them, whatever one
     * of them does. A channel whose stop fails does not keep the others from
     * being stopped, and each is waited for; then the first failure is heard.
     * @returns {Promise<void>}
     * @rejects with the error of the first channel whose stop failed, in the order the channels were given
     */
    async stop() {
      const stopped = await Promise.allSettled(members.map((one) => Promise.resolve().then(() => one.stop?.())));
      const failed = stopped.find((one) => one.status === 'rejected');
      if (failed) throw failed.reason;
    },

    /**
     * Asks every channel that can to run now, and waits for all of them.
     * @returns {Promise<(object | null)[]>} how each run ended; null for a channel that was going on already, or that cannot run on request
     */
    async runNow() {
      return Promise.all(members.map((one) => (typeof one.runNow === 'function' ? one.runNow() : null)));
    },

    /**
     * How one channel's sync is going, as its `state` says.
     * @param {string} [channel] 'wecom' when nothing is named
     * @returns {object | null} null for a channel there is no sync of
     */
    state(channel = 'wecom') {
      return members.find((one) => one.state().channel === channel)?.state() ?? null;
    },

    /** How every channel's sync is going, in the order the channels were given. @returns {object[]} */
    states() {
      return members.map((one) => one.state());
    },

    /**
     * The sync of one channel, by its channel.
     * @param {string} channel
     * @returns {object | null} null for a channel there is no sync of
     */
    get(channel) {
      return members.find((one) => one.state().channel === channel) ?? null;
    },
  };
}
