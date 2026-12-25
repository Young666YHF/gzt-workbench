import { CAN_HAVE_NEW, NEW_OF } from './counts.js';

/**
 * The overview of the home page: how much is new in each channel since the
 * owner last looked, and how the sync of each channel is going.
 *
 * "New" is what `counts.js` counts: what others sent in a single chat, what
 * mentions the owner in a group, arrived after the conversation was read to.
 * A muted conversation is counted apart from the rest: the page shows what
 * asks for the owner's attention first, and what was muted under it. Each
 * channel is counted on its own, by the rule of that channel.
 */

/** One channel with nothing new in it. */
const nothing = (channel) => ({ channel, conversations: 0, count: 0, mutedCount: 0 });

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ channels?: object[], now?: () => number }} [options]
 *   `channels` is how the sync of each channel is going, as the system page shows it; it is passed on as it is given.
 *   A channel is counted that has a sync and no conversation yet; a channel that has conversations and no sync is counted all the same.
 * @returns {{ generatedAt: number, channels: object[], newCounts: { channel: string, conversations: number, count: number, mutedCount: number }[] }}
 *   `conversations` is how many conversations that are not muted have something new in them; `count` is how many messages that is; `mutedCount` the same for the muted ones
 */
export function overview(db, { channels = [], now = () => Date.now() } = {}) {
  const counted = new Map();
  const rows = db.prepare(
    `SELECT channel,
            count (*) FILTER (WHERE muted = 0) AS conversations,
            COALESCE (sum (n) FILTER (WHERE muted = 0), 0) AS count,
            COALESCE (sum (n) FILTER (WHERE muted = 1), 0) AS muted_count
     FROM (SELECT c.channel, c.muted, ${NEW_OF} AS n FROM conversations c WHERE ${CAN_HAVE_NEW})
     WHERE n > 0
     GROUP BY channel
     ORDER BY channel`,
  );
  for (const row of rows.all()) {
    counted.set(row.channel, { channel: row.channel, conversations: Number(row.conversations), count: Number(row.count), mutedCount: Number(row.muted_count) });
  }
  // The channels of the syncs in their order, then any other that has conversations.
  const names = [...new Set([...channels.map((state) => state.channel), ...counted.keys()])];
  return { generatedAt: now(), channels, newCounts: names.map((channel) => counted.get(channel) ?? nothing(channel)) };
}
