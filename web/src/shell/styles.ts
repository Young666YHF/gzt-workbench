/**
 * The buttons and links the pages use, written once so they never drift apart.
 *
 * A button whose work is on its way is not `disabled` but `aria-disabled`,
 * with its press ignored: a control that is disabled while it has the focus
 * gives the focus up to the page, and whoever uses the keyboard loses their
 * place (the Escape that would have given a form up then goes nowhere).
 * `disabled` is for what cannot be asked at all, such as making a category
 * that has no name.
 *
 * On a phone (below the landscape tablet's width) every one of these is at
 * least forty-four high, as everything that is touched there is; from that
 * width on they are thirty-six.
 */
export const primaryButton =
  'inline-flex h-11 items-center justify-center rounded-control bg-primary px-4 text-sm font-medium text-surface transition-colors hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 md:h-9';

export const secondaryButton =
  'inline-flex h-11 items-center justify-center rounded-control bg-raised px-3 text-sm text-ink transition-colors hover:bg-active disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 md:h-9';

/** The one way of doing what cannot be taken back: the negative colour on the edge of the button and in its words. It is never a filled field, which would draw the eye to it as a primary choice. */
export const dangerButton =
  'inline-flex h-11 items-center justify-center rounded-control border border-negative px-3 text-sm text-negative transition-colors hover:bg-negative/10 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 md:h-9';

/**
 * A link inside a sentence. On a phone its reach is forty-four high and at
 * least forty-four wide while the line it stands in stays as it was (the
 * room goes up into the space the lines leave each other, and is taken back
 * with a margin), so that a line of text is not pulled apart for the sake of
 * the link in it.
 */
export const sentenceLink = '-mx-1 -my-3 inline-block px-1 py-3 text-ink underline underline-offset-4 hover:bg-active';
