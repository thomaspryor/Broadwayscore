/**
 * Static list of opera show ID slugs. Opera shows currently live under the
 * /show/{slug}-off-broadway-{year} URL pattern (the off-broadway routing
 * convention is structural and shared with Off-Broadway shows). This list
 * exists so the UI can render opera-aware chrome (Opera pill, methodology
 * footer) on opera show pages without needing per-page data fetches.
 *
 * **Maintenance:** when a new Met production is added to shows.json with
 * `type: 'opera'`, add its ID prefix here. Notion 363637c5-416f-8113 tracks
 * auto-generating this from `getOperaShows()` at build time so the list
 * doesn't drift.
 */
export const OPERA_SHOW_ID_PREFIXES: ReadonlySet<string> = new Set([
  // English National Opera (BRO-6782; existing West End rows reclassified to opera)
  'tosca-english-national-opera-west-end',
  'adriana-mater-english-national-opera-west-end',
  'iphigenie-en-tauride-english-national-opera-west-end',
  'breaking-the-waves-english-national-opera-west-end',
  // ENO at the London Coliseum, retyped to opera (BRO-7170)
  'trial-by-jury-and-the-zoo-english-national-opera-west-end',
  'angels-bone-west-end',
  // ENO La Traviata discovered through Official London Theatre (BRO-9548)
  'la-traviata-west-end',
  // ENO Porgy and Bess, London Coliseum 2018 (BRO-10073)
  'porgy-and-bess-west-end',
  // San Francisco Opera (BRO-6782)
  'the-monkey-king-off-broadway',
  'simon-boccanegra-off-broadway',
  'mary-queen-of-scots-off-broadway',
  // Royal Opera House (BRO-6766)
  'a-masked-ball-off-west-end',
  'parsifal-off-west-end',
  'gotterdammerung-off-west-end',
  'cosi-fan-tutte-off-west-end',
  'la-gioconda-off-west-end',
  'hercules-off-west-end',
  // Met
  'innocence-off-broadway',
  'el-ultimo-sueno-de-frida-y-diego-off-broadway',
  'la-traviata-off-broadway',
  'eugene-onegin-off-broadway',
  'tristan-und-isolde-off-broadway',
  'the-amazing-adventures-of-kavalier-and-clay-off-broadway',
  'andrea-chenier-off-broadway',
  'arabella-off-broadway',
  'la-boheme-off-broadway',
  'carmen-off-broadway',
  'don-giovanni-off-broadway',
  'la-fille-du-regiment-off-broadway',
  'madama-butterfly-off-broadway',
  'porgy-and-bess-off-broadway',
  'i-puritani-off-broadway',
  'la-sonnambula-off-broadway',
  'turandot-off-broadway',
  'aida-off-broadway',
  'cosi-fan-tutte-off-broadway',
  'la-fanciulla-del-west-off-broadway',
  'jenufa-off-broadway',
  'lincoln-in-the-bardo-off-broadway',
  'macbeth-off-broadway',
  'manon-off-broadway',
  'maria-stuarda-off-broadway',
  'medea-off-broadway',
  'otello-off-broadway',
  'parsifal-off-broadway',
  'der-rosenkavalier-off-broadway',
  'samson-et-dalila-off-broadway',
  'silent-night-off-broadway',
  'tosca-off-broadway',
]);

/**
 * Returns true if the given show ID or slug refers to a Met Opera production.
 * Accepts ids with or without a trailing -YYYY (e.g. both
 * "eugene-onegin-off-broadway-2026" and "eugene-onegin-off-broadway").
 */
export function isOperaShowId(idOrSlug: string | null | undefined): boolean {
  if (!idOrSlug) return false;
  // Strip trailing -YYYY year suffix if present
  const stripped = idOrSlug.replace(/-\d{4}$/, '');
  return OPERA_SHOW_ID_PREFIXES.has(stripped);
}

/**
 * Returns true if the given pathname is a Met Opera show detail page
 * (e.g. /show/eugene-onegin-off-broadway-2026).
 */
export function isOperaShowPath(pathname: string): boolean {
  if (!pathname.startsWith('/show/')) return false;
  const slug = pathname.slice(6).split('?')[0].split('#')[0];
  return isOperaShowId(slug);
}
