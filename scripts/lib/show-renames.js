/**
 * Which old ids a show used to have, for the daily alert writers (BRO-9678).
 *
 * The writers (write-follow-events.js, write-show-events.js) call a (thing, show) pair
 * news when its show id was never recorded. A renamed show has a new id, so without
 * this its old facts read as today's news: "Degenerates" was renamed on Dec 27 2026,
 * and the next run would have announced its month-old NYT pick and closing date again.
 *
 * Source: data/slug-redirects-compact.json, the site's old address -> current slug map.
 * It is committed, refreshed by rename-show-ids.yml, and holds every shows.json alias.
 */

const fs = require('fs');
const path = require('path');

const REDIRECTS_FILE = path.join(__dirname, '..', '..', 'data', 'slug-redirects-compact.json');
const FEED_FILE = path.join(__dirname, '..', '..', 'public', 'data', 'mobile-shows.json');

/**
 * @param {Record<string,string>} redirects  slug-redirects-compact.json: old id or slug -> current slug
 *   ("~" = several productions share the address, "critic:" and similar = other pages)
 * @param {Array<{id:string,s?:string}>} feedShows  mobile-shows.json `shows` (`s` is the slug)
 * @returns {Map<string,string[]>}  current show id -> its old ids
 */
function oldShowIds(redirects, feedShows) {
  const idsBySlug = new Map();
  const live = new Set();
  for (const s of feedShows || []) {
    if (!s || typeof s.id !== 'string') continue;
    live.add(s.id);
    const slug = s.s || s.id;
    idsBySlug.set(slug, [...(idsBySlug.get(slug) || []), s.id]);
  }
  const out = new Map();
  for (const [old, slug] of Object.entries(redirects || {})) {
    if (typeof slug !== 'string' || slug.startsWith('~') || old.includes(':') || live.has(old)) continue;
    const ids = idsBySlug.get(slug) || [];
    // Two shows on one slug: we cannot tell whose old id it was.
    if (ids.length !== 1) continue;
    out.set(ids[0], [...(out.get(ids[0]) || []), old]);
  }
  return out;
}

/**
 * The same from shows.json `aliases`, for follow-membership.json: built with the member
 * lists, so the file never lists a renamed show without its old id.
 *
 * @param {Array<{id:string,aliases?:string[]}>} shows
 * @returns {Record<string,string[]>}
 */
function oldIdsFromAliases(shows) {
  const live = new Set((shows || []).map(s => s.id));
  const out = {};
  for (const s of shows || []) {
    const old = (Array.isArray(s.aliases) ? s.aliases : []).filter(a => /-\d{4}$/.test(a) && !live.has(a));
    if (old.length) out[s.id] = old;
  }
  return out;
}

/** Two old-id lists joined. */
function mergeOldIds(map, record) {
  const out = new Map(map);
  for (const [id, old] of Object.entries(record || {})) out.set(id, [...new Set([...(out.get(id) || []), ...old])]);
  return out;
}

/**
 * oldShowIds from the files in this checkout. Throws when either is missing or yields
 * nothing: a writer that cannot see renames must not decide what is news.
 */
function loadOldShowIds({ redirectsFile = REDIRECTS_FILE, feedFile = FEED_FILE } = {}) {
  const map = oldShowIds(JSON.parse(fs.readFileSync(redirectsFile, 'utf8')), JSON.parse(fs.readFileSync(feedFile, 'utf8')).shows);
  if (map.size === 0) throw new Error('no renamed shows found in slug-redirects-compact.json; the file looks broken');
  return map;
}

module.exports = { oldShowIds, loadOldShowIds, oldIdsFromAliases, mergeOldIds };
