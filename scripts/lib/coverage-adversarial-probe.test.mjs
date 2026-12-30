import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  pickSample,
  classifyCandidate,
  classifyNonReviewUrl,
  lookupRecord,
  summarizeShow,
  summarizeRun,
  evaluateAcceptance,
  detectProviderOutage,
  onDiskUnavailable,
} = require('./coverage-adversarial-probe.js');
const { classifySample } = require('./census-recall.js');

test('pickSample: same-day and day-after openings do not spend random sample slots', () => {
  const now = Date.parse('2026-10-19T12:00:00Z');
  const measured = Array.from({ length: 5 }, (_, i) => ({ id: `measured-${i}`, openingDate: '2026-10-15' }));
  const settling = [
    { id: 'same-day', openingDate: '2026-10-19' },
    { id: 'day-after', openingDate: '2026-10-18' },
  ];
  const shows = [...settling, ...measured];
  const original = structuredClone(shows);
  for (let seed = 0; seed < 20; seed++) {
    const selection = pickSample(shows, { now, seed });
    assert.equal(selection.settlingSkipped, 2);
    assert.equal(selection.pool.length, 5);
    assert.deepEqual(new Set(selection.pool.map(s => s.id)), new Set(measured.map(s => s.id)));
    assert.ok(selection.pool.every(s => classifySample(s, { now }).state === 'measured'));
  }
  assert.deepEqual(shows, original, 'selection must not reorder the input');
});

test('pickSample: configured settling window and exact expiry match measurement', () => {
  const now = Date.parse('2026-10-19T12:00:00Z');
  const shows = [
    { id: 'date-only', openingDate: '2026-10-18' },
    { id: 'exactly-24h', openingDate: '2026-10-18T12:00:00Z' },
    { id: 'just-under-24h', openingDate: '2026-10-18T12:00:01Z' },
    { id: 'older', openingDate: '2026-10-15' },
  ];
  for (const [settlingHours, expected, skipped] of [
    [0, ['date-only', 'exactly-24h', 'just-under-24h', 'older'], 0],
    [24, ['exactly-24h', 'older'], 2],
    [48, ['older'], 3],
  ]) {
    const selection = pickSample(shows, { now, seed: 1, settlingHours });
    assert.deepEqual(selection.pool.map(s => s.id).sort(), expected);
    assert.equal(selection.settlingSkipped, skipped);
    assert.ok(selection.pool.every(s => classifySample(s, { now, settlingHours }).state === 'measured'));
  }
});

test('pickSample: preserves the date window and counts only settling candidates in it', () => {
  const now = Date.parse('2026-10-19T12:00:00Z');
  const shows = [
    { id: 'at-cutoff', openingDate: '2026-09-04T12:00:00Z' },
    { id: 'before-cutoff', openingDate: '2026-09-04T11:59:59Z' },
    { id: 'settling', openingDate: '2026-10-19' },
    { id: 'future', openingDate: '2026-10-20' },
    { id: 'undated' },
    { id: 'invalid', openingDate: 'invalid' },
  ];
  assert.deepEqual(pickSample(shows, { now, seed: 1 }), { pool: [shows[0]], settlingSkipped: 1 });
  assert.deepEqual(pickSample(shows, { now, seed: 1, days: 1 }), { pool: [], settlingSkipped: 1 });
  assert.deepEqual(pickSample([], { now }), { pool: [], settlingSkipped: 0 });
});

test('pickSample: seed is reproducible and the requested sample size is a ceiling', () => {
  const shows = Array.from({ length: 10 }, (_, i) => ({ id: `show-${i}`, openingDate: '2026-10-01' }));
  const opts = { now: Date.parse('2026-10-19T12:00:00Z'), seed: 42, sample: 3 };
  const first = pickSample(shows, opts);
  assert.equal(first.pool.length, 3);
  assert.equal(new Set(first.pool).size, 3);
  assert.deepEqual(first, pickSample(shows, opts));
  assert.notDeepEqual(first, pickSample(shows, { ...opts, seed: 1 }));
  assert.equal(pickSample(shows, { ...opts, sample: 0 }).pool.length, 0);
});

test('pickSample: explicit IDs retain the operator override, including settling shows', () => {
  const shows = [
    { id: 'settling', openingDate: '2026-10-19' },
    { id: 'old', openingDate: '2025-01-01' },
  ];
  assert.deepEqual(pickSample(shows, {
    now: Date.parse('2026-10-19T12:00:00Z'), showIds: ' old, missing, settling ', sample: 1,
  }), { pool: [shows[1], shows[0]], settlingSkipped: 0 });
});

const SHOW = { id: 'the-car-man-west-end-2026', title: 'The Car Man' };

function guardsFor({ includable, exclusionReason }) {
  return {
    isIncludableForRebuild: () => includable,
    explainExclusion: () => exclusionReason,
  };
}

test('classifyCandidate: URL not on disk at all is a gap', () => {
  const onDisk = new Map();
  const r = classifyCandidate('https://example.com/review', SHOW, onDisk, guardsFor({ includable: false }));
  assert.equal(r.state, 'gap');
  assert.equal(r.reason, null);
});

// Dec 28 to 30 2026: Melbourne Theatre Company's ticket page for A Room with a View was reported as a missed review.
test("classifyCandidate: a page on the show's own site is not a missed review; a paper that sells tickets still is", () => {
  const show = { ...SHOW, officialUrl: 'https://www.mtc.com.au/plays/a-room-with-a-view/', ticketLinks: [{ url: 'https://www.timeout.com/newyork/theater/tickets' }] };
  const g = guardsFor({ includable: false });
  assert.equal(classifyCandidate('https://www.mtc.com.au/plays-and-tickets/whats-on/season-2026/a-room-with-a-view', show, new Map(), g).state, 'excluded');
  assert.equal(classifyCandidate('https://www.timeout.com/newyork/theater/a-review', show, new Map(), g).state, 'gap');
  assert.equal(classifyCandidate('https://www.mtc.com.au/plays-and-tickets/whats-on/season-2026/a-room-with-a-view', SHOW, new Map(), g).state, 'gap', 'only when it is this show\'s site');
});

test('classifyCandidate: on-disk + includable is live', () => {
  const onDisk = new Map([['https://example.com/review', { data: {}, filePath: '/x.json' }]]);
  const r = classifyCandidate('https://example.com/review', SHOW, onDisk, guardsFor({ includable: true }));
  assert.equal(r.state, 'live');
});

test('classifyCandidate: on-disk + guard-excluded is named, not silently dropped', () => {
  const onDisk = new Map([['https://example.com/review', { data: { wrongProduction: true }, filePath: '/x.json' }]]);
  const r = classifyCandidate('https://example.com/review', SHOW, onDisk, guardsFor({ includable: false, exclusionReason: 'wrongProduction' }));
  assert.equal(r.state, 'excluded');
  assert.equal(r.reason, 'wrongProduction');
});

test('classifyCandidate: explainExclusion returning null on a non-includable file still names it', () => {
  // Defensive: explainExclusion is the single source of truth, but a caller
  // must never crash or silently swallow a review that's excluded for a
  // reason the predicate itself can't name.
  const onDisk = new Map([['https://example.com/review', { data: {}, filePath: '/x.json' }]]);
  const r = classifyCandidate('https://example.com/review', SHOW, onDisk, guardsFor({ includable: false, exclusionReason: null }));
  assert.equal(r.state, 'excluded');
  assert.equal(r.reason, 'unknown');
});

// ── URL normalization before live-comparison (task #907, evidence:
// theartsdesk.com's Sinatra review counted a gap over http vs https) ───────

test('classifyCandidate: scheme mismatch (http SERP result vs https on-disk) is LIVE, not a gap', () => {
  const onDisk = new Map([
    ['https://theartsdesk.com/new-reviews/frank-sinatra-review', { data: {}, filePath: '/x.json' }],
  ]);
  const r = classifyCandidate('http://theartsdesk.com/new-reviews/frank-sinatra-review', SHOW, onDisk, guardsFor({ includable: true }));
  assert.equal(r.state, 'live');
});

test('classifyCandidate: www-prefix mismatch is LIVE, not a gap', () => {
  const onDisk = new Map([
    ['https://theartsdesk.com/new-reviews/frank-sinatra-review', { data: {}, filePath: '/x.json' }],
  ]);
  const r = classifyCandidate('https://www.theartsdesk.com/new-reviews/frank-sinatra-review', SHOW, onDisk, guardsFor({ includable: true }));
  assert.equal(r.state, 'live');
});

test('classifyCandidate: trailing-slash mismatch is LIVE, not a gap', () => {
  const onDisk = new Map([
    ['https://theartsdesk.com/new-reviews/frank-sinatra-review', { data: {}, filePath: '/x.json' }],
  ]);
  const r = classifyCandidate('https://theartsdesk.com/new-reviews/frank-sinatra-review/', SHOW, onDisk, guardsFor({ includable: true }));
  assert.equal(r.state, 'live');
});

test('lookupRecord: exact match short-circuits before any canonicalization scan', () => {
  const onDisk = new Map([['https://example.com/review', { data: { marker: 1 } }]]);
  const rec = lookupRecord(onDisk, 'https://example.com/review');
  assert.equal(rec.data.marker, 1);
});

test('lookupRecord: a genuinely absent URL (no scheme/www/slash variant on disk either) is still null', () => {
  const onDisk = new Map([['https://example.com/other-review', { data: {} }]]);
  assert.equal(lookupRecord(onDisk, 'https://example.com/nope'), null);
});

// ── Non-review-page named exclusions (task #907, 6 of the first run's 9
// "gaps": ticketing/venue/listing pages, never a review) ────────────────────

test('classifyNonReviewUrl: ticketing reseller hosts are named, not a gap', () => {
  assert.equal(classifyNonReviewUrl('https://www.newyorkcitytheatre.com/some-show'), 'ticketing-reseller');
  assert.equal(classifyNonReviewUrl('https://newbrunswicktheater.com/tickets'), 'ticketing-reseller');
});

test('classifyNonReviewUrl: venue production page is named', () => {
  assert.equal(classifyNonReviewUrl('https://www.nationaltheatre.org.uk/productions/the-car-man'), 'venue-production-page');
});

test('classifyNonReviewUrl: event listing page is named', () => {
  assert.equal(classifyNonReviewUrl('https://middlesexcountyculture.com/event/the-car-man/'), 'event-listing');
});

test('classifyNonReviewUrl: londontheatre.co.uk /show/NNNN ticket page is named, but /reviews/ is NOT (it publishes real reviews)', () => {
  assert.equal(classifyNonReviewUrl('https://www.londontheatre.co.uk/show/1234/the-car-man'), 'ticketing-listing');
  assert.equal(classifyNonReviewUrl('https://www.londontheatre.co.uk/reviews/the-car-man'), null);
});

test('classifyNonReviewUrl: an ordinary outlet URL is not classified (returns null)', () => {
  assert.equal(classifyNonReviewUrl('https://theartsdesk.com/new-reviews/frank-sinatra-review'), null);
});

test('classifyNonReviewUrl: broadway.com ticketing pages are named (surfaced by the fix\'s own live re-run)', () => {
  assert.equal(classifyNonReviewUrl('https://www.broadway.com/shows/a-walk-on-the-moon/event/21764799/08-03-2026/1930/'), 'ticketing-reseller');
});

test('classifyNonReviewUrl: theatermania.com /shows/ is named, but its real /news/review-.../ path is NOT (it IS a registered outlet)', () => {
  assert.equal(classifyNonReviewUrl('https://www.theatermania.com/shows/new-york-city-theater/les-miserables-the-arena-concert-spectacular_1832919/'), 'venue-production-page');
  assert.equal(classifyNonReviewUrl('https://www.theatermania.com/news/review-camping-a-romantic-tragedy_1842335/'), null);
});

test('classifyNonReviewUrl: aggregator own-site show pages (show-score.com etc., canonical AGGREGATOR_DOMAINS set) are named', () => {
  assert.equal(classifyNonReviewUrl('https://www.show-score.com/off-broadway-shows/hershey-felder-the-piano-and-me'), 'aggregator-own-page');
  assert.equal(classifyNonReviewUrl('https://stagedoor.com/shows/some-show'), 'aggregator-own-page');
});

// task #1036: a roundup-aggregator domain (domain-filters.js's OWN
// AGGREGATOR_DOMAINS list — a different, larger set than aggregator-
// domains.js's star-rating list above) fell through to 'gap' for 2 days
// because classifyNonReviewUrl() never consulted the ingest-time block-list
// review-guards.js already uses. lovelondonloveculture.com's real-world
// "review round-up" URL for the-car-man-west-end-2026 read as an
// undiscovered gap even though isIncludableForRebuild() would reject it as
// 'blockedReviewUrl' the moment it was captured.
test('classifyNonReviewUrl: a domain-filters.js blocked-review-url domain not on disk is named, not a gap', () => {
  assert.equal(
    classifyNonReviewUrl('https://lovelondonloveculture.com/2026/08/04/review-round-up-the-car-man-sadlers-wells/'),
    'blockedReviewUrl'
  );
});

test('classifyCandidate: a ticketing/venue/listing URL not on disk is excluded (named), not a gap', () => {
  const onDisk = new Map();
  const r = classifyCandidate('https://www.nationaltheatre.org.uk/productions/the-car-man', SHOW, onDisk, guardsFor({ includable: false }));
  assert.equal(r.state, 'excluded');
  assert.equal(r.reason, 'venue-production-page');
});

// ── _pending/ quarantined files are named exclusions, not silent gaps
// (task #907: the-state-of-the-arts Car Man case — a 2015 prior-production
// review correctly quarantined by the #832 date guard) ─────────────────────

test('classifyCandidate: a pending-quarantined record is excluded with its quarantine reason', () => {
  const onDisk = new Map([
    ['https://www.thestateofthearts.co.uk/features/review-the-car-man', {
      data: { pendingReason: 'date_implausible' }, filePath: '/pending/x.json', pending: true, pendingReason: 'date_implausible',
    }],
  ]);
  const r = classifyCandidate('https://www.thestateofthearts.co.uk/features/review-the-car-man', SHOW, onDisk, guardsFor({ includable: false }));
  assert.equal(r.state, 'excluded');
  assert.equal(r.reason, 'quarantined: date_implausible');
});

test('classifyCandidate: pending record still resolves through scheme/www normalization', () => {
  const onDisk = new Map([
    ['https://thestateofthearts.co.uk/features/review-the-car-man', {
      data: {}, filePath: '/pending/x.json', pending: true, pendingReason: 'date_implausible',
    }],
  ]);
  const r = classifyCandidate('http://www.thestateofthearts.co.uk/features/review-the-car-man/', SHOW, onDisk, guardsFor({ includable: false }));
  assert.equal(r.state, 'excluded');
  assert.equal(r.reason, 'quarantined: date_implausible');
});

test('classifyCandidate: a no-byline pending record is excluded (already captured — not a gap) but its reason reads as an open queue item, not a settled exclusion', () => {
  // gather-reviews.js's no-byline strand (515 of 538 _pending files in the
  // live corpus at time of writing) is an active working queue, not a
  // permanent exclusion like date_implausible — the label must say so
  // (Codex ship-check finding, task #907: labeling both identically implies
  // "handled forever" for content that's actually still open).
  const onDisk = new Map([
    ['https://www.example-outlet.com/review-the-car-man', {
      data: {}, filePath: '/pending/x.json', pending: true, pendingReason: 'no-byline',
    }],
  ]);
  const r = classifyCandidate('https://www.example-outlet.com/review-the-car-man', SHOW, onDisk, guardsFor({ includable: false }));
  assert.equal(r.state, 'excluded');
  assert.match(r.reason, /no-byline/);
  assert.match(r.reason, /not a new gap/);
});

test('summarizeShow: passes with zero candidates', () => {
  const s = summarizeShow([]);
  assert.equal(s.pass, true);
});

test('summarizeShow: fails when any candidate is a gap', () => {
  const s = summarizeShow([
    { url: 'a', state: 'live' },
    { url: 'b', state: 'gap' },
    { url: 'c', state: 'excluded' },
  ]);
  assert.equal(s.pass, false);
  assert.equal(s.gaps.length, 1);
  assert.equal(s.live, 1);
  assert.equal(s.excluded, 1);
});

test('summarizeRun: no measured shows is inconclusive, never clean', () => {
  const r = summarizeRun([
    { showId: 'a', sampleState: 'settling', candidates: [] },
    { showId: 'b', sampleState: 'unknown-date', candidates: [] },
  ]);
  assert.equal(r.verdict, 'inconclusive');
  assert.equal(r.measured, 0);
});

test('summarizeRun: clean when every measured show passes', () => {
  const r = summarizeRun([
    { showId: 'a', sampleState: 'measured', onDiskCount: 3, candidates: [{ state: 'live' }] },
    { showId: 'b', sampleState: 'measured', onDiskCount: 2, candidates: [{ state: 'excluded' }] },
  ]);
  assert.equal(r.verdict, 'clean');
  assert.equal(r.measured, 2);
});

test('summarizeRun: gaps-found when at least one measured show has a real gap', () => {
  const r = summarizeRun([
    { showId: 'a', sampleState: 'measured', onDiskCount: 3, candidates: [{ state: 'live' }] },
    { showId: 'b', sampleState: 'measured', onDiskCount: 2, candidates: [{ state: 'gap' }] },
  ]);
  assert.equal(r.verdict, 'gaps-found');
  assert.deepEqual(r.gapShows, ['b']);
  assert.equal(r.gapCount, 1);
});

test('detectProviderOutage: no queries recorded is not an outage (nothing to judge)', () => {
  const o = detectProviderOutage([{ queries: [] }]);
  assert.equal(o.outage, false);
});

test('detectProviderOutage: every naive query failing is a real outage', () => {
  const o = detectProviderOutage([
    { queries: [{ ok: false, raw: 0 }, { ok: false, raw: 0 }] },
    { queries: [{ ok: false, raw: 0 }] },
  ]);
  assert.equal(o.outage, true);
});

test('detectProviderOutage: a mostly-healthy chain with one flaky query is not an outage', () => {
  const o = detectProviderOutage([
    { queries: [{ ok: true, raw: 8 }] },
    { queries: [{ ok: true, raw: 5 }] },
    { queries: [{ ok: false, raw: 0 }] },
  ]);
  assert.equal(o.outage, false);
});

test('onDiskUnavailable: zero on-disk records across every measured show means the checkout failed', () => {
  assert.equal(onDiskUnavailable([
    { sampleState: 'measured', onDiskCount: 0 },
    { sampleState: 'measured', onDiskCount: 0 },
  ]), true);
});

test('onDiskUnavailable: at least one measured show with on-disk records means the corpus is present', () => {
  assert.equal(onDiskUnavailable([
    { sampleState: 'measured', onDiskCount: 0 },
    { sampleState: 'measured', onDiskCount: 4 },
  ]), false);
});

test('onDiskUnavailable: no measured shows at all is not "unavailable" — summarizeRun already calls that inconclusive', () => {
  assert.equal(onDiskUnavailable([{ sampleState: 'settling', onDiskCount: 0 }]), false);
});

test('summarizeRun: a provider outage never reads as clean, even with zero candidates everywhere', () => {
  const r = summarizeRun([
    { showId: 'a', sampleState: 'measured', onDiskCount: 3, candidates: [], queries: [{ ok: false, raw: 0 }] },
    { showId: 'b', sampleState: 'measured', onDiskCount: 2, candidates: [], queries: [{ ok: false, raw: 0 }] },
  ]);
  assert.equal(r.verdict, 'inconclusive');
  assert.match(r.reason, /provider outage/);
});

test('summarizeRun: a missing on-disk corpus never reads as gaps-found, even with candidates everywhere', () => {
  const r = summarizeRun([
    { showId: 'a', sampleState: 'measured', onDiskCount: 0, candidates: [{ state: 'gap' }], queries: [{ ok: true, raw: 5 }] },
    { showId: 'b', sampleState: 'measured', onDiskCount: 0, candidates: [{ state: 'gap' }], queries: [{ ok: true, raw: 5 }] },
  ]);
  assert.equal(r.verdict, 'inconclusive');
  assert.match(r.reason, /on-disk review corpus unavailable/);
});

test('evaluateAcceptance: fewer than 2 measurable runs is not accepted', () => {
  const r = evaluateAcceptance([
    { date: '2026-07-20', verdict: 'clean' },
  ]);
  assert.equal(r.accepted, false);
  assert.match(r.reason, /only 1 measurable/);
});

test('evaluateAcceptance: an inconclusive (outage) run does not count as evidence either way', () => {
  const r = evaluateAcceptance([
    { date: '2026-07-06', generatedAt: '2026-07-06T00:00:00Z', verdict: 'clean' },
    { date: '2026-07-13', generatedAt: '2026-07-13T00:00:00Z', verdict: 'inconclusive' },
    { date: '2026-07-20', generatedAt: '2026-07-20T00:00:00Z', verdict: 'clean' },
  ]);
  // The two measurable entries (07-06, 07-20) are 14 days apart and both
  // clean — accepted, with the outage week correctly skipped rather than
  // resetting or completing the streak on its own.
  assert.equal(r.accepted, true);
});

test('evaluateAcceptance: a gaps-found run resets the streak', () => {
  const r = evaluateAcceptance([
    { date: '2026-07-06', generatedAt: '2026-07-06T00:00:00Z', verdict: 'clean' },
    { date: '2026-07-13', generatedAt: '2026-07-13T00:00:00Z', verdict: 'gaps-found', gapCount: 2, gapShows: ['x'] },
    { date: '2026-07-20', generatedAt: '2026-07-20T00:00:00Z', verdict: 'clean' },
  ]);
  assert.equal(r.accepted, false);
  assert.match(r.reason, /2026-07-13/);
});

test('evaluateAcceptance: two clean runs too close together (same-day re-trigger) is not accepted', () => {
  const r = evaluateAcceptance([
    { date: '2026-07-20', generatedAt: '2026-07-20T00:00:00Z', verdict: 'clean' },
    { date: '2026-07-20', generatedAt: '2026-07-20T04:00:00Z', verdict: 'clean' },
  ]);
  assert.equal(r.accepted, false);
  assert.match(r.reason, /not two distinct weekly cadences/);
});

test('evaluateAcceptance: two consecutive clean weeks, properly spaced, is accepted', () => {
  const r = evaluateAcceptance([
    { date: '2026-07-13', generatedAt: '2026-07-13T00:00:00Z', verdict: 'clean' },
    { date: '2026-07-20', generatedAt: '2026-07-20T00:00:00Z', verdict: 'clean' },
  ]);
  assert.equal(r.accepted, true);
  assert.match(r.reason, /2 consecutive clean weekly run/);
});

// ── Trend-ledger union merge (task #784's race class, applied to #903) ──────

const { mergeCoverageAdversarialProbeTrend } = require('./merge-coverage-adversarial-probe-trend.js');
const { mergerFor } = require('./reconcile-merged-json.js');

test('the coverage-probe trend ledger is registered with the post-rebase reconciler', () => {
  // Without this registration, `rebase -X theirs` silently drops a concurrent
  // writer's line with no conflict reported — task #784's class, applied here
  // per a #903 ship-check finding (the first version of this sprint shipped
  // without it, unlike the analogous census-recall-trend.jsonl).
  assert.ok(mergerFor('data/audit/coverage-adversarial-probe-trend.jsonl'), 'not in the MANAGED registry');
});

test('merging keeps the better-evidenced (more shows measured) entry for a shared date and unions the rest', () => {
  const r = mergeCoverageAdversarialProbeTrend(
    [{ date: '2026-07-26', measured: 5 }, { date: '2026-08-02', measured: 5 }],
    [{ date: '2026-07-26', measured: 2 }, { date: '2026-08-09', measured: 5 }],
  );
  assert.deepEqual(r.merged.map(e => e.date), ['2026-07-26', '2026-08-02', '2026-08-09']);
  assert.equal(r.merged.find(e => e.date === '2026-07-26').measured, 5);
  assert.equal(r.stats.added, 1);
});

test('a remote entry that measured MORE shows wins the shared date', () => {
  const r = mergeCoverageAdversarialProbeTrend(
    [{ date: '2026-08-02', measured: 1 }],
    [{ date: '2026-08-02', measured: 5 }],
  );
  assert.equal(r.merged[0].measured, 5);
  assert.equal(r.stats.replaced, 1);
});

test('merging is idempotent — re-merging the same sides changes nothing', () => {
  const ours = [{ date: '2026-08-02', measured: 5 }];
  const remote = [{ date: '2026-08-02', measured: 5 }];
  const once = mergeCoverageAdversarialProbeTrend(ours, remote).merged;
  const twice = mergeCoverageAdversarialProbeTrend(once, remote).merged;
  assert.deepEqual(twice, once);
});

test('BRO-7975 demoteDeadGaps: only confirmed 404/410 demotes a gap', async () => {
  const { demoteDeadGaps } = require('./coverage-adversarial-probe.js');
  const codes = { 'https://a/404': 404, 'https://a/410': 410, 'https://a/200': 200, 'https://a/403': 403, 'https://a/throw': null };
  const input = Object.keys(codes).map(url => ({ url, state: 'gap', reason: null }))
    .concat([{ url: 'https://a/live', state: 'live', reason: null }]);
  const out = await demoteDeadGaps(input, async (u) => { if (u.endsWith('throw')) throw new Error('x'); return codes[u]; });
  const by = Object.fromEntries(out.map(c => [c.url, c.state]));
  assert.equal(by['https://a/404'], 'excluded');
  assert.equal(by['https://a/410'], 'excluded');
  assert.equal(by['https://a/200'], 'gap');
  assert.equal(by['https://a/403'], 'gap');
  assert.equal(by['https://a/throw'], 'gap');
  assert.equal(by['https://a/live'], 'live');
  assert.match(out[0].reason, /dead-url/);
});

test('BRO-8753 demoteOldProductionGaps: only a page dated before the run demotes a gap', async () => {
  const { demoteOldProductionGaps } = require('./coverage-adversarial-probe.js');
  const { oldProductionReviewReason } = require('./review-guards.js'); // the real ingest guard, not a copy
  const show = { id: 'x-2026', openingDate: '2026-11-21' };
  const dates = { 'https://a/old': '2015-11-30', 'https://a/new': '2026-11-22', 'https://a/undated': null };
  const input = [...Object.keys(dates), 'https://a/throw'].map(url => ({ url, state: 'gap', reason: null }))
    .concat([{ url: 'https://a/live', state: 'live', reason: null }]);
  const out = await demoteOldProductionGaps(input, show, async (u) => { if (u.endsWith('throw')) throw new Error('x'); return dates[u]; }, oldProductionReviewReason);
  const by = Object.fromEntries(out.map(c => [c.url, c.state]));
  assert.equal(by['https://a/old'], 'excluded');
  assert.equal(by['https://a/new'], 'gap');
  assert.equal(by['https://a/undated'], 'gap');
  assert.equal(by['https://a/throw'], 'gap');
  assert.equal(by['https://a/live'], 'live');
  assert.match(out[0].reason, /old-production/);
});

test('BRO-8753 demoteOldProductionGaps: a declared prior run or a date inside the lead window stays a gap', async () => {
  const { demoteOldProductionGaps } = require('./coverage-adversarial-probe.js');
  const { oldProductionReviewReason } = require('./review-guards.js');
  const gap = [{ url: 'https://a/r', state: 'gap', reason: null }];
  const date = (d) => async () => d;
  const withRuns = { id: 'x', openingDate: '2026-11-21', priorRuns: [{ openingDate: '2015-11-01' }] };
  assert.equal((await demoteOldProductionGaps(gap, withRuns, date('2015-11-30'), oldProductionReviewReason))[0].state, 'gap');
  const plain = { id: 'x', openingDate: '2026-11-21' };
  assert.equal((await demoteOldProductionGaps(gap, plain, date('2026-06-01'), oldProductionReviewReason))[0].state, 'gap');
});

test('BRO-8753 demoteOldProductionGaps: fetches are capped; gaps past the cap stay gaps', async () => {
  const { demoteOldProductionGaps } = require('./coverage-adversarial-probe.js');
  const { oldProductionReviewReason } = require('./review-guards.js');
  const show = { id: 'x', openingDate: '2026-11-21' };
  const gaps = [1, 2, 3].map(n => ({ url: `https://a/${n}`, state: 'gap', reason: null }));
  let calls = 0;
  const out = await demoteOldProductionGaps(gaps, show, async () => { calls++; return '2015-01-01'; }, oldProductionReviewReason, { maxFetches: 2 });
  assert.equal(calls, 2);
  assert.deepEqual(out.map(c => c.state), ['excluded', 'excluded', 'gap']);
});

test('BRO-8753 demoteOldProductionGaps: an unreadable or undated page stays a gap (fetch throws, null date)', async () => {
  const { demoteOldProductionGaps } = require('./coverage-adversarial-probe.js');
  const { oldProductionReviewReason } = require('./review-guards.js');
  const show = { id: 'x', openingDate: '2026-11-21' };
  const gap = [{ url: 'https://example.invalid/x', state: 'gap', reason: null }];
  assert.equal((await demoteOldProductionGaps(gap, show, async () => { throw new Error('boom'); }, oldProductionReviewReason))[0].state, 'gap');
  assert.equal((await demoteOldProductionGaps(gap, show, async () => null, oldProductionReviewReason))[0].state, 'gap');
});
