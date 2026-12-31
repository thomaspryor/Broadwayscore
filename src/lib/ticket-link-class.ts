/**
 * TicketLink's partner styling, as a pure function (BRO-10287).
 *
 * The first partner button is filled gold with dark text; later partner buttons
 * get a warm tint; other sellers keep the caller's classes. Dark text is only
 * readable on the gold fill, and the fill replaces bg-surface-overlay, so a
 * caller without that background (a small pill, a plain text link) keeps its own
 * text color. Without this the first "Buy From" pill was dark on dark.
 */
export function ticketLinkClass(className: string | undefined, isAffiliate: boolean, linkPosition: number): string {
  const base = className ?? '';
  if (!isAffiliate) return base;
  if (linkPosition !== 0) {
    return base
      .replace(/bg-surface-overlay/g, 'bg-accent-gold/10')
      .replace(/hover:bg-white\/10/g, 'hover:bg-accent-gold/20')
      .replace(/border-white\/10/g, 'border-accent-gold/20')
      .replace(/text-gray-300/g, 'text-accent-gold/85')
      .replace(/hover:text-white/g, 'hover:text-accent-gold');
  }
  const filled = base.includes('bg-surface-overlay')
    ? base
      .replace(/bg-surface-overlay/g, 'bg-accent-gold')
      .replace(/hover:bg-white\/10/g, 'hover:bg-accent-gold/80')
      .replace(/border-white\/10/g, 'border-accent-gold')
      .replace(/text-gray-300/g, 'text-gray-900')
      .replace(/hover:text-white/g, 'hover:text-gray-900')
    : base;
  return filled
    .replace(/py-1\.5/g, 'py-2.5')
    .replace(/px-3/g, 'px-5')
    .replace(/text-xs/g, 'text-sm')
    + ' font-bold shadow-sm shadow-accent-gold/20';
}
