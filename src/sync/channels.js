import { createWecomSync } from './wecom/runner.js';
import { createQmxSync } from './qmx/runner.js';
import { createMailSync } from './mail/runner.js';

/**
 * The channels the workbench syncs, in the order the pages list them. Mail talks to a server; the others read archives.
 */

export const SYNCED = ['wecom', 'mail', 'qmx'];

/** What each channel's sync is told besides what every sync is told, by channel. */
const MAKERS = { wecom: createWecomSync, mail: createMailSync, qmx: createQmxSync };

/**
 * For each channel that is on, where its archive is and how often it is
 * asked: from the configuration, each under the name of its channel. A
 * channel switched off is left out, and no sync is made of it.
 * @param {object} config as `loadConfig` gives it
 * @returns {{ channel: string, archivePath: string, pollMs: number, latePollMs: number }[]}
 */
export function channelSettings(config) {
  return SYNCED.filter((channel) => config[channel].enabled === true).map((channel) => {
    if (channel === 'mail') return { channel, mail: config.mail, pollMs: config.mail.inboxPollMs, latePollMs: config.mail.otherPollMs };
    const { archivePath, pollMs, latePollMs } = config[channel];
    return { channel, archivePath, pollMs, latePollMs };
  });
}

/**
 * Makes the sync of one channel.
 * @param {{ channel: string }} options the channel, and what that channel's sync takes (`dbPath`, `archivePath`, `latePollMs`, `pollMs`, `logger`, `audit`, `onEnd`, …)
 * @throws {TypeError} for a channel no sync is made for
 */
export function createChannelSync({ channel, ...options }) {
  const make = Object.hasOwn(MAKERS, channel) ? MAKERS[channel] : undefined;
  if (make === undefined) throw new TypeError(`no sync is made for the channel ${String(channel)}`);
  return make(options);
}
