/**
 * Ticket outline icon: the site's stand-in wherever a show has no poster or a
 * section needs a generic "theatre" mark. Replaces the theater masks emoji,
 * which the owner has banned site-wide (BRO-9175).
 *
 * Sized in em by default, so it takes the font size of whatever wrapper used
 * to hold the emoji (text-xl, text-3xl, ...). Decorative: hidden from screen readers.
 */
export default function TicketGlyph({ className = 'inline-block w-[1em] h-[1em] align-[-0.125em]' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true" focusable="false">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M15 5v2m0 4v2m0 4v2M5 5a2 2 0 00-2 2v3a2 2 0 110 4v3a2 2 0 002 2h14a2 2 0 002-2v-3a2 2 0 110-4V7a2 2 0 00-2-2H5z"
      />
    </svg>
  );
}
