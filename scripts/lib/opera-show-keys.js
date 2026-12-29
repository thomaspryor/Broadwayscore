'use strict';
// Which show pages are operas, read from shows.json when the site is built (next.config.js puts it in
// NEXT_PUBLIC_OPERA_SHOW_KEYS). The nav used to rely on a hand-kept list in src/lib/opera-show-ids.ts, so each
// newly found opera kept the West End or Off-Broadway label until someone added a line, and the year-less
// prefixes called two plays operas (Macbeth 2012, Medea 2020). BRO-9989.
const fs = require('fs');
const path = require('path');

/** PURE. Every id, slug and old id of an opera, minus any a non-opera show also uses. */
function operaShowKeys(shows) {
  const keysOf = (s) => [s.slug, s.id, ...(Array.isArray(s.aliases) ? s.aliases : [])].filter(Boolean);
  const other = new Set();
  const opera = new Set();
  for (const s of shows || []) for (const k of keysOf(s)) (s.type === 'opera' ? opera : other).add(k);
  return [...opera].filter((k) => !other.has(k)).sort();
}

/** Comma list for the build env; '' when there is no shows.json (a data-less checkout). Unreadable JSON throws. */
function operaShowKeysEnv(file = path.join(__dirname, '..', '..', 'data', 'shows.json')) {
  if (!fs.existsSync(file)) return '';
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  return operaShowKeys(Array.isArray(j) ? j : j.shows).join(',');
}

module.exports = { operaShowKeys, operaShowKeysEnv };
