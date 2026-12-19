/**
 * Wording for the email list ("opening night emails") and the account nudge.
 *
 * One home for these strings because they drifted apart before: "Subscribed"
 * next to "Sign in" read as "you have an account" (BRO-4893, owner's partner
 * skipped account sign-up because of it), and "no schedule ... just opening
 * night scores" stayed on the site after the Sunday roundup started.
 *
 * Rules: never call list members "subscribed" or "signed up" (account words),
 * and keep the promise honest about the Sunday roundup.
 * The email footers mirror the account line in scripts/lib/email-templates.js.
 */

export type ListMarket = 'broadway' | 'west-end' | 'off-west-end';

// Off-West End shares the West End list (useFormspreeCapture routes it there).
export const marketLabel = (market: ListMarket) =>
  (market === 'west-end' || market === 'off-west-end' ? 'West End' : 'Broadway');

export const EMAIL_LIST_COPY = {
  /** Button that opens the signup form. */
  cta: 'Get opening night emails',
  heading: (market: ListMarket) => `Never Miss a New ${marketLabel(market)} Show`,
  /** What subscribers get. Must mention the Sunday roundup. */
  promise: (market: ListMarket) =>
    `Scores the night each new ${marketLabel(market)} show opens, plus a short Sunday roundup. Unsubscribe anytime.`,
  /** Shown once the browser is on the list. */
  joined: (market: ListMarket) =>
    `You're getting opening night emails for new ${marketLabel(market)} shows.`,
  successTitle: "You're on the list",
} as const;

export const ACCOUNT_NUDGE_COPY = {
  /** Says plainly that the email list is not an account. */
  separate: "Emails aren't an account.",
  pitch: 'Create a free account to save your ratings and the shows you want to see.',
  button: 'Create a free account',
} as const;

/**
 * Per-show email updates (ShowFollowBanner). Not "Follow": the account
 * Watchlist is how signed-in people follow a show, and two kinds of "follow"
 * read as the same thing (BRO-4897).
 */
export const SHOW_EMAIL_COPY = {
  /**
   * Says when the first email comes and how often after that, promising only
   * what the weekly show email does (send-follow-notifications.js: one email
   * on Thursdays, only in weeks when the show has news). So "after it opens",
   * never "the week it opens" or "opening night": a Friday opening is emailed
   * the next Thursday. BRO-9579.
   */
  prompt: (showTitle: string, hasOpened = false) => hasOpened
    ? `${showTitle} news by email. One a week at most, only when something changes.`
    : `${showTitle} score by email after it opens. After that, only when there\u2019s news.`,
  button: 'Email me',
  success: (showTitle: string) => `We'll email you about ${showTitle}`,
} as const;

/**
 * Above the upcoming lists (BRO-9579): what the save ribbon on a poster gets
 * you. "With a free account": a signed-out save stays on the device
 * (ShowPageBookmark) and only account saves are emailed.
 */
export const UPCOMING_SAVE_HINT = 'Tap a poster\u2019s ribbon to save a show. With a free account, we\u2019ll email you its score.';

/** Footer box and link that promote the free account (BRO-4946). */
export const ACCOUNT_PROMO_COPY = {
  heading: (london: boolean) => `Your ${london ? 'theatre' : 'theater'} record, free`,
  pitch: 'Rate the shows you’ve seen and save the ones you want to see, on any phone or computer.',
  signedOutButton: 'Create a free account',
  linkSignedOut: 'Create a free account',
  linkSignedIn: 'My Shows',
} as const;
