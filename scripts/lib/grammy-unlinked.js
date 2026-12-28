/**
 * Finds Grammy-nominated albums we failed to link to a tracked show (BRO-10176).
 * Kept out of grammy-awards.js because that file ships in client bundles.
 */

/** Words that differ between an album title and its show's title ("American
 *  Utopia on Broadway" vs "David Byrne's American Utopia"). */
const TITLE_NOISE = new Set(('a an and at from for in new of on or the to with '
  + 'album broadway cast live musical original recording songs').split(' '));

function titleWords(title) {
  return new Set(String(title || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/['\u2019]/g, '').replace(/\bblvd\b/g, 'boulevard')
    .split(/[^a-z0-9]+/).filter(w => w && !TITLE_NOISE.has(w)));
}

/** "Rodgers and Hammerstein's Carousel" -> "Carousel". */
const afterCredit = (title) => String(title || '').replace(/^.*['\u2019]s\s+/, '');

/** All of a's words are in b's. A one-word title must also lead the other, credit
 *  aside ("Ragtime" in "Songs from Ragtime"), or "The Act" matches "I'm Getting
 *  My Act Together". */
function titleWithin(a, b) {
  const words = titleWords(a);
  const other = titleWords(b);
  if (!words.size || ![...words].every(w => other.has(w))) return false;
  const [first] = words;
  return words.size > 1 || first === [...other][0] || first === [...titleWords(afterCredit(b))][0];
}

/** How many years before the ceremony a show may have opened and still be the
 *  album's likely production (Sugar Babies: opened 1979, nominated 1985). */
const OPENED_WITHIN_YEARS = 6;

/**
 * Nominated albums linked to no show although we track a production with a
 * matching title that opened shortly before the ceremony. Each is either a
 * missed link (the show page silently lacks its Grammy: BRO-10176, Harry
 * Potter and seven others) or a deliberate one, which says why in `unlinkedReason`.
 * Titles match when either one's words are all contained in the other's, so an
 * album named after the show plus a subtitle still matches.
 */
function findUnlinkedAlbums(sourceData, shows) {
  const dated = (shows || [])
    .map(s => ({ id: s.id, opened: Number(String(s.openingDate || '').slice(0, 4)), title: s.title }))
    .filter(s => s.opened);
  const out = [];
  for (const { year, nominees } of sourceData || []) {
    for (const n of nominees || []) {
      if (n.showId || n.unlinkedReason) continue;
      const candidates = dated
        .filter(s => s.opened <= year && s.opened >= year - OPENED_WITHIN_YEARS)
        .filter(s => titleWithin(s.title, n.album) || titleWithin(n.album, s.title))
        .map(s => s.id);
      if (candidates.length) out.push({ year, album: n.album, candidates });
    }
  }
  return out;
}

module.exports = { findUnlinkedAlbums };
