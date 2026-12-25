import type { ReactNode } from 'react';
import { avatarOf } from '../lib/avatar.ts';
import { CHANNELS } from '../lib/channels.ts';
import { countWord } from '../lib/format.ts';

/**
 * The small parts every page is built of: where something comes from, who
 * said it, what is on, and how much is new. None of them carries colour of
 * its own except the count, which is data.
 */

/**
 * Where a message or a conversation comes from, told by the workbench's own
 * mark: its three channels as three dots, the one it came from filled.
 * The channel is told by position, not by colour: the one hue of the
 * workbench is kept for what is new. Its size is its own; `className` adds to
 * it (where it stands), for without a size the mark would grow to fill what
 * holds it.
 */
export function ChannelMark({ channel, className }: { channel: string; className?: string }) {
  const at = CHANNELS.findIndex((one) => one.id === channel);
  const name = CHANNELS.find((one) => one.id === channel)?.name ?? channel;
  return (
    <svg viewBox="0 0 8 16" className={`h-4 w-2 shrink-0 ${className ?? ''}`} role="img" aria-label={name} focusable="false">
      {CHANNELS.map((one, index) => (
        <circle key={one.id} cx="4" cy={3 + index * 5} r="1.6" className={index === at ? 'fill-ink' : 'fill-border'} />
      ))}
    </svg>
  );
}

/**
 * The channel in words, as a row is read by it: the mark with the channel's
 * short name beside it, in a small tag. Two channels are synced now and
 * their messages stand side by side in one list; the mark alone asks to be
 * counted. The tag is said to whoever hears the page by the name it writes
 * and the channel's whole name after it ("企微，企业微信"): what is said
 * begins with what is seen, so that a name spoken at it finds it. Where the
 * row already writes the name (the status of the channels), the mark alone
 * is enough.
 */
export function ChannelTag({ channel, className }: { channel: string; className?: string }) {
  const known = CHANNELS.find((one) => one.id === channel);
  return (
    <span role="img" aria-label={known === undefined ? channel : `${known.short}，${known.name}`} className={`inline-flex h-5 shrink-0 items-center gap-1 rounded-control border border-border px-1.5 text-xs leading-4 whitespace-nowrap text-muted ${className ?? ''}`}>
      <ChannelMark channel={channel} className="h-3 w-1.5" />
      {known?.short ?? channel}
    </span>
  );
}

/** A person: the first character of their name on their own pale tint. It decorates a name that is written beside it. */
export function Avatar({ id, name, className }: { id: number; name: string; className?: string }) {
  const { initial, tint } = avatarOf(id, name);
  return (
    <span aria-hidden="true" className={`inline-flex shrink-0 items-center justify-center rounded-full text-xs font-medium tint-${tint} ${className ?? 'size-6'}`}>
      {initial}
    </span>
  );
}

/** How much is new, as a row shows it: nothing at zero, the number, and "more than this" at the end of what is counted. */
export function Count({ count }: { count: number }) {
  const word = countWord(count);
  // A number is said with its noun when it is read, and alone where the row says it.
  return word === '' ? null : <span className="text-sm text-data tabular-nums">{word}</span>;
}

/** A switch in a row of filters: on or off, and the page is told when it is turned. Forty-four high on a phone, as everything that is touched there is. */
export function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={`flex h-11 items-center rounded-control border px-3 text-sm whitespace-nowrap transition-colors md:h-8 ${on ? 'border-ink bg-active text-ink' : 'border-control bg-surface text-muted hover:text-ink'}`}
    >
      {children}
    </button>
  );
}

/** A choice among a few, in a row of filters. Its name is said to whoever cannot see the row. */
export function Pick({ label, value, options, onChange }: { label: string; value: string; options: { value: string; label: string }[]; onChange: (value: string) => void }) {
  // The label is placed, so that its hidden name stays inside the row that scrolls and does not widen the page.
  return (
    <label className="relative inline-flex h-11 items-center md:h-8">
      <span className="sr-only">{label}</span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-full rounded-control border border-control bg-surface px-2 text-sm text-ink md:pr-6"
      >
        {options.map((one) => (
          <option key={one.value} value={one.value}>
            {one.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * A switch on its own row: what it switches is written at the left, the
 * switch stands at the right. On is near-black, the one primary colour. The
 * whole row is the switch, forty-four high on a phone. While its change is
 * on its way (`busy`) a press is ignored and the switch says so, but it keeps
 * the focus: it is not disabled.
 */
export function Switch({ on, onChange, busy = false, children }: { on: boolean; onChange: (on: boolean) => void; busy?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      onClick={() => {
        if (!busy) onChange(!on);
      }}
      className="flex h-11 w-full items-center justify-between gap-3 text-sm text-ink aria-disabled:text-muted md:h-9"
    >
      {children}
      <span aria-hidden="true" className={`block h-5 w-9 shrink-0 rounded-full transition-colors ${on ? 'bg-primary' : 'bg-control'}`}>
        <span className={`block size-4 translate-y-0.5 rounded-full bg-surface transition-transform ${on ? 'translate-x-4' : 'translate-x-0.5'}`} />
      </span>
    </button>
  );
}

/**
 * What stands for a picture the browser could not open: its file is on this
 * computer, but it is not sent as a picture (the name says one and the
 * content is another, or it is above the limit), or the answer did not come.
 * The frame says so; where a link may stand (not inside the link of a row of
 * a list), the picture is offered as a download.
 */
export function BrokenPicture({ download, className }: { download?: string; className?: string }) {
  return (
    <span className={`flex min-h-16 min-w-40 flex-col items-center justify-center rounded-card border border-dashed border-control px-2 py-1 text-xs text-muted ${className ?? ''}`}>
      <span>图片打不开。</span>
      {download !== undefined && (
        <a href={download} download className="-my-1 flex min-h-11 min-w-11 items-center justify-center px-2 text-ink underline underline-offset-4 hover:bg-active">
          下载
        </a>
      )}
    </span>
  );
}
