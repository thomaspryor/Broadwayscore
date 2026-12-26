// LIVE-DATA-LANE: reads data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-8610: the two live-data venueForms class guards, split out of outlet-listing-compound-venue.test.mjs so its
// pure tests stay in the blocking batch. Each scans every venue in shows.json through the real venueForms.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const helpers = require('./outlet-listing-helpers.js');

// Class guard: no venue in shows.json yields an extra form that is only generic or place words, and a
// comma venue yields none. Fails if the filters in venueForms regress.
test('class: no show venue in shows.json yields a generic or city-less extra form', (t) => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'shows.json');
  if (!fs.existsSync(file)) return t.skip('data/shows.json not present (private data)');
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  const shows = Array.isArray(j) ? j : j.shows;
  const bad = [];
  for (const v of new Set([...shows.map((x) => String(x.venue || '')).filter(Boolean), 'Chicago Theatre, Chicago', 'London Theatre, London'])) {
    // BRO-8610: a curated spoken name (title-match VENUE_ALIASES `spoken`, e.g. "rsc rst") is a hand-checked
    // unique house name, not a form derived by cutting the city off, so it is the one allowed extra.
    const curated = new Set(require('./title-match').spokenVenueForms(v));
    const forms = helpers.venueForms({ venue: v });
    // BRO-8610: and a house whose own name carries the city ("leeds playhouse" from "Leeds Playhouse, Leeds") is not city-less.
    const city = helpers.hyphenSpaced(v.split(',')[1] || '');
    // ...as long as it keeps a word that is neither the city nor a generic venue word ("chicago theatre" is prose).
    const generic = new Set(['theatre', 'theater', 'theatres', 'theaters', 'stage', 'hall', 'house', 'playhouse', 'the', 'of', ...city.split(/\s+/)]);
    const derived = forms.slice(1).filter((f) => !curated.has(f) && !(city && ` ${f} `.includes(` ${city} `) && f.split(/\s+/).some((w) => !generic.has(w))));
    if (v.includes(',') && derived.length) bad.push(`comma venue with extra forms: ${v}`);
    for (const f of forms.slice(1)) {
      const words = f.split(/\s+/);
      if (words.length < 2 || /[()]/.test(f) || words.every((w) => w.length < 2 || ['new', 'york', 'london', 'theatres', 'theaters', 'theatre', 'theater', 'stage', 'main'].includes(w))) bad.push(`${v} -> ${f}`);
    }
  }
  assert.deepEqual(bad, []);
});

// Class guard: every show the poller must be able to confirm from a page with no credits on
// file has a venue form a page can carry. Fails if venueForms regresses to the whole string.
test('class: every credit-less show with a House/Stage venue in shows.json yields a house form', (t) => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'shows.json');
  if (!fs.existsSync(file)) return t.skip('data/shows.json not present (private data)');
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  const shows = Array.isArray(j) ? j : j.shows;
  const compound = shows.filter((s) => /\//.test(String(s.venue || '')) && !(s.cast && s.cast.length) && s.status !== 'closed');
  const bad = compound.filter((s) => helpers.venueForms(s).length < 2 && String(s.venue).split('/')[0].trim().split(/\s+/).length >= 2);
  assert.deepEqual(bad.map((s) => `${s.id} | ${s.venue}`), []);
});
