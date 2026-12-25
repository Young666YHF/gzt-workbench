/**
 * The workbench's mark: three channels, one dot each, meeting in one. Drawn
 * for this product; the tab icon in index.html repeats it.
 */
export function Mark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 20 20"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M5 5 11 10M5 10h6m-6 5 6-5" />
      <path d="M11 10h4.5" />
      <circle cx="4.5" cy="5" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="4.5" cy="10" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="4.5" cy="15" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="16.5" cy="10" r="1.9" fill="currentColor" stroke="none" />
    </svg>
  );
}
