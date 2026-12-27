// BRO-7895: the daily job corrects what the "opening date vs review dates" health check detects,
// and the check does not card what that job is about to correct. Fixtures mirror the real cases.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { planOpeningDateMove, splitPendingFixes, MOVABLE_LISTING_SOURCES, PERSON_ONLY_SOURCES } = require('./opening-date-autocorrect.js');
const { findOpeningDateContradiction } = require('./opening-date-contradiction.js');
const { isUnconfirmedDateSource } = require('./date-source-confidence.js');
const { applyMoves, previewMoves } = require('../reconcile-uk-regional-opening-dates.js');

const NOW = '2026-12-26T09:00:00Z';
const rows = (showId, spec, extra = {}) => Object.entries(spec).flatMap(([day, outlets]) =>
  outlets.map((o) => ({ showId, outletId: o, publishDate: day, url: `https://${o}.example/${showId}`, ...extra })));

const daVinci = () => ({
  id: 'da-vincis-laundry-off-west-end-2025', title: "Da Vinci's Laundry", slug: 'da-vincis-laundry-off-west-end-2025',
  category: 'off-west-end', market: 'west-end', type: 'play', status: 'closed', venue: 'Riverside Studios',
  previewsStartDate: '2025-10-06', openingDate: '2025-10-15', closingDate: '2025-10-25',
  openingDateSource: 'whatsonstage', discoverySource: 'we-historical:wos',
});
const daVinciReviews = () => rows('da-vincis-laundry-off-west-end-2025', {
  '2025-10-08': ['theatre-weekly'],
  '2025-10-09': ['broadwayworld', 'the-spy-in-the-stalls', 'thereviewshub', 'thestage', 'west-end-best-friend', 'whatsonstage'],
  '2025-10-10': ['london-box-office', 'londonpubtheatres', 'theatreandtonic'],
});

test('a listing date a week after every review is corrected by the daily job, once, and stops being flagged', () => {
  const shows = [daVinci()];
  assert.ok(findOpeningDateContradiction(shows[0], daVinciReviews(), { now: NOW }), 'the health check flags the stored date');
  const moved = applyMoves(shows, daVinciReviews(), { now: NOW, acks: [] });
  assert.deepEqual(moved.map((m) => [m.show.id, m.openingDate]), [['da-vincis-laundry-off-west-end-2025', '2025-10-09']]);
  assert.equal(shows[0].openingDateSource, 'inferred-from-reviews-reverse');
  assert.equal(shows[0].previewsStartDate, '2025-10-06', 'a real previews date is kept');
  assert.equal(findOpeningDateContradiction(shows[0], daVinciReviews(), { now: NOW }), null);
  assert.equal(applyMoves(shows, daVinciReviews(), { now: NOW, acks: [] }).length, 0);
});

test('a date collapsed onto previews moves and drops the now-impossible previews date', () => {
  const shows = [{ ...daVinci(), openingDateSource: 'theatricalia-first-performance', previewsStartDate: '2025-10-15' }];
  applyMoves(shows, daVinciReviews(), { now: NOW, acks: [] });
  assert.equal(shows[0].openingDate, '2025-10-09');
  assert.equal(shows[0].previewsStartDate, null);
});

test('a person-backed, pinned or acked date never moves', () => {
  const plan = (extra, acks = []) => planOpeningDateMove({ ...daVinci(), ...extra }, daVinciReviews(), { now: NOW, acks });
  assert.ok(plan({}));
  for (const src of ['theatremonkey', 'playbill', 'human-correction', 'two-source:web', 'ibdb']) assert.equal(plan({ openingDateSource: src }), null, src);
  assert.equal(plan({ humanCorrectedOpeningDate: '2025-10-15' }), null);
  assert.equal(plan({}, [{ id: 'da-vincis-laundry-off-west-end-2025', openingDate: '2025-10-15' }]), null);
});

test('the daily job passes the acknowledged dates to the corrector', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'auto-close-expired-shows.js'), 'utf8');
  assert.match(src, /applyMoves\(data\.shows, .*\{ acks: loadAcks\(\) \}\)/);
  const shows = [daVinci()];
  assert.equal(applyMoves(shows, daVinciReviews(), { now: NOW, acks: [{ id: shows[0].id, openingDate: '2025-10-15' }] }).length, 0);
});

test('critics in during previews (Silver Manhattan) and other-production noise (A Christmas Carol) never move a date', () => {
  const silver = { id: 's', category: 'off-broadway', previewsStartDate: '2026-02-18', openingDate: '2026-03-04', openingDateSource: 'showscore' };
  const silverReviews = rows('s', { '2026-02-20': ['variety'], '2026-02-27': ['front-row-center', 'frontmezzjunkies'], '2026-02-28': ['exeunt-magazine'], '2026-03-06': ['off-off-online'], '2026-03-12': ['la-voce'] });
  assert.ok(findOpeningDateContradiction(silver, silverReviews, { now: NOW }));
  assert.equal(planOpeningDateMove(silver, silverReviews, { now: NOW }), null);

  const held = daVinciReviews().map((r) => ({ ...r, wrongProduction: true, wrongProductionReason: 'anticipatory_pre_opening_post' }));
  assert.ok(findOpeningDateContradiction(daVinci(), held, { now: NOW }));
  assert.equal(planOpeningDateMove(daVinci(), held, { now: NOW }), null);
});

test('an earlier run declared in priorRuns is not evidence', () => {
  const show = { ...daVinci(), previewsStartDate: null, priorRuns: [{ openingDate: '2025-10-07', closingDate: '2025-10-11', venue: 'X' }] };
  assert.equal(planOpeningDateMove(show, daVinciReviews(), { now: NOW }), null);
});

test('an undeclared earlier run is not this run\'s press night: repeat outlets or a second wave stop a wide move', () => {
  const show = { ...daVinci(), id: 't', previewsStartDate: '2026-03-20', openingDate: '2026-03-20' };
  const at = (day) => ({ [day]: ['guardian', 'thestage', 'whatsonstage', 'timeout', 'standard', 'telegraph', 'variety', 'broadwayworld'] });
  const plan = (day, later) => planOpeningDateMove(show, [...rows('t', at(day)), ...rows('t', later)], { now: NOW });
  assert.equal(plan('2026-02-25', {}).openingDate, '2026-02-25', 'one lone cluster still moves');
  assert.equal(plan('2026-02-25', { '2026-03-21': ['guardian'] }), null, 'the same outlet reviewed again');
  assert.equal(plan('2026-02-25', { '2026-03-20': ['ft', 'times-uk'] }), null, 'a second wave');
  assert.equal(plan('2026-03-10', { '2026-03-20': ['guardian', 'thestage', 'variety'] }), null, 'a transfer ten days later, reviewed twice');
  assert.equal(plan('2026-03-10', { '2026-03-20': ['ft', 'times-uk'] }).openingDate, '2026-03-10', 'late stragglers of one run');
  assert.equal(plan('2026-02-25', { '2026-03-18': ['guardian', 'thestage', 'variety', 'timeout'] }), null, 'second wave just before a listing date that lags it');
  assert.equal(plan('2026-01-10', {}), null, 'too far back to write without a person');
});

test('the health check cards only what the daily job will not fix; previewing changes nothing', () => {
  const shows = [daVinci(), { ...daVinci(), id: 'pinned', slug: 'pinned', title: 'Other Play', venue: 'Elsewhere', openingDateSource: 'theatremonkey' }];
  const reviews = [...daVinciReviews(), ...daVinciReviews().map((r) => ({ ...r, showId: 'pinned' }))];
  const before = structuredClone(shows);
  const flagged = shows.map((s) => findOpeningDateContradiction(s, reviews.filter((r) => r.showId === s.id), { now: NOW }));
  const split = splitPendingFixes(flagged, previewMoves(shows, reviews, { now: NOW, acks: [] }));
  assert.deepEqual(split.pending.map((f) => f.id), ['da-vincis-laundry-off-west-end-2025']);
  assert.deepEqual(split.needsPerson.map((f) => f.id), ['pinned']);
  assert.deepEqual(shows, before);
  // Still pending two health runs later: the job is not fixing it, so it is listed after all.
  const opts = { firstSeen: split.firstSeen, now: Date.now() + 2 * 86400000 };
  assert.deepEqual(splitPendingFixes(flagged, previewMoves(shows, reviews, { now: NOW, acks: [] }), opts).pending, []);
  // A move that would not clear the finding is no fix.
  assert.equal(splitPendingFixes([flagged[0]], [{ show: { id: flagged[0].id }, openingDate: '2025-10-14' }]).needsPerson.length, 1);
});

// The cause of the recurrence: each new date writer brought a label the corrector did not know.
test('every opening-date label written as a literal in scripts/ or scripts/lib/ is classified: auto-correctable or person-only', () => {
  const root = path.join(import.meta.dirname, '..');
  const files = [root, path.join(root, 'lib')].flatMap((d) => fs.readdirSync(d).filter((f) => f.endsWith('.js') && !f.startsWith('one-time-')).map((f) => path.join(d, f)));
  const found = new Map();
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    if (!src.includes('openingDateSource')) continue; // `dateSource` elsewhere is a review's publish-date label
    for (const line of src.split('\n')) {
      if (/^\s*(\/\/|\*)/.test(line)) continue;
      // openingDateSource / dateSource / entryDateSource assignments (closing-date ones excluded),
      // and { field: 'openingDateSource', ..., new|newValue: X } change rows.
      const m = line.match(/(?<!closing)(?:openingDateSource|\bdateSource|entryDateSource)\s*(?::|=(?!=))\s*(.*)$/)
        || (path.basename(f) === 'opening-signal.js' && line.match(/\bdate.*\bsource: ('.*)$/)) // copied by update-show-status.js
        || line.match(/field: 'openingDateSource'.*\bnew(?:Value)?: (.*)$/);
      if (!m) continue;
      // Drop comparisons ('x' === ...) so only written values remain.
      const rhs = m[1].split(/\/\/|;|, [a-zA-Z]+:/)[0].replace(/[!=]==?\s*'[^']*'/g, '');
      for (const [, label] of rhs.matchAll(/'([^']+)'/g)) found.set(label, path.basename(f));
    }
  }
  for (const known of ['tic-first-review', 'bww-first-review', 'whatsonstage', 'ibdb', 'theatre-record', 'review-open-signal']) assert.ok(found.has(known), `scan still sees ${known}`);
  const unknown = [...found].filter(([l]) => !MOVABLE_LISTING_SOURCES.has(l) && !PERSON_ONLY_SOURCES.has(l) && !isUnconfirmedDateSource({ openingDateSource: l }));
  assert.deepEqual(unknown, [], 'add each new label to MOVABLE_LISTING_SOURCES or PERSON_ONLY_SOURCES in opening-date-autocorrect.js');
  for (const l of PERSON_ONLY_SOURCES) assert.ok(!MOVABLE_LISTING_SOURCES.has(l), l);
});
