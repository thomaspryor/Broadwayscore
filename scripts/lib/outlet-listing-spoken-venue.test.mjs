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

// BRO-8610: ReviewsGate's Middlemarch review (2026-12-04) heads the page "... adapted Nina Raine, RSC, RST"; the show is
// stored as "Royal Shakespeare Theatre, Stratford-upon-Avon" (comma form: city required verbatim) with no cast or
// creative team, so the first pass fetched the page and called it "not confirmed". Fields copied from shows.json.
const MIDDLEMARCH = { id: 'middlemarch-rsc-regional-2026', title: 'Middlemarch', venue: 'Royal Shakespeare Theatre, Stratford-upon-Avon', city: 'stratford-upon-avon-uk', openingDate: '2026-10-29', closingDate: null, status: 'open', market: 'regional', category: 'regional', provisional: true };
// The page's visible header as fetched 2026-12-24 (title line, byline and run line; no review body).
const RG_HEADLINE = 'Middlemarch, George Elliot, adapted Nina Raine, RSC, RSTRuns: Part I 2hrs 33 mins, Part II 2hrs 35 mins plus a 20 min interval | Until Saturday 16th Jan 2027 ⭐️⭐️⭐️⭐️⭐️  Review by Roderick Dungate';
const RG_PAGE = `${RG_HEADLINE} — ReviewsGate Skip to Content ReviewsGate Open Menu ${RG_HEADLINE} Theatre Plays Midlands 4 Dec Written by Rod Dungate Photo credit: Johan Persson Middlemarch George Elliot, adapted Nina Raine RSC, RST Runs: Part I 2hrs 33 mins plus a 20 min interval, Part II 2hrs 35 mins plus a 20 min interval. Till Saturday 16th Jan 2027 Review by Roderick Dungate Performances: Friday 04 December 2026.`;

test('BRO-8610: the Royal Shakespeare Theatre answers to its bare name and to "RSC, RST"', () => {
  const f = venueForms(MIDDLEMARCH);
  assert.ok(f.includes('royal shakespeare theatre') && f.includes('rsc rst'), f.join('|'));
  assert.deepEqual(spokenVenueForms('Royal Shakespeare Theatre'), ['royal shakespeare theatre', 'rsc rst']);
  // ship-check: an en-dash spelling gets the same forms, or the two strings' shows escape each other's rival veto.
  assert.deepEqual(spokenVenueForms('Royal Shakespeare Theatre, Stratford–upon–Avon'), ['royal shakespeare theatre', 'rsc rst']);
});

test('BRO-8610: ReviewsGate\'s Middlemarch page confirms the credit-less RSC show', () => {
  assert.equal(pageConfirmsShow(RG_PAGE, MIDDLEMARCH, { nowMs: Date.parse('2026-12-04'), otherShows: [], headline: RG_HEADLINE }), true);
});

test('BRO-8610: the RSC forms stay narrow (another Swan, the London RSC run, and dedup keys are untouched)', () => {
  // The Stratford Swan got its own RSC forms once shows.json moved Middlemarch there; a Swan elsewhere is not the RSC's.
  assert.deepEqual(spokenVenueForms('Swan Theatre, Stratford-upon-Avon'), ['rsc swan', 'rscs swan', 'rsc rst']);
  for (const v of ['Swan Theatre', 'Swan Theatre, Worcester', 'Swan Theatre, High Wycombe']) assert.deepEqual(spokenVenueForms(v), [], v);
  assert.deepEqual(spokenVenueForms('Barbican Theatre'), []);
  const { canonicalVenue } = require('./title-match');
  assert.equal(canonicalVenue('Royal Shakespeare Theatre, Stratford-upon-Avon'), 'royal', 'matches: [] keeps the dedup key');
  // A page naming only "RSC" (a Barbican transfer review) is not house proof for the Stratford run.
  const london = 'Middlemarch review: the RSC brings Nina Raine\'s adaptation to the Barbican Theatre, London.';
  for (const venue of [MIDDLEMARCH.venue, 'Swan Theatre, Stratford-upon-Avon']) assert.equal(pageConfirmsShow(london, { ...MIDDLEMARCH, venue }, { nowMs: Date.parse('2026-12-04'), otherShows: [] }), false, venue);
});

test('BRO-8610: two running RST shows: the page must name the right title', () => {
  const HAMLET_DASH = { ...MIDDLEMARCH, id: 'hamlet-rsc-regional-2026', title: 'Hamlet', venue: 'Royal Shakespeare Theatre, Stratford–upon–Avon' };
  const hamletPage = 'Hamlet review: RSC, RST. Middlemarch is next in the season.';
  assert.equal(pageConfirmsShow(hamletPage, MIDDLEMARCH, { nowMs: Date.parse('2026-12-04'), otherShows: [HAMLET_DASH] }), false, 'a named RST rival voids rsc rst');
  const OTHER = { ...MIDDLEMARCH, id: 'hamlet-rsc-regional-2026', title: 'Hamlet' };
  assert.equal(pageConfirmsShow(RG_PAGE, OTHER, { nowMs: Date.parse('2026-12-04'), otherShows: [MIDDLEMARCH] }), false);
});

// BRO-8610 cousin: 45 running credit-less regional shows had a "House, City" venue that only the whole string could
// confirm. When the house's own name carries the city, the house alone still names the city.
test('BRO-8610: a comma venue whose house carries the city gains the house form; a city-less house does not', () => {
  assert.ok(venueForms({ title: 'X', venue: 'Chichester Festival Theatre, Chichester' }).includes('chichester festival theatre'));
  assert.ok(venueForms({ title: 'X', venue: 'Bristol Old Vic, Bristol' }).includes('bristol old vic'));
  // ship-check: a house of only city + generic words is prose ("Chicago theatre review"), so it stays whole-string.
  assert.deepEqual(venueForms({ title: 'X', venue: 'Chicago Theatre, Chicago' }), ['chicago theatre chicago']);
  assert.deepEqual(venueForms({ title: 'X', venue: 'Leeds Playhouse, Leeds' }), ['leeds playhouse leeds']);
  // ship-check round 2: filler words name no house.
  for (const v of ['Theatre in Leeds, Leeds', 'Teatro de Madrid, Madrid', 'Theatre Centre Leeds, Leeds', 'Leeds Theatre Company, Leeds', 'Atlanta Theater Co, Atlanta']) {
    assert.equal(venueForms({ title: 'X', venue: v }).length, 1, v);
  }
  assert.deepEqual(spokenVenueForms('Royal Shakespeare Theatre, Stratford-upon-Avon, UK'), ['royal shakespeare theatre', 'rsc rst']);
  assert.deepEqual(venueForms({ title: 'X', venue: 'La Jolla Playhouse, La Jolla, CA' }), ['la jolla playhouse la jolla ca']);
  assert.deepEqual(venueForms({ title: 'X', venue: 'Paramount Theatre, Aurora, IL' }), ['paramount theatre aurora il']);
  assert.deepEqual(venueForms({ title: 'X', venue: 'Citizens Theatre, Glasgow' }), ['citizens theatre glasgow']);
  const ANTIGONE = { id: 'antigone-exits-chichester-regional-2026', title: 'Antigone Exits', venue: 'Chichester Festival Theatre, Chichester', status: 'open', market: 'regional', openingDate: '2026-11-01' };
  const page = 'Antigone Exits review: a bold new staging in the Minerva at Chichester Festival Theatre.';
  assert.equal(pageConfirmsShow(page, ANTIGONE, { nowMs: Date.parse('2026-11-05'), otherShows: [] }), true);
});
