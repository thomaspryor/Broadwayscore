// LIVE-DATA-LANE: reads data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-10379: comparisons built with the show picker linked creators who have no page (571 shows, all outside Broadway).
import test from 'node:test';
import assert from 'node:assert/strict';
import { getAllShows, getLondonTheaterBySlug, londonVenueHasNoPage, slugify } from '../../src/lib/data-core';
import { getCreativeLink, getUnifiedCreativeProfile } from '../../src/lib/data-creative';
import { foldVenueName } from '../../src/lib/venue-fold';

test('every creator link opens a real page, and a creator with a page never loses the link over spelling', () => {
  const dead: string[] = [];
  const lost: string[] = [];
  let linked = 0;
  for (const show of getAllShows()) for (const m of show.creativeTeam || []) {
    if (!m.name) continue;
    const link = getCreativeLink(m.name, m.role);
    if (link) { linked++; if (!getUnifiedCreativeProfile(link.replace('/creative/', ''))) dead.push(m.name); }
    else if (getUnifiedCreativeProfile(slugify(m.name))) lost.push(m.name);
  }
  assert.ok(linked > 1000, `only ${linked} links: the catalog did not load`);
  assert.deepEqual(dead, []);
  assert.deepEqual(lost, []);
});

test('a London venue is a link exactly when its page exists', () => {
  const london = getAllShows().filter((s) => (s.category === 'west-end' || s.category === 'off-west-end') && s.venue);
  assert.ok(london.length > 500);
  for (const s of london) assert.equal(londonVenueHasNoPage(s), !getLondonTheaterBySlug(slugify(foldVenueName(s.venue))), s.id);
  assert.ok(london.some((s) => s.venue === 'Royal Opera House' && londonVenueHasNoPage(s)), 'the opera-only house has no page');
  assert.ok(london.filter((s) => !londonVenueHasNoPage(s)).length > london.length * 0.9, 'ordinary houses keep their link');
  assert.equal(londonVenueHasNoPage({ category: 'broadway', venue: 'Nowhere' }), false);
});
