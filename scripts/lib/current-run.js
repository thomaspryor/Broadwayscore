'use strict';
/**
 * Which show page stands for a production right now.
 *
 * Dec 29 2026 (BRO-10355): the weekly email's Trending list ranked page views
 * by address, so Degenerates linked to the fall run that closed on Nov 8 while
 * every other mention linked to the run playing now. Readers looking for the
 * show land on either page, so an earlier run's views belong to the run that
 * is on, and the link goes there.
 *
 * A closed row gives way only when a run now open or in previews, in the same
 * city and with the same title, lists it in `priorRuns` (matched on first
 * preview or opening date). A different staging of the same title never declares it, so two
 * unrelated Cinderellas stay apart. A run that has not started does not take over.
 */
const { foldDiacritics } = require('./title-match.js');

const PLAYING = new Set(['open', 'previews']);
const cityOf = (c) => (/west-end/.test(c || '') ? 'london' : /broadway/.test(c || '') ? 'new-york' : null);
// A second run can be stored as "Pride - Bridge Theatre".
const plainTitle = (s) => { const t = String(s.title || ''); const tail = ` - ${s.venue}`; return s.venue && t.endsWith(tail) ? t.slice(0, -tail.length) : t; };
const runKey = (s, day) => `${cityOf(s.category)}|${foldDiacritics(plainTitle(s)).toLowerCase().replace(/[^a-z0-9]/g, '')}|${day}`;

/** Map of page address -> address of the run playing now. Holds only addresses that change. PURE. */
function currentRunSlugs(shows) {
  const rows = (shows || []).filter((s) => s && s.slug);
  const live = new Set(rows.map((s) => s.slug));
  const closed = new Map(); // city|title|date -> slugs; two pages on one date are ambiguous, so neither moves
  for (const s of rows) {
    if (s.status !== 'closed' || !cityOf(s.category)) continue;
    for (const day of new Set([s.previewsStartDate, s.openingDate].filter(Boolean))) {
      const key = runKey(s, day);
      closed.set(key, [...(closed.get(key) || []), s.slug]);
    }
  }
  const out = new Map();
  // Oldest first, so when two playing runs claim one earlier run the newer one gets it.
  const playing = [...rows].sort((a, b) => String(a.openingDate || '').localeCompare(String(b.openingDate || '')));
  for (const s of playing) {
    if (!PLAYING.has(s.status) || !Array.isArray(s.priorRuns) || !cityOf(s.category)) continue;
    for (const run of s.priorRuns) {
      const old = (run && run.openingDate && closed.get(runKey(s, run.openingDate))) || [];
      if (old.length === 1 && old[0] !== s.slug) out.set(old[0], s.slug);
    }
  }
  // A renamed page keeps its old address as an alias; views there are the same show's.
  for (const s of rows) {
    for (const alias of Array.isArray(s.aliases) ? s.aliases : []) {
      if (alias && !live.has(alias) && !out.has(alias)) out.set(alias, out.get(s.slug) || s.slug);
    }
  }
  return out;
}

module.exports = { currentRunSlugs };
