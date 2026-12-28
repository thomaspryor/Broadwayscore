// same-title-venue.mjs: which rows need a venue because the title alone is ambiguous.
//
// 2026-12-27: the London issue listed "Cinderella" (75, London Palladium) and
// "Cinderella" (70, Lyric Hammersmith) with no venue on either row, so it read
// as one show with two scores.

const LONDON = new Set(['west-end', 'off-west-end']);
const NYC = new Set(['broadway', 'off-broadway']);
const cityOf = (s) => (LONDON.has(s.category) ? 'london' : NYC.has(s.category) ? 'nyc' : null);
const titleKey = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/&/g, 'and').replace(/^the\s+/, '').replace(/[^a-z0-9]/g, '');

/**
 * The show's venue when another show now running in the same city has the same
 * title, else ''.
 */
export function venueIfTitleShared(show, shows) {
  if (!show || !show.venue) return '';
  const city = cityOf(show); const key = titleKey(show.title);
  if (!city || !key) return '';
  const shared = (shows || []).some(o => o && o.id !== show.id && ['open', 'previews'].includes(o.status)
    && cityOf(o) === city && titleKey(o.title) === key);
  return shared ? show.venue : '';
}
