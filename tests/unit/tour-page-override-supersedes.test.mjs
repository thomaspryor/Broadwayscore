/**
 * BRO-8751: "Tour candidate: A Christmas Carol national tour" was filed three
 * times in 30 days. The Tours To You page matched a title shared by two
 * different Broadway works, so creation always refused it, and nothing a
 * worker could do settled it: a page override naming the parent was still
 * refused, and the rows recorded under the old guessed parent stayed open
 * forever, re-filing a card every time their alert key changed.
 *
 * Pins: (1) a row a page override contradicts is no longer an open
 * candidate; (2) a parent pinned by an override is built, not refused, when
 * the title names several works; (3) the real override file settles the real
 * A Christmas Carol rows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { supersededByPageOverride, openTourCandidates } = require('../../scripts/lib/tour-roundup-candidate.js');
const { buildTourEntry } = require('../../scripts/lib/tour-entry.js');
const { decideTourCreation } = require('../../scripts/lib/tour-create-decision.js');
const { loadTourPageClasses, overrideProblems } = require('../../scripts/lib/tour-page-class.js');

// Two different works titled "A Christmas Carol" (different writers).
const SHOWS = [
  { id: 'carol-mays-2022', title: 'A Christmas Carol', type: 'play', category: 'broadway', creativeTeam: [{ role: 'Adapted by', name: 'Jefferson Mays' }] },
  { id: 'carol-thorne-2019', title: 'A Christmas Carol', type: 'play', category: 'broadway', creativeTeam: [{ role: 'Playwright', name: 'Jack Thorne' }] },
];
// Fixture retired-id registry: the real one is untracked core data (live-data-lane).
const NO_RETIRED = { has: () => false };
const ROW = {
  key: 'carol-mays-2022:2026-11-29', parentId: 'carol-mays-2022', broadwayShowId: 'carol-mays-2022',
  title: 'A Christmas Carol', type: 'play', source: 'tourstoyou', pageClass: 'production',
  tourScheduleSlug: 'carol-page', url: 'https://tourstoyou.org/shows/carol-page/', segmentStart: '2026-11-29', segmentEnd: '2026-12-23',
};

test('a page override that contradicts a row supersedes it', () => {
  assert.equal(supersededByPageOverride(ROW, {}), false, 'no override: row stands');
  assert.equal(supersededByPageOverride(ROW, { 'carol-page': { class: 'production', parentId: 'carol-mays-2022' } }), false, 'same parent: row stands');
  assert.equal(supersededByPageOverride(ROW, { 'carol-page': { class: 'production', parentId: 'carol-thorne-2019' } }), true, 'other parent');
  assert.equal(supersededByPageOverride(ROW, { 'carol-page': { class: 'production', title: 'X', type: 'play' } }), true, 'standalone');
  assert.equal(supersededByPageOverride(ROW, { 'carol-page': { class: 'event' } }), true, 'not a production');
  const page = { ...ROW, key: 'page:carol-page:2026-11-29', parentId: undefined, broadwayShowId: undefined };
  assert.equal(supersededByPageOverride(page, { 'carol-page': { class: 'production', title: 'X', type: 'play' } }), false, 'standalone row under standalone override stands');
  assert.equal(supersededByPageOverride({ key: 'roundup:x', source: 'bww-roundup' }, { x: { class: 'event' } }), false, 'roundup rows are not page rows');
});

test('openTourCandidates drops a row its page override settled', () => {
  assert.equal(openTourCandidates([ROW], SHOWS, { overrides: {}, retiredIds: NO_RETIRED }).length, 1, 'open without the override');
  assert.equal(openTourCandidates([ROW], SHOWS, { overrides: { 'carol-page': { class: 'production', title: 'Some Carol', type: 'play' } }, retiredIds: NO_RETIRED }).length, 0);
});

test('a parent pinned by a person is not refused for sharing its title with another work', () => {
  const base = { parent: SHOWS[0], shows: SHOWS, decision: { write: {}, notes: [], problem: 'test stop' }, scheduleUrl: ROW.url };
  assert.match(buildTourEntry(base).skip, /names 2 different Broadway works/);
  assert.doesNotMatch(buildTourEntry({ ...base, parentPinned: true }).skip, /different Broadway works/);
  // decideTourCreation pins only from an override naming this exact parent.
  const decide = overrides => decideTourCreation({ candidate: ROW, parent: SHOWS[0], shows: SHOWS, scheduleUrl: ROW.url, html: '', overrides }).reason;
  assert.match(decide({}), /different Broadway works/);
  assert.match(decide({ 'carol-page': { class: 'production', parentId: 'carol-thorne-2019' } }), /different Broadway works/);
  assert.doesNotMatch(decide({ 'carol-page': { class: 'production', parentId: 'carol-mays-2022' } }), /different Broadway works/);
});

test('the real override file is valid and settles the A Christmas Carol page rows', () => {
  const overrides = loadTourPageClasses();
  assert.deepEqual(overrideProblems(overrides), []);
  const o = overrides['a-christmas-carol-1'];
  assert.equal(o && o.class, 'production');
  assert.equal(o.parentId, undefined, 'standalone: none of the tracked works');
  // The ledger rows had the guessed parent a-christmas-carol-2022 (fixture copy, not the live ledger).
  const shows = [{ id: 'a-christmas-carol-2022', title: 'A Christmas Carol', type: 'play', category: 'broadway' }];
  const row = { ...ROW, key: 'a-christmas-carol-2022:2026-11-29', parentId: 'a-christmas-carol-2022', broadwayShowId: 'a-christmas-carol-2022', tourScheduleSlug: 'a-christmas-carol-1' };
  assert.equal(openTourCandidates([row], shows, { overrides: {}, retiredIds: NO_RETIRED }).length, 1);
  assert.equal(openTourCandidates([row], shows, { overrides, retiredIds: NO_RETIRED }).length, 0);
});

test('an override naming an untracked parent keeps the old row (no replacement could be found)', () => {
  const o = { 'carol-page': { class: 'production', parentId: 'typo-2099' } };
  assert.equal(supersededByPageOverride(ROW, o, SHOWS), false);
  assert.equal(openTourCandidates([ROW], SHOWS, { overrides: o, retiredIds: NO_RETIRED }).length, 1);
});

test('the write-time recheck pins the same parent the decision did', () => {
  const { isParentPinned } = require('../../scripts/lib/tour-create-decision.js');
  const o = { 'carol-page': { class: 'production', parentId: 'carol-mays-2022' } };
  assert.equal(isParentPinned('carol-page', SHOWS[0], o), true);
  assert.equal(isParentPinned('carol-page', SHOWS[1], o), false);
  assert.equal(isParentPinned('carol-page', null, o), false);
  assert.equal(isParentPinned(null, SHOWS[0], o), false);
  // create-tour-entries.js must pass it to its under-lock buildTourEntry, or a
  // pinned tour decided 'create' is refused at the write.
  const src = fs.readFileSync('scripts/create-tour-entries.js', 'utf8');
  assert.match(src, /const recheck = buildTourEntry\(\{[^\n]*parentPinned: isParentPinned\(/);
});

test('a standalone override is a person deciding the page is none of the same-title productions', () => {
  const { isStandalonePinned } = require('../../scripts/lib/tour-create-decision.js');
  assert.equal(isStandalonePinned('carol-page', { 'carol-page': { class: 'production', title: 'X', type: 'play' } }), true);
  assert.equal(isStandalonePinned('carol-page', { 'carol-page': { class: 'production', parentId: 'carol-mays-2022' } }), false);
  assert.equal(isStandalonePinned('carol-page', { 'carol-page': { class: 'event' } }), false);
  assert.equal(isStandalonePinned('carol-page', {}), false);
  // A tracked regional production shares the standalone title (the real case:
  // Commonwealth Shakespeare's "Charles Dickens' A Christmas Carol" in Boston).
  const shows = [...SHOWS, { id: 'cdcc-regional-2026', title: "Charles Dickens' A Christmas Carol", type: 'play', category: 'regional' }];
  const cand = { key: 'page:carol-page:2026-11-29', source: 'tourstoyou', title: "Charles Dickens' A Christmas Carol", type: 'play', pageClass: 'production', tourScheduleSlug: 'carol-page', segmentStart: '2026-11-29' };
  const decide = overrides => decideTourCreation({ candidate: cand, parent: null, shows, scheduleUrl: ROW.url, html: '', overrides }).reason;
  assert.match(decide({}), /already has non-tour production/);
  assert.doesNotMatch(decide({ 'carol-page': { class: 'production', title: cand.title, type: 'play' } }), /already has non-tour production/);
  const src = fs.readFileSync('scripts/create-tour-entries.js', 'utf8');
  assert.match(src, /const recheck = buildTourEntry\(\{[^\n]*allowStandaloneOverExisting: isStandalonePinned\(/);
});
