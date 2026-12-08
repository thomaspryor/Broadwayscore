'use strict';
/**
 * Keep only slugs deep-research-commercial would actually research.
 * BRO-9017 item 3: update-show-status.yml dispatched deep research for EVERY
 * opened show; the script skips non-Broadway shows, so recent runs researched
 * 0 shows and burned a runner each. Filter at dispatch with the same
 * isCommercialScope predicate the script applies.
 */
const { isCommercialScope } = require('./commercial-scope');

function filterCommercialScopeSlugs(csv, shows) {
  const list = Array.isArray(shows) ? shows : (shows && shows.shows) || [];
  const byKey = new Map();
  for (const s of list) {
    if (s.id) byKey.set(s.id, s);
    if (s.slug && !byKey.has(s.slug)) byKey.set(s.slug, s);
  }
  const keep = [];
  const dropped = [];
  for (const slug of String(csv || '').split(',').map(x => x.trim()).filter(Boolean)) {
    (isCommercialScope(byKey.get(slug)) ? keep : dropped).push(slug);
  }
  return { keep: [...new Set(keep)], dropped };
}

module.exports = { filterCommercialScopeSlugs };

if (require.main === module) {
  const shows = require('../../data/shows.json');
  const { keep, dropped } = filterCommercialScopeSlugs(process.argv[2], shows);
  if (dropped.length) console.error(`Out of commercial scope, not dispatched: ${dropped.join(',')}`);
  process.stdout.write(keep.join(','));
}
