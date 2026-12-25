// One set of outline glyphs, drawn here: 24-unit grid, 1.5-unit strokes.
const GLYPHS = {
  today: (
    <>
      <rect x="3.75" y="5.25" width="16.5" height="15" rx="2.25" />
      <path d="M3.75 10.5h16.5M8.25 3v4.5M15.75 3v4.5" />
      <circle cx="12" cy="15.5" r="1.25" fill="currentColor" stroke="none" />
    </>
  ),
  todos: (
    <>
      <circle cx="12" cy="12" r="8.25" />
      <path d="m8.25 12.5 2.5 2.5 5-5.5" />
    </>
  ),
  inbox: (
    <path d="M4.5 5.25h15a.75.75 0 0 1 .75.75v10.5a.75.75 0 0 1-.75.75H9.75l-4.5 3.75v-3.75h-.75a.75.75 0 0 1-.75-.75V6a.75.75 0 0 1 .75-.75Z" />
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m15.75 15.75 4.5 4.5" />
    </>
  ),
  // A word asked and answered: the bubble of the inbox with a question in it.
  ask: (
    <>
      <path d="M4.5 5.25h15a.75.75 0 0 1 .75.75v10.5a.75.75 0 0 1-.75.75H9.75l-4.5 3.75v-3.75h-.75a.75.75 0 0 1-.75-.75V6a.75.75 0 0 1 .75-.75Z" />
      <path d="M9.75 9.5a2.25 2.25 0 1 1 3.3 2c-.75.5-1.05 1.1-1.05 1.75" />
      <path d="M12 16h.01" />
    </>
  ),
  system: (
    <>
      <path d="M4 7.5h9M17 7.5h3M4 16.5h3M11 16.5h9" />
      <circle cx="15" cy="7.5" r="2" />
      <circle cx="9" cy="16.5" r="2" />
    </>
  ),
  topics: (
    <>
      <path d="M4 5.25h6.3a1.5 1.5 0 0 1 1.06.44l7.2 7.2a1.5 1.5 0 0 1 0 2.12l-4.05 4.05a1.5 1.5 0 0 1-2.12 0l-7.2-7.2A1.5 1.5 0 0 1 4.75 10.8V5.25Z" />
      <circle cx="8.5" cy="8.5" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  people: (
    <>
      <circle cx="9" cy="8.5" r="3.25" />
      <path d="M3.75 19a5.25 5.25 0 0 1 10.5 0M16 5.5a3.25 3.25 0 0 1 0 6.3M17.5 14.3A5.25 5.25 0 0 1 20.25 19" />
    </>
  ),
  more: (
    <>
      <circle cx="5" cy="12" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="19" cy="12" r="1.1" fill="currentColor" stroke="none" />
    </>
  ),
  pin: <path d="M9 3.75h6l-1.5 6 4.5 3.75v1.5H6v-1.5l4.5-3.75-1.5-6ZM12 15.75v4.5" />,
  'bell-off': (
    <>
      <path d="M9.5 4.75a3.5 3.5 0 0 1 5 3.15c0 2.4.55 3.9 1.2 4.85M6.3 8c0 3.2-1.05 4.6-1.8 5.5h12M10 17a2 2 0 0 0 4 0M4 4l16 16" />
    </>
  ),
  back: <path d="M14.5 5.5 8 12l6.5 6.5" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  refresh: (
    <>
      <path d="M19 12a7 7 0 1 1-2.05-4.95M19 4.5V9h-4.5" />
    </>
  ),
  star: <path d="m12 4 2.5 5.1 5.6.8-4.05 3.95.95 5.6L12 16.8 7 19.45l.95-5.6L3.9 9.9l5.6-.8L12 4Z" />,
  file: (
    <>
      <path d="M7 3.75h6.5L18 8.25v12H7z" />
      <path d="M13.5 3.75v4.5H18" />
    </>
  ),
  image: (
    <>
      <rect x="4.25" y="5.25" width="15.5" height="13.5" rx="1.75" />
      <circle cx="9" cy="10" r="1.5" />
      <path d="m5.5 17 4.5-4.5 3 3 2.5-2.5 3 3" />
    </>
  ),
  download: <path d="M12 4.5v10m-4-4 4 4 4-4M5 19.5h14" />,
  external: (
    <path d="M14 5h5v5M19 5l-8 8M17 13.5v4.75a1 1 0 0 1-1 1H6.25a1 1 0 0 1-1-1V8.5a1 1 0 0 1 1-1H11" />
  ),
  alert: (
    <>
      <path d="M12 4.5 21 19.5H3L12 4.5Z" />
      <path d="M12 10v4.5M12 17h.01" />
    </>
  ),
  'chevron-down': <path d="m7 10 5 5 5-5" />,
  check: <path d="m5.5 12.5 4 4 9-9" />,
  play: <path d="M8 5.5v13l10-6.5-10-6.5Z" />,
  info: (
    <>
      <circle cx="12" cy="12" r="8.25" />
      <path d="M12 11v5M12 8h.01" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.25" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  filter: <path d="M4.5 6h15l-5.5 6.5v5.5l-4 2v-7.5L4.5 6Z" />,
};

export type IconName = keyof typeof GLYPHS;

/** A glyph. It decorates a label that is already there (a button of its own carries its name in `aria-label`), so it is hidden from screen readers. */
export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {GLYPHS[name]}
    </svg>
  );
}
