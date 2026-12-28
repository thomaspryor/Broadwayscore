// LIVE-DATA-LANE: compares the committed season reference with private core data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { referenceCoverage } = require('../../scripts/lib/we-season-reference.js');
const { addShowsFromPlans } = require('../../scripts/lib/pending-add-shows.js');
const reference = JSON.parse(readFileSync(new URL('../../data/audit/we-season-reference/2015-2016.json', import.meta.url), 'utf8')).reference;
const expected = [
  { title: 'The Rocky Horror Show', venue: 'Playhouse Theatre', start: '2015-09-11', showId: 'the-rocky-horror-show-west-end-2015', closingDate: '2015-09-26' },
  { title: 'The Secret Garden', venue: 'Ambassadors Theatre', start: '2016-07-27', showId: 'the-secret-garden-west-end-2016', closingDate: '2016-08-31' },
];
const isEntry = (r, e) => e.title === r.title && e.venue === r.venue && e.start === r.start;

test('the 2015-16 reference retains both specific productions', () => {
  for (const entry of expected) assert.equal(reference.filter(r => isEntry(r, entry)).length, 1, entry.title);
});

test('both productions are on the site as closed runs with their sourced closing dates', t => {
  let data;
  try {
    data = JSON.parse(readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('core show data is absent');
    throw error;
  }
  const live = Array.isArray(data) ? data : data.shows;
  assert.ok(Array.isArray(live), 'core show data must contain a shows array');
  // The add-show plan lands before it is applied, so its rows count only while it is still pending.
  // Once applied, rejected or gone, the rows must be in the live data.
  let plan = null;
  try { plan = JSON.parse(readFileSync(new URL('../../data/pending-fixes/bro-9839.json', import.meta.url), 'utf8')); } catch { /* no plan: live rows only */ }
  const queued = plan?.status === 'pending' ? addShowsFromPlans([plan]) : [];
  const liveIds = new Set(live.map(s => s.id));
  const shows = [...live, ...queued.filter(s => !liveIds.has(s.id))];
  const { present, missing } = referenceCoverage({ reference: reference.filter(r => expected.some(e => isEntry(r, e))), shows });
  assert.deepEqual(missing, [], 'a production is missing from the site');
  for (const entry of expected) {
    assert.equal(present.find(r => isEntry(r, entry)).showId, entry.showId);
    const show = shows.find(s => s.id === entry.showId);
    assert.equal(show.status, 'closed', `${entry.showId} must not read as running`);
    assert.equal(show.closingDate, entry.closingDate, `${entry.showId} closing date`);
    if (!liveIds.has(entry.showId)) t.diagnostic(`${entry.showId} is queued, not yet applied`);
  }
});
