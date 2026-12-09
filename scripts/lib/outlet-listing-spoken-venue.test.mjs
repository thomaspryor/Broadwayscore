// BRO-9078: All That Dazzles' Pinocchio review (2026-12-06) said "Shakespeare's Globe"; the show's venue is "Globe Theatre"
// and it carries no cast or creative team yet, so the page-confirm step could not tie the page to the show. The first pass
// fetched the page, called it "not confirmed", and the sweep filed the review a day later.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { venueForms, pageConfirmsShow, pageNamesTitle } = require('./outlet-listing-helpers');
const { spokenVenueForms } = require('./title-match');

const PINOCCHIO = { id: 'pinocchio-globe-off-west-end-2026', title: 'Pinocchio - Globe', venue: 'Globe Theatre', status: 'open', openingDate: '2026-12-06', cast: [], creativeTeam: [] };
const PAGE = 'Review: Pinocchio (Shakespeare’s Globe) ★★★★ A lively family Christmas show. Pinocchio opened at Shakespeare’s Globe on Saturday and runs to January.';

test('Globe Theatre also answers to Shakespeare’s Globe', () => {
  assert.deepEqual(spokenVenueForms('Globe Theatre'), ['shakespeares globe']);
  assert.ok(venueForms(PINOCCHIO).includes('shakespeares globe'), venueForms(PINOCCHIO).join('|'));
});

test('a credit-less Globe show confirms on a page that names Shakespeare’s Globe', () => {
  assert.ok(pageNamesTitle(PAGE, PINOCCHIO));
  assert.equal(pageConfirmsShow(PAGE, PINOCCHIO, { nowMs: Date.parse('2026-12-07'), otherShows: [] }), true);
});

test('the Sam Wanamaker Playhouse is a different house and gets no Globe form', () => {
  assert.deepEqual(spokenVenueForms('Shakespeare’s Globe - Sam Wanamaker Playhouse'), []);
  assert.deepEqual(spokenVenueForms('Adelphi Theatre'), []);
});

test('one-way: a show stored as Shakespeare’s Globe gains no generic "globe theatre" form', () => {
  const f = venueForms({ title: 'X', venue: 'Shakespeare’s Globe' });
  assert.ok(!f.includes('globe theatre'), f.join('|'));
});

test('a Wanamaker Playhouse rival named on the page blocks the Globe show; a page naming only the rival does not confirm Pinocchio', () => {
  const WAN = { id: 'wan-2026', title: 'The Winter Plot', venue: 'Shakespeare’s Globe - Sam Wanamaker Playhouse', status: 'open', cast: [], creativeTeam: [] };
  const both = 'Review: Pinocchio and The Winter Plot at Shakespeare’s Globe, a double bill of festive shows.';
  assert.equal(pageConfirmsShow(both, PINOCCHIO, { nowMs: Date.parse('2026-12-07'), otherShows: [WAN] }), false);
  const rivalOnly = 'Review: The Winter Plot at Shakespeare’s Globe.';
  assert.equal(pageConfirmsShow(rivalOnly, PINOCCHIO, { nowMs: Date.parse('2026-12-07'), otherShows: [WAN] }), false);
});

test('a headline naming another show at Shakespeare’s Globe does not match the Globe Theatre show', () => {
  const { findMatchingShows, headlineIsTitleAtVenue } = require('./outlet-listing-helpers');
  const hl = 'Review: The Winter Plot at Shakespeare’s Globe';
  assert.deepEqual(findMatchingShows(hl, '', [PINOCCHIO], '', { nowMs: Date.parse('2026-12-07'), publishDate: '2026-12-07' }), []);
  assert.equal(headlineIsTitleAtVenue('The Winter Plot – Shakespeare’s Globe', PINOCCHIO), false);
});
