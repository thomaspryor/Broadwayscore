// BRO-7166: the search-free "usual critic has no review" alarm. Synthetic fixtures only;
// every assertion runs the real libs (CLAUDE.md §15).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Never the live shows.json (a lib reached through review-guards reads it): a fixture holding the one synthetic show.
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([{ id: 's', title: 'Iphigenie', category: 'west-end', openingDate: '2026-11-06', venue: 'London Coliseum' }]));
const {
  findExpectedCriticGaps, statusForCells, expectedMissingForShow, liveOutletsByShow, MIN_LIVE_OUTLETS,
} = require('../../scripts/lib/expected-critics.js');
const { gradeLine, gradeOpening } = require('../../scripts/lib/opening-grade.js');
const { standingOutletIds } = require('../../scripts/lib/standing-outlets.js');
const { evaluateStandingCoverage, isStandingIn, marketFold, MIN_PRESS_OUTLETS } = require('../../scripts/audit-standing-coverage.js');

const NOW = Date.parse('2026-11-08T12:00:00Z');
const daysAgo = (d) => new Date(NOW - d * 86400000).toISOString().slice(0, 10);

const outlets = {
  nypost: { displayName: 'New York Post', standingCoverage: true, standingMarkets: ['broadway'] },
  nytimes: { displayName: 'New York Times', standingCoverage: true, standingMarkets: ['broadway'] },
  'nyt-theater': { displayName: 'New York Theater', aliases: ['newyorktheater', 'new york theater'] },
  theatermania: { displayName: 'TheaterMania', standingCoverage: true, standingMarkets: ['broadway', 'off-broadway'] },
  whatsonstage: { displayName: 'WhatsOnStage', standingCoverage: true, standingMarkets: ['west-end'] },
  'timeout-london': { displayName: 'Time Out London', standingCoverage: true, standingMarkets: ['west-end'] },
  timeout: { displayName: 'Time Out New York' },
  guardian: { displayName: 'Guardian' },
  telegraph: { displayName: 'Telegraph' },
  variety: { displayName: 'Variety' },
  skipper: { displayName: 'Skipper', standingCoverage: true, standingMarkets: ['broadway'], coverageExpectation: 'none', coverageExpectationDecidedAt: new Date(NOW - 2 * 86400000).toISOString() },
};

const shows = [
  { id: 'bway', title: 'Bway Show', category: 'broadway', openingDate: daysAgo(10) },
  { id: 'we', title: 'WE Show', category: 'west-end', openingDate: daysAgo(10) },
  { id: 'fresh', title: 'Fresh', category: 'broadway', openingDate: daysAgo(1) },
  { id: 'old', title: 'Old', category: 'broadway', openingDate: daysAgo(60) },
  { id: 'quiet', title: 'Quiet', category: 'broadway', openingDate: daysAgo(10) },
  { id: 'small', title: 'Small', category: 'broadway', openingDate: daysAgo(10) },
];
const rv = (showId, outletId) => ({ showId, outletId });
const reviews = [
  rv('bway', 'nytimes'), rv('bway', 'newyorktheater'), rv('bway', 'theatermania'), rv('bway', 'variety'), rv('bway', 'ap'),
  // West End: 'timeout' (the NY id) folds to timeout-london on a London show.
  rv('we', 'timeout'), rv('we', 'guardian'), rv('we', 'telegraph'), rv('we', 'ft'), rv('we', 'times-uk'),
  rv('fresh', 'nytimes'), rv('fresh', 'variety'), rv('fresh', 'theatermania'), rv('fresh', 'ap'), rv('fresh', 'guardian'),
  rv('old', 'nytimes'), rv('old', 'variety'), rv('old', 'theatermania'), rv('old', 'ap'), rv('old', 'guardian'),
  rv('quiet', 'nytimes'), // one outlet: no press night yet
  // 'small': four outlets, under the floor the standing sets are measured on (MIN_PRESS_OUTLETS)
  rv('small', 'nytimes'), rv('small', 'variety'), rv('small', 'theatermania'), rv('small', 'ap'),
];

const gaps = (extra = {}) => findExpectedCriticGaps({ shows, reviews, outlets, nowMs: NOW, ...extra });
const cell = (rows, showId, outletId) => rows.find((r) => r.showId === showId && r.outletId === outletId);

test('a usual critic with no review 72h+ after opening is missing; one that reviewed is live', () => {
  const rows = gaps();
  assert.equal(cell(rows, 'bway', 'nypost').status, 'missing');
  assert.equal(cell(rows, 'bway', 'nytimes').status, 'live');
  assert.equal(cell(rows, 'bway', 'theatermania').status, 'live');
});

test('aliases resolve before the live check (newyorktheater is nyt-theater, never nytimes)', () => {
  const live = liveOutletsByShow(shows, reviews, outlets).get('bway');
  assert.ok(live.has('nyt-theater'));
  assert.ok(!live.has('newyorktheater'));
});

test('West End uses its own set and folds NY ids to the -london outlet', () => {
  const rows = gaps({ market: 'west-end' });
  assert.equal(cell(rows, 'we', 'timeout-london').status, 'live');
  assert.equal(cell(rows, 'we', 'whatsonstage').status, 'missing');
  assert.equal(cell(rows, 'we', 'nypost'), undefined, 'a Broadway-only standing outlet is not expected in London');
  assert.equal(marketFold(outlets, 'broadway'), null, 'no fold on Broadway');
});

test('window: under 72h and over 42 days are not checked; since/until replaces the age window', () => {
  const rows = gaps();
  assert.ok(!rows.some((r) => r.showId === 'fresh'));
  assert.ok(!rows.some((r) => r.showId === 'old'));
  const ranged = gaps({ since: daysAgo(90) });
  assert.equal(cell(ranged, 'old', 'nypost').status, 'missing');
  assert.ok(!ranged.some((r) => r.showId === 'fresh'), 'still too early under a date range');
});

test(`press-night gate: fewer than ${MIN_LIVE_OUTLETS} live outlets means no cells`, () => {
  assert.equal(MIN_LIVE_OUTLETS, MIN_PRESS_OUTLETS, 'alarm floor must match the floor the standing sets are measured on');
  assert.ok(!gaps().some((r) => r.showId === 'quiet'));
  assert.ok(!gaps().some((r) => r.showId === 'small'), 'a 4-outlet show is below the measured floor');
});

test('age is calendar days since the opening date', () => {
  assert.equal(cell(gaps(), 'bway', 'nypost').ageDays, 10);
});

test('an ack makes the cell not-reviewed with its evidence; an active no-coverage claim makes it not-expected', () => {
  const acks = [{ key: 'bway::nypost', ackedAt: '2026-11-08T00:00:00Z', note: 'outlet listing checked, no review' }];
  const rows = gaps({ acks });
  assert.equal(cell(rows, 'bway', 'nypost').status, 'not-reviewed');
  assert.equal(cell(rows, 'bway', 'nypost').ackNote, 'outlet listing checked, no review');
  assert.equal(cell(rows, 'bway', 'skipper').status, 'not-expected');
});

test('statusForCells reports named cells outside the expected set too', () => {
  const [a, b, c] = statusForCells({ keys: ['bway::variety', 'bway::guardian', 'nope::x'], shows, reviews, outlets, nowMs: NOW });
  assert.equal(a.status, 'live');
  assert.equal(a.expected, false);
  assert.equal(b.status, 'missing');
  assert.equal(c.status, 'unknown-show');
});

test('standing membership is per market (theatermania counts on Broadway and Off-Broadway, not West End)', () => {
  assert.ok(isStandingIn(outlets.theatermania, 'off-broadway'));
  assert.ok(!isStandingIn(outlets.theatermania, 'west-end'));
  assert.ok(standingOutletIds(outlets, 'west-end').includes('whatsonstage'));
  assert.ok(!standingOutletIds(outlets, 'broadway').includes('whatsonstage'));
  const ev = evaluateStandingCoverage([], [], outlets, NOW, { category: 'west-end' });
  assert.equal(ev.category, 'west-end');
});

test('the opening grade line names missing usual critics without changing the verdict', () => {
  const missing = expectedMissingForShow('bway', gaps());
  assert.deepEqual(missing.map((m) => m.outletId), ['nypost']);
  const base = { title: 'Bway Show', category: 'broadway', openingDate: daysAgo(10), live: 5, known: 5, windowClosed: true, verdict: 'on-its-own', signals: [] };
  const plain = gradeLine(base);
  const withUsual = gradeLine({ ...base, expectedMissing: missing });
  assert.ok(!/Usual critics/.test(plain));
  assert.ok(withUsual.startsWith(plain));
  assert.match(withUsual, /Usual critics with no review yet: New York Post\.$/);
  const g = gradeOpening({ show: shows[0], files: [], commits: [], expectedMissing: missing, nowMs: NOW });
  const g0 = gradeOpening({ show: shows[0], files: [], commits: [], nowMs: NOW });
  assert.deepEqual(g.expectedMissing, missing);
  assert.equal(g.verdict, g0.verdict);
  assert.equal(g0.expectedMissing, null);
});

// ---------------------------------------------------------------------------
// BRO-7312: recover missing cells automatically; tell the owner only about dead ends.
const R = require('../../scripts/lib/expected-critics-recovery.js');
const { getTargetOutlets, publishWindowVerdict } = require('../../scripts/collect-outlet-reviews.js');

const DAY = 86400000;
const OPEN = '2026-10-01';
const OPENED = Date.parse(OPEN) + DAY; // end of opening day, as the gap finder reads it
const at = (days) => OPENED + days * DAY;
const gap = (showId, outletId, extra = {}) => ({ showId, outletId, outletName: outletId, title: showId, openingDate: OPEN, status: 'missing', ...extra });
const attempt = (days, outcome, extra = {}) => ({ at: new Date(at(days)).toISOString(), outcome, ...extra });

test('standing outlets sort ahead of the 60-outlet cap (theatermania was index 63 in tier+alpha order)', () => {
  const reg = { outlets: {} };
  for (let i = 0; i < 70; i++) reg.outlets[`a${String(i).padStart(2, '0')}`] = { domain: `a${i}.com`, tier: 1 };
  reg.outlets.theatermania = { domain: 'theatermania.com', tier: 2, standingCoverage: true, standingMarkets: ['broadway', 'off-broadway'] };
  const ids = getTargetOutlets('off-broadway', 1, 3, reg, 60).map((o) => o.id);
  assert.equal(ids.length, 60);
  assert.equal(ids[0], 'theatermania');
  // --outlets narrows before the cap, so a targeted run always contains its outlet
  assert.deepEqual(getTargetOutlets('off-broadway', 1, 3, reg, 60, new Set(['theatermania'])).map((o) => o.id), ['theatermania']);
});

test('a missing cell plans a collector run for exactly that show and outlet', () => {
  const state = R.syncState(R.emptyState(), [gap('medea', 'theatermania'), gap('other', 'nypost', { status: 'live' })], at(3));
  assert.deepEqual(Object.keys(state.cells), ['medea::theatermania']);
  const plans = R.planRecovery(state, at(3));
  assert.deepEqual(plans, [{ showId: 'medea', outletIds: ['theatermania'] }]);
  const args = R.collectorArgs(plans[0], { resultJson: '/tmp/r.json' });
  const val = (k) => args[args.indexOf(k) + 1];
  assert.equal(val('--shows'), 'medea');
  assert.equal(val('--outlets'), 'theatermania');
  assert.equal(val('--max-searches'), '1');
  assert.equal(val('--result-json'), '/tmp/r.json');
  assert.ok(args.includes('--require-publish-window'));
  assert.ok(!args.includes('--dry-run'));
  // not due before day 3, and the cap holds
  assert.deepEqual(R.planRecovery(state, at(2)), []);
  assert.deepEqual(R.planRecovery(state, at(3), { maxSearches: 0 }), []);
});

test('three empty searches, the last 14+ days after opening, auto-ack the cell with the evidence', () => {
  let state = R.syncState(R.emptyState(), [gap('medea', 'theatermania')], at(3));
  const plan = { showId: 'medea', outletIds: ['theatermania'] };
  const empty = [{ showId: 'medea', outletId: 'theatermania', outcome: 'no_evidence' }];
  for (const d of [3, 7, 14]) {
    assert.equal(R.cellPhase(state.cells['medea::theatermania'], at(d)).phase, 'recovering');
    assert.equal(R.planRecovery(state, at(d)).length, 1, `due on day ${d}`);
    state = R.applyResults(state, { plan, rows: empty, nowMs: at(d) });
  }
  const cell = state.cells['medea::theatermania'];
  assert.equal(R.cellPhase(cell, at(14)).phase, 'acked');
  assert.match(cell.autoAck.note, /3 targeted searches of theatermania for medea found no review/);
  const acks = R.mergedAcks([{ key: 'x::y', ackedAt: 't', note: 'manual' }], state);
  assert.equal(acks.length, 2);
  assert.equal(acks[1].key, 'medea::theatermania');
  // the gap finder then reads the cell as not-reviewed, and the state keeps it
  const shows = [{ id: 'medea', title: 'Medea', category: 'off-broadway', openingDate: OPEN }];
  const others = ['a', 'b', 'c', 'd', 'e', 'f'];
  const reviews = others.map((o) => ({ showId: 'medea', outletId: o }));
  const out = { theatermania: { displayName: 'TheaterMania', standingCoverage: true, standingMarkets: ['off-broadway'] }, ...Object.fromEntries(others.map((o) => [o, {}])) };
  assert.equal(findExpectedCriticGaps({ shows, reviews, outlets: out, acks: [], nowMs: at(15) }).find((r) => r.outletId === 'theatermania').status, 'missing');
  const rows = findExpectedCriticGaps({ shows, reviews, outlets: out, acks, nowMs: at(15) });
  assert.equal(rows.find((r) => r.outletId === 'theatermania').status, 'not-reviewed');
  assert.ok(R.syncState(state, rows, at(15)).cells['medea::theatermania'].autoAck);
});

test('three early empty searches (an old backlog cell) need one more after day 14 before acking', () => {
  const cell = { showId: 's', outletId: 'o', openingDate: OPEN, attempts: [attempt(3, 'no_evidence'), attempt(4, 'no_evidence'), attempt(5, 'no_evidence')] };
  const p = R.cellPhase(cell, at(6));
  assert.equal(p.phase, 'recovering');
  assert.equal(p.nextDueMs, at(14));
});

test('a failed search (SERP down, no result row) never counts toward an ack', () => {
  let state = R.syncState(R.emptyState(), [gap('s', 'o')], at(3));
  const plan = { showId: 's', outletIds: ['o'] };
  for (const d of [3, 7, 14]) state = R.applyResults(state, { plan, rows: [], nowMs: at(d) });
  const cell = state.cells['s::o'];
  assert.deepEqual(cell.attempts.map((a) => a.outcome), ['non_evidence', 'non_evidence', 'non_evidence']);
  assert.equal(R.cellPhase(cell, at(15)).phase, 'recovering');
  // ...but a search that keeps breaking ends as a dead end the owner hears about
  for (let d = 15; d < 20; d++) state = R.applyResults(state, { plan, rows: [], nowMs: at(d) });
  assert.deepEqual(R.cellPhase(state.cells['s::o'], at(20)), { phase: 'dead-end', reason: 'search-keeps-failing', nextDueMs: null });
});

test('the owner sees no expected-critics line while searches remain; dead ends and a stalled recovery surface in plain English', () => {
  const g = gap('medea', 'theatermania', { outletName: 'TheaterMania', title: 'Medea' });
  const fresh = R.syncState(R.emptyState(), [g], at(3));
  assert.equal(R.splitForOwner([g], fresh, at(3)).visible.length, 0);
  const tried = { cells: { 'medea::theatermania': { ...fresh.cells['medea::theatermania'], attempts: [attempt(3, 'no_evidence'), attempt(7, 'no_evidence')] } } };
  const s = R.splitForOwner([g], tried, at(8));
  assert.equal(s.visible.length, 0);
  assert.equal(s.recovering.length, 1);
  // the grade line stays silent for a recovering cell (grade-openings passes only visible gaps)
  assert.equal(expectedMissingForShow('medea', s.visible).length, 0);

  // dead end: a likely review was found but a rejected older copy blocks saving it
  const dead = { cells: { 'medea::theatermania': { ...tried.cells['medea::theatermania'], attempts: [attempt(3, 'no_evidence'), attempt(7, 'rejected', { reason: 'flagged-file-collision' }), attempt(14, 'no_evidence')] } } };
  const v = R.splitForOwner([g], dead, at(15)).visible;
  assert.equal(v.length, 1);
  assert.equal(R.ownerLine(v[0]), 'TheaterMania on Medea: no review on the site, and a likely review was found, but an older rejected copy is in the way of saving it.');
  assert.doesNotMatch(R.ownerLine(v[0]), /::|—|BRO-|\.js/);

  // not searchable ends at once
  const ns = { cells: { 'medea::theatermania': { ...fresh.cells['medea::theatermania'], attempts: [attempt(3, 'not_searchable', { reason: 'no-domain' })] } } };
  assert.equal(R.splitForOwner([g], ns, at(3.5)).visible[0].recovery.reason, 'not-searchable');

  // recovery never ran: quiet for 2 days after the cell became missing, then visible
  assert.equal(R.splitForOwner([g], R.emptyState(), at(3)).visible.length, 0);
  assert.equal(R.splitForOwner([g], R.emptyState(), at(6)).visible[0].recovery.reason, 'recovery-not-running');
  // recovery stalled: a due search 2+ days overdue
  assert.equal(R.splitForOwner([g], fresh, at(6)).visible[0].recovery.reason, 'recovery-overdue');
  // ...counted from the day recovery first saw a backlog cell, not its weeks-old schedule date
  const backlog = R.syncState(R.emptyState(), [g], at(30));
  assert.equal(R.splitForOwner([g], backlog, at(31)).visible.length, 0);
  assert.equal(R.splitForOwner([g], backlog, at(33)).visible[0].recovery.reason, 'recovery-overdue');
});

test('a written review waits for the rebuild, then counts as unusable if it never went live', () => {
  const c = { showId: 's', outletId: 'o', openingDate: OPEN, attempts: [attempt(3, 'written', { url: 'https://x' })] };
  assert.equal(R.cellPhase(c, at(4)).reason, 'waiting-for-rebuild');
  const c3 = { ...c, attempts: [...c.attempts, attempt(7, 'written'), attempt(14, 'written')] };
  assert.deepEqual(R.cellPhase(c3, at(18)), { phase: 'dead-end', reason: 'written-not-live', nextDueMs: null });
});

test('the collector refuses a page dated outside the production window (or undated, for West End)', () => {
  const w = { dateMin: new Date('2026-10-01'), dateMax: new Date('2026-11-30') };
  assert.equal(publishWindowVerdict('2026-10-02', w), null);
  assert.equal(publishWindowVerdict('2019-05-01', w), 'outside-publish-window');
  assert.equal(publishWindowVerdict(null, w), null);
  assert.equal(publishWindowVerdict(null, { ...w, requireDate: true }), 'no-publish-date');
  assert.equal(publishWindowVerdict('2019-05-01', null), null);
  // Undated page, but the search title names an earlier year: rejected, never accepted.
  assert.equal(publishWindowVerdict(null, { ...w, requireDate: true }, 'HP review, Palace, London, 2016'), 'outside-publish-window');
  assert.equal(publishWindowVerdict(null, { ...w, requireDate: true }, 'Since 2016, now 2026: review'), 'no-publish-date');
  assert.equal(publishWindowVerdict(null, { ...w, requireDate: true }, 'Hit transfers from 2024 to the West End'), 'no-publish-date');
  assert.equal(publishWindowVerdict(null, { ...w, requireDate: true }, '1984 review, Almeida, 1984', '1984'), 'no-publish-date');
  assert.equal(publishWindowVerdict(null, w, 'HP review, Palace, London, 2016'), null); // no date required: lenient as before
  assert.equal(publishWindowVerdict(null, w, 'Review 2026'), null);
  assert.equal(publishWindowVerdict('2026-10-02', w, 'Review, 2016'), null); // a real date always wins
});

test('a junk match (news page, other site, older production) counts as an empty search; an undated or broken match is retried', () => {
  const at0 = new Date(at(3)).toISOString();
  assert.equal(R.attemptFromRow({ outcome: 'rejected', reason: 'non-review-url', url: 'u' }, at0).outcome, 'no_evidence');
  assert.equal(R.attemptFromRow({ outcome: 'rejected', reason: 'outside-publish-window' }, at0).collectorOutcome, 'rejected');
  assert.equal(R.attemptFromRow({ outcome: 'rejected', reason: 'no-publish-date' }, at0).outcome, 'non_evidence');
  assert.equal(R.attemptFromRow({ outcome: 'rejected', reason: 'looks-not-review' }, at0).outcome, 'rejected');
  assert.equal(R.attemptFromRow(null, at0).reason, 'no-result-row');

  // Three junk matches on days 3, 7, 14 end auto-acked, never as an owner item.
  let state = R.syncState(R.emptyState(), [gap('s', 'theatermania')], at(3));
  for (const d of [3, 7, 14]) {
    const plan = { showId: 's', outletIds: ['theatermania'] };
    state = R.applyResults(state, { plan, rows: [{ showId: 's', outletId: 'theatermania', outcome: 'rejected', reason: 'non-review-url' }], nowMs: at(d) });
  }
  assert.equal(R.cellPhase(state.cells['s::theatermania'], at(15)).phase, 'acked');

  // Undated matches never ack and never dead-end early.
  let st2 = R.syncState(R.emptyState(), [gap('s', 'thestage')], at(3));
  for (const d of [3, 7, 14]) {
    st2 = R.applyResults(st2, { plan: { showId: 's', outletIds: ['thestage'] }, rows: [{ showId: 's', outletId: 'thestage', outcome: 'rejected', reason: 'no-publish-date' }], nowMs: at(d) });
  }
  assert.equal(R.cellPhase(st2.cells['s::thestage'], at(15)).phase, 'recovering');
});

test('a file already on disk waits for the rebuild instead of searching daily; a corrected opening date moves the schedule', () => {
  const c = { showId: 's', outletId: 'o', openingDate: OPEN, attempts: [attempt(3, 'existing_file')] };
  const p = R.cellPhase(c, at(4));
  assert.equal(p.reason, 'waiting-for-rebuild');
  assert.ok(p.nextDueMs >= at(6));

  const s1 = R.syncState(R.emptyState(), [gap('s', 'o')], at(3));
  const s2 = R.syncState(s1, [gap('s', 'o', { openingDate: '2026-10-05' })], at(4));
  assert.equal(s2.cells['s::o'].openingDate, '2026-10-05');
  assert.equal(s2.cells['s::o'].firstSeenMissingAt, s1.cells['s::o'].firstSeenMissingAt);
});

// BRO-7312 follow-up (2026-11-25): Harry Potter's one-part West End run went owner-visible on
// three outlets whose every find was an earlier production's article.
test('an earlier production\'s article never makes an owner item: cross-market, owned by the 2021 show, or a rejected copy on file', () => {
  const OLD_URL = 'https://lt.example/reviews/hp-2016';
  const NEWS = 'https://lt.example/news/hp-anniversary';
  const files = {
    s: [
      { __file: 'london-theatre--critic.json', url: NEWS, wrongProduction: true, rejectionReason: 'not_a_review' },
      { __file: 'thestage--unknown.json', url: 'https://ts.example/hp-recast-2017', wrongProduction: true, incompleteReason: 'wrong_content', publishDate: '2017-06-13' },
      { __file: 'telegraph--unknown.json', url: 'https://tg.example/hp', contentTier: 'invalid' }, // failed fetch: not a verdict
    ],
    'hp-2021': [{ __file: 'london-theatre--x.json', url: OLD_URL, publishDate: '2022-01-25' }],
  };
  const lookup = (id) => files[id] || null;
  const state = { schemaVersion: 1, cells: {
    's::london-theatre': { showId: 's', outletId: 'london-theatre', openingDate: OPEN, attempts: [
      attempt(3, 'rejected', { reason: 'cross-show-url-owned:hp-2021', url: OLD_URL }),
      attempt(7, 'rejected', { reason: 'onMerge-aborted', url: NEWS }),
      attempt(14, 'rejected', { reason: 'cross-show-url-owned:hp-2021', url: OLD_URL })] },
    's::whatsonstage': { showId: 's', outletId: 'whatsonstage', openingDate: OPEN, attempts: [
      attempt(3, 'rejected', { reason: 'cross-market: Broadway URL pattern: /-broadway/', url: 'u' }),
      attempt(7, 'no_evidence'),
      attempt(14, 'rejected', { reason: 'cross-market: Broadway URL pattern: /-broadway/', url: 'u' })] },
    's::thestage': { showId: 's', outletId: 'thestage', openingDate: OPEN, attempts: [
      attempt(3, 'rejected', { reason: 'file-exists', url: 'https://ts.example/hp-recast-2017' }),
      attempt(7, 'rejected', { reason: 'file-exists', url: 'https://ts.example/hp-2016' }),
      attempt(14, 'no_evidence')] },
    's::telegraph': { showId: 's', outletId: 'telegraph', openingDate: OPEN, attempts: [
      attempt(3, 'rejected', { reason: 'file-exists', url: 'https://tg.example/hp' }),
      attempt(7, 'no_evidence'), attempt(14, 'no_evidence')] },
  } };
  // Before: owner-visible dead ends (whatsonstage is settled by the read-time rule alone).
  for (const k of ['s::london-theatre', 's::thestage', 's::telegraph']) assert.equal(R.cellPhase(state.cells[k], at(15)).phase, 'dead-end', k);

  const { state: next, changed } = R.reclassifyFileFinds(state, lookup, at(15));
  assert.equal(changed, 3); // london-theatre, thestage rewritten; whatsonstage only stamped (read-time rule)
  assert.match(next.cells['s::whatsonstage'].autoAck.note, /3 targeted searches/);
  assert.deepEqual(next.cells['s::whatsonstage'].attempts, state.cells['s::whatsonstage'].attempts);
  assert.equal(R.cellPhase(next.cells['s::london-theatre'], at(15)).phase, 'acked');
  assert.match(next.cells['s::london-theatre'].autoAck.note, /3 targeted searches/);
  assert.equal(R.cellPhase(next.cells['s::whatsonstage'], at(15)).phase, 'acked');
  assert.match(R.mergedAcks([], { cells: { k: { ...state.cells['s::whatsonstage'], autoAck: { note: 'x' } } } })[0].note, /x/);
  // The filename-only collision is searched again (the collector now judges its date), not acked blind.
  const ts = R.cellPhase(next.cells['s::thestage'], at(15));
  assert.equal(ts.phase, 'recovering');
  assert.equal(next.cells['s::thestage'].attempts[1].reason, 'filename-collision-rejudge');
  // A copy that is invalid only because its text did not load stays an owner item.
  assert.equal(R.cellPhase(next.cells['s::telegraph'], at(15)).phase, 'dead-end');

  // Absence is never evidence: with no review-texts on this machine nothing changes.
  const blind = R.reclassifyFileFinds(state, () => null, at(15)).state;
  for (const k of ['s::london-theatre', 's::thestage', 's::telegraph']) assert.deepEqual(blind.cells[k], state.cells[k], k);
  // A URL owned by another show whose copy is from this run's own dates is a real conflict: left alone.
  // A wrong-production flag alone (no date well before opening) is not trusted; nor is a human-cleared non-review.
  assert.equal(R.isNotThisProduction({ wrongProduction: true, publishDate: '2026-09-28' }, { openedMs: Date.parse(OPEN) }), false);
  assert.equal(R.isNotThisProduction({ wrongProduction: true }, { openedMs: Date.parse(OPEN) }), false);
  assert.equal(R.isNotThisProduction({ wrongProduction: true, publishDate: '2017-06-13' }, { openedMs: Date.parse(OPEN) }), true);
  assert.equal(R.isNotThisProduction({ rejectionReason: 'not_a_review', nonReviewManualClear: true }, {}), false);
  assert.equal(R.isNotThisProduction({ rejectionReason: 'not_a_review' }, {}), true);
  // Failed-fetch signals are not verdicts.
  assert.equal(R.isNotThisProduction({ contentTier: 'invalid' }, {}), false);
  assert.equal(R.isNotThisProduction({ rejectionReason: 'garbage_text', contentTier: 'invalid' }, {}), false);
  assert.equal(R.sameUrl('https://x/post.cfm?p=1', 'https://x/post.cfm?p=2'), false);
  const recent = { 'hp-2021': [{ url: OLD_URL, publishDate: '2026-09-28' }], s: [] };
  const r2 = R.reclassifyFileFinds({ cells: { k: state.cells['s::london-theatre'] } }, (id) => recent[id] || null, at(15));
  assert.equal(R.cellPhase(r2.state.cells.k, at(15)).phase, 'dead-end');
});

test('the collector judges the date before refusing on a rejected copy\'s filename', async (t) => {
  const fs = require('fs'); const path = require('path');
  const { writeReviewFile } = require('../../scripts/collect-outlet-reviews.js');
  const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
  const dir = makeTmpDir(t, 'ecr-wrf-');
  fs.mkdirSync(path.join(dir, 'hp'));
  const SAME = 'https://ts.example/hp-recast-2017';
  fs.writeFileSync(path.join(dir, 'hp', 'thestage--unknown.json'), JSON.stringify({ url: SAME, wrongProduction: true, rejectionReason: 'not_a_review' }));
  const window = { dateMin: new Date('2026-10-01'), dateMax: new Date('2026-12-31'), requireDate: true };
  const run = async (url, publishDate, publishWindow = window) => {
    let reason = null;
    await writeReviewFile('hp', 'thestage', url, 'HP', 'The Stage', {
      reviewTextsDir: dir, dryRun: true, publishWindow, onSkip: (r) => { reason = r; },
      prefetchFn: async () => ({ publishDate }),
    });
    return reason;
  };
  assert.equal(await run('https://ts.example/hp-2016', '2016-07-30'), 'outside-publish-window');
  assert.equal(await run(SAME, '2026-10-25'), 'existing-file-not-this-production');
  // In window and only flagged wrong production (the flag may be the error): stays a find, never an ack.
  fs.writeFileSync(path.join(dir, 'hp', 'thestage--unknown.json'), JSON.stringify({ url: SAME, wrongProduction: true }));
  assert.equal(await run(SAME, '2026-10-25'), 'flagged-file-collision');
  fs.writeFileSync(path.join(dir, 'hp', 'thestage--unknown.json'), JSON.stringify({ url: SAME, wrongProduction: true, rejectionReason: 'not_a_review' }));
  assert.equal(await run('https://ts.example/hp-2026', '2026-10-25'), 'flagged-file-collision');
  assert.equal(await run('https://ts.example/hp-2026', '2026-10-25', null), 'file-exists'); // ordinary runs: unchanged
  assert.equal(R.attemptFromRow({ outcome: 'rejected', reason: 'existing-file-not-this-production' }, 'x').outcome, 'no_evidence');
  assert.equal(R.attemptFromRow({ outcome: 'rejected', reason: 'flagged-file-collision' }, 'x').outcome, 'rejected');
});

test('the daily cap serves the most overdue cell first, not the oldest opening', () => {
  const old = { showId: 'old', outletId: 'o', openingDate: '2026-09-01', attempts: [{ at: '2026-11-23T10:00:00Z', outcome: 'no_evidence' }] };
  const fresh = { showId: 'new', outletId: 'o', openingDate: '2026-11-17', firstSeenMissingAt: '2026-11-21T00:00:00Z', attempts: [] };
  const state = { cells: { 'old::o': old, 'new::o': fresh } };
  const now = Date.parse('2026-11-25T12:00:00Z');
  const plans = R.planRecovery(state, now, { maxSearches: 1 });
  assert.deepEqual(plans, [{ showId: 'new', outletIds: ['o'] }]);
});

// BRO-8882 class guard: "expected critics missing" kept coming back (BRO-7404, 7824, 8706) because a
// cell the recovery had not registered yet (newly expected outlet, corrected opening date) went
// owner-visible the moment its 72h+2d grace passed, though the next daily run would have tracked it.
test('an untracked cell stays quiet while the recovery ran recently and surfaces only when it stopped', () => {
  const gap = { showId: 's', outletId: 'timesuk', openingDate: '2026-11-06', status: 'missing' };
  const now = Date.parse('2026-12-05T12:00:00Z');
  const ran = (hAgo) => ({ cells: {}, lastSyncAt: new Date(now - hAgo * 3600000).toISOString() });
  assert.equal(R.ownerVisibility(gap, ran(20), now).visible, false); // BRO-8706: new since the last daily run
  assert.equal(R.ownerVisibility(gap, ran(35), now).visible, false); // cron delayed a few hours
  const stalled = R.ownerVisibility(gap, ran(40), now);
  assert.equal(stalled.visible, true);
  assert.equal(stalled.reason, 'recovery-not-running');
  assert.equal(R.ownerVisibility(gap, { cells: {} }, now).visible, true); // no run ever recorded
  // syncState stamps the run, so every recovery run (even one with nothing due) refreshes it
  assert.equal(R.syncState({ cells: {} }, [], now).lastSyncAt, new Date(now).toISOString());
});

// BRO-9139: two cells sat owner-visible for weeks. Other Bodies' TheaterMania
// interview (ruled not a review) made the collector skip the search every time
// ("existing_file"), and the cell went dead-end after 14 days; Iphigenie's Times
// review was live as The Sunday Times (same thetimes.com masthead), so each
// times-uk find aborted on merge and the cell went dead-end.
test('BRO-9139: a ruled non-review on file never blocks the search, and a find live under the sister edition settles the cell', (t) => {
  const OPEN = '2026-11-06';
  const day = (n) => Date.parse(OPEN) + n * 86400000;
  const show = { id: 's', title: 'Iphigenie', category: 'west-end', openingDate: OPEN, venue: 'London Coliseum' };
  const URL = 'https://www.thetimes.com/culture/classical-opera/article/iphigenie-review';
  const sister = { showId: 's', outletId: 'sunday-times', outlet: 'The Sunday Times', criticName: 'Richard Morrison', url: URL,
    publishDate: '2026-11-08', contentTier: 'complete', assignedScore: 82, fullText: 'word '.repeat(400),
    __file: 'sunday-times--richard-morrison.json', __path: '/x/s/sunday-times--richard-morrison.json' };
  const interview = { showId: 's', outletId: 'theatermania', url: 'https://tm.example/interview', publishDate: '2026-10-30',
    rejectionReason: 'not_a_review', isNonReview: true, __file: 'theatermania--david-gordon.json', __path: '/x/s/theatermania--david-gordon.json' };
  const aborted = (n) => ({ at: new Date(day(n)).toISOString(), outcome: 'rejected', reason: 'onMerge-aborted', url: URL });
  const existing = (n) => ({ at: new Date(day(n)).toISOString(), outcome: 'existing_file' });
  const state = { cells: {
    's::times-uk': { showId: 's', outletId: 'times-uk', openingDate: OPEN, attempts: [aborted(29), aborted(30), aborted(35)] },
    's::theatermania': { showId: 's', outletId: 'theatermania', openingDate: OPEN, attempts: [existing(27), existing(30), existing(35)] },
  } };
  const now = day(42);
  for (const k of Object.keys(state.cells)) assert.equal(R.cellPhase(state.cells[k], now).phase, 'dead-end', k);

  const files = { s: [sister, interview] };
  const { state: next } = R.reclassifyFileFinds(state, (id) => files[id] || null, now, { showById: (id) => (id === 's' ? show : null) });
  assert.equal(R.cellPhase(next.cells['s::times-uk'], now).phase, 'acked');
  assert.match(next.cells['s::times-uk'].autoAck.note, /live under the same masthead's other edition/);
  const tm = R.cellPhase(next.cells['s::theatermania'], now);
  assert.equal(tm.phase, 'recovering'); // searched again, not a dead end
  assert.ok(tm.nextDueMs <= now);
  assert.equal(next.cells['s::theatermania'].attempts[0].reason, 'existing-file-not-a-review-rejudge');

  // A real review on file for the outlet keeps the old reading (that one is a rebuild problem).
  const realTm = { ...interview, rejectionReason: undefined, isNonReview: undefined, contentTier: 'complete', assignedScore: 70, fullText: 'word '.repeat(400) };
  const kept = R.reclassifyFileFinds(state, (id) => (id === 's' ? [sister, realTm] : null), now, { showById: () => show }).state;
  assert.equal(R.cellPhase(kept.cells['s::theatermania'], now).phase, 'dead-end');
  // The sister copy counts only while it is live: an excluded copy leaves the cell alone.
  const flagged = { ...sister, wrongShow: true };
  const k2 = R.reclassifyFileFinds(state, (id) => (id === 's' ? [flagged] : null), now, { showById: () => show }).state;
  assert.equal(R.cellPhase(k2.cells['s::times-uk'], now).phase, 'dead-end');
  // A different masthead holding the same URL is not a sister edition.
  assert.equal(R.liveUnderSisterEdition({ ...sister, outletId: 'guardian', __file: 'guardian--x.json' }, { outletId: 'times-uk' }, show), false);

  // The collector side: in a targeted run the ruled non-review no longer counts as the outlet's file.
  const fs = require('fs'); const path = require('path');
  const { getExistingOutlets } = require('../../scripts/collect-outlet-reviews.js');
  const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
  const dir = makeTmpDir(t, 'bro9139-');
  fs.mkdirSync(path.join(dir, 's'));
  const { __file, __path, ...rec } = interview;
  fs.writeFileSync(path.join(dir, 's', __file), JSON.stringify(rec));
  const registry = { outlets: { theatermania: { aliases: ['theatermania'] } } };
  assert.equal(getExistingOutlets('s', registry, { reviewTextsDir: dir }).has('theatermania'), true); // ordinary runs: unchanged
  assert.equal(getExistingOutlets('s', registry, { reviewTextsDir: dir, notThisProductionFor: show }).has('theatermania'), false);
  // Same predicate as the re-judge: an old wrong-show copy (not "ruled") is skipped too, so the retry really searches.
  fs.writeFileSync(path.join(dir, 's', __file), JSON.stringify({ outletId: 'theatermania', url: 'https://tm.example/old', wrongShow: true, publishDate: '2019-01-01' }));
  assert.equal(R.fileNotThisProduction({ wrongShow: true, publishDate: '2019-01-01' }, show, '/x'), true);
  assert.equal(getExistingOutlets('s', registry, { reviewTextsDir: dir, notThisProductionFor: show }).has('theatermania'), false);
  // An outlet label alone (no outletId) is still this outlet's file for the re-judge.
  assert.equal(R.reclassifyFileFinds(state, (id) => (id === 's' ? [{ ...interview, outletId: undefined, outlet: 'TheaterMania', __file: 'tm-x.json' }] : null), now, { showById: () => show })
    .state.cells['s::theatermania'].attempts[0].reason, 'existing-file-not-a-review-rejudge');

  // Re-judged skips never spend the search budget: 8 old skips still leave the cell searchable.
  const many = { showId: 's', outletId: 'theatermania', openingDate: OPEN, attempts: [20, 22, 24, 26, 28, 30, 32, 34].map(existing) };
  const m = R.reclassifyFileFinds({ cells: { k: many } }, (id) => files[id] || null, now, { showById: () => show }).state.cells.k;
  assert.equal(R.cellPhase(m, now).phase, 'recovering');

  // The sister-edition ack holds only while that copy is live: once it is excluded, the ack is withdrawn.
  const revoked = R.reclassifyFileFinds(next, (id) => (id === 's' ? [{ ...sister, wrongShow: true }] : null), now, { showById: () => show }).state.cells['s::times-uk'];
  assert.equal(revoked.autoAck, undefined);
  assert.equal(R.cellPhase(revoked, now).phase, 'dead-end');
  assert.equal(revoked.attempts[0].reason, 'onMerge-aborted');
  const held = R.reclassifyFileFinds(next, (id) => files[id] || null, now, { showById: () => show }).state.cells['s::times-uk'];
  assert.ok(held.autoAck);
});

// BRO-8882, second pass: replaying every health snapshot since 2026-11-11 against the recovery state of that day,
// three more things put a cell the automation was still handling in front of the owner.
test('BRO-8882: a cell coming out of the file wait is due then, not already days overdue', () => {
  // Galileo / Talkin' Broadway, 2026-12-17T08:30Z: file found 12-14T01:17, wait over 12-17T01:17, next daily run 16:01.
  const row = { showId: 'galileo-2026', outletId: 'talkinbroadway', openingDate: '2026-12-06', status: 'missing' };
  // A saved review counts toward the schedule, so its next search is the day-14 one; an existing file is due when the wait ends.
  for (const [outcome, dueAt] of [['existing_file', '2026-12-17T01:17:30Z'], ['written', '2026-12-21T00:00:00Z']]) {
    const state = { lastSyncAt: '2026-12-16T04:32:19Z', cells: { 'galileo-2026::talkinbroadway': { ...row, firstSeenMissingAt: '2026-12-11T12:48:09Z',
      attempts: [{ at: '2026-12-11T12:49:12Z', outcome: 'no_evidence' }, { at: '2026-12-14T01:17:30Z', outcome }] } } };
    const seen = R.ownerVisibility(row, state, Date.parse('2026-12-17T08:30:33Z'));
    assert.deepEqual([outcome, seen.visible, seen.nextDueMs], [outcome, false, Date.parse(dueAt)]);
    // It is searched on the first run after that, and a recovery that then does not run is still reported.
    assert.equal(R.planRecovery(state, Date.parse(dueAt)).length, 1);
    assert.equal(R.ownerVisibility(row, state, Date.parse(dueAt) + 49 * 3600000).reason, 'recovery-overdue');
  }
});

test('BRO-8882: one run takes the whole backlog, so no due cell waits past its grace for a slot', () => {
  // 58 missing cells were tracked on 2026-11-23, the largest day so far.
  const cells = Object.fromEntries(Array.from({ length: 58 }, (_, i) => [`s${i}::o`, { showId: `s${i}`, outletId: 'o', openingDate: '2026-11-17', attempts: [] }]));
  assert.equal(R.planRecovery({ cells }, Date.parse('2026-11-25T12:00:00Z')).length, 58);
});

test('BRO-8882: a dropped daily recovery is re-dispatched, runs only the recovery, and is not capped by the workflow', async () => {
  const fs = await import('node:fs');
  const D = require('../../scripts/lib/re-dispatcher.js');
  const wf = (f) => fs.readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), 'utf8');
  const file = 'collect-outlet-reviews.yml';
  const text = wf(file);
  const y = require('js-yaml').load(text);
  const entry = D.parseCriticalCronEntries(wf('check-cron-health.yml')).find((e) => e.workflow === file);
  assert.ok(entry, `${file} must be in CRITICAL_CRONS, the re-dispatcher's registry`);

  // 2026-12-07T23:07Z was the last recovery; a weekly run (12-08T03:19) and a per-show run (12-08T20:32) followed.
  const title = D.redispatchRunTitle(text);
  const runs = [{ created_at: '2026-12-08T20:32:52Z', display_title: 'Collect Outlet Reviews (SERP)' }, { created_at: '2026-12-08T03:19:41Z', display_title: 'Collect Outlet Reviews (SERP)' }, { created_at: '2026-12-07T23:07:59Z', display_title: title }];
  const due = (now) => D.decideRedispatches({ entries: [entry], lastRuns: { [file]: { lastCreatedAt: D.lastRunCreatedAt(runs, title) } }, workflowYaml: { [file]: text }, now: Date.parse(now) }).dispatch.length;
  assert.equal(due('2026-12-08T23:00:00Z'), 0);
  assert.equal(due('2026-12-09T08:00:00Z'), 1); // a day and a half before the 12-10T16:57 snapshot listed 5 cells

  // The run title matches the declared one for the recovery and never for a dry run.
  assert.ok(title && y['run-name'].includes(`'${title}'`));
  assert.match(y['run-name'], /inputs\.dry_run != 'true' &&/);
  const cron = y.on.schedule.map((s) => s.cron).find((c) => y.jobs['recover-expected-critics'].if.includes(`'${c}'`));
  assert.ok(y['run-name'].includes(`github.event.schedule == '${cron}'`), 'the daily cron must carry the recovery title');
  for (const where of [y['run-name'], y.concurrency.group, y.jobs['recover-expected-critics'].if]) assert.match(where, /inputs\.redispatched == 'true'/);
  assert.match(y.jobs['collect-manual'].if, /inputs\.redispatched != 'true'/);
  const step = y.jobs['recover-expected-critics'].steps.find((s) => /recover-expected-critics\.js/.test(s.run || ''));
  assert.doesNotMatch(step.run, /--max-searches/);
});
