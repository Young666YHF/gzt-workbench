/** The three channels the workbench gathers messages from, in the order the pages list them. `short` is how a small tag beside a message names the channel. */
export const CHANNELS = [
  { id: 'wecom', name: '企业微信', short: '企微' },
  { id: 'mail', name: '集团邮箱', short: '邮件' },
  { id: 'qmx', name: '量子密信', short: '密信' },
] as const;

/** The channels the pages read in their lists and in their stream: all three. The mail is read from the workbench's own copies of what the server keeps. */
export const SYNCED = CHANNELS.filter((one) => one.id === 'wecom' || one.id === 'mail' || one.id === 'qmx');

/**
 * The channel an address names, as the filters read it: one of the three, or
 * '' for all of them when it names none — a word that is no channel; nothing.
 */
export const channelOf = (value: string | undefined): string => (SYNCED.some((one) => one.id === value) ? (value ?? '') : '');
