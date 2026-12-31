// Guards the "is it actually live?" rules (2026-08-05, owner request).
//
// The dangerous failure here is a FALSE POSITIVE: emailing "your request is
// live" for something that never shipped closes the loop on an unfixed request,
// which is worse than the silence it replaced. Every rule below defaults to
// "not satisfied" when the evidence is absent or unrecognised.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  buildEntry,
  evaluateEntry,
  describeReview,
  staleEntries,
  entriesForWorker,
  HAND_OFF_AFTER_DAYS,
  mergeEntries,
  STALE_AFTER_DAYS,
  MAX_NAMED_REVIEWS,
} = require('../../scripts/lib/feedback-request-ledger.js');

// Real compact payload from broadwayscorecard.com/data/shows/{id}.json:
// `rv` reviews, `hi` hero image path, `cat` category.
const LIVE_ONE_REVIEW = { id: '3-summers-of-lincoln-regional-2025', cat: 'regional', rv: [{ o: 'San Diego Union-Tribune' }], hi: '/images/shows/3-summers-of-lincoln-regional-2025/hero.webp' };
const LIVE_NO_IMAGE = { id: 'x', cat: 'regional', rv: [], hi: null };

test('buildEntry records the standing route, so "systematic fix" can be reported', () => {
  const entry = buildEntry(
    { kind: 'missing-reviews', showId: 'lincoln', showTitle: '3 Summers of Lincoln', reviewCountAtRequest: 1, workflow: 'gather-reviews.yml' },
    { submissionId: 'sub-1', issueNumber: 543, requestedAt: '2026-08-05T14:10:00Z', message: 'Please finish the reviews', show: '3 Summers of Lincoln (Regional)' }
  );
  assert.equal(entry.status, 'open');
  assert.equal(entry.reviewCountAtRequest, 1);
  assert.equal(entry.systematicFix.routed, true);
  assert.equal(entry.systematicFix.route, 'missing-reviews');
});

test('a request is never "live" when production does not serve the show', () => {
  const entry = buildEntry({ kind: 'missing-show', title: 'The Outsiders', market: 'regional' }, { submissionId: 's' });
  const { satisfied, evidence } = evaluateEntry(entry, null);
  assert.equal(satisfied, false);
  assert.match(evidence, /not served by production/);
});

test('missing-show is satisfied the moment production serves the show', () => {
  const entry = buildEntry({ kind: 'missing-show', title: '3 Summers of Lincoln', market: 'regional' }, { submissionId: 's' });
  const { satisfied, evidence } = evaluateEntry(entry, LIVE_ONE_REVIEW);
  assert.equal(satisfied, true);
  assert.match(evidence, /live with 1 review/);
});

test('missing-reviews needs MORE reviews than at request time, not merely some', () => {
  const entry = buildEntry({ kind: 'missing-reviews', showId: 'lincoln', reviewCountAtRequest: 1 }, { submissionId: 's' });
  // Still the same single review the user complained about.
  assert.equal(evaluateEntry(entry, LIVE_ONE_REVIEW).satisfied, false,
    'unchanged review count must not be reported as fixed');
  const grown = { ...LIVE_ONE_REVIEW, rv: [{ o: 'A' }, { o: 'B' }, { o: 'C' }] };
  const res = evaluateEntry(entry, grown);
  assert.equal(res.satisfied, true);
  assert.match(res.evidence, /1 → 3 review/);
});

test('missing-reviews treats an unknown request-time count as zero', () => {
  const entry = buildEntry({ kind: 'missing-reviews', showId: 'lincoln', reviewCountAtRequest: null }, { submissionId: 's' });
  assert.equal(evaluateEntry(entry, LIVE_ONE_REVIEW).satisfied, true);
  assert.equal(evaluateEntry(entry, { rv: [] }).satisfied, false);
});

test('missing-image checks the hero path production actually serves', () => {
  const entry = buildEntry({ kind: 'missing-image', showId: 'x' }, { submissionId: 's' });
  assert.equal(evaluateEntry(entry, LIVE_NO_IMAGE).satisfied, false);
  assert.equal(evaluateEntry(entry, LIVE_ONE_REVIEW).satisfied, true);
});

test('an unrecognised kind never claims satisfied', () => {
  const entry = buildEntry({ kind: 'some-future-kind', showId: 'x' }, { submissionId: 's' });
  const { satisfied, evidence } = evaluateEntry(entry, LIVE_ONE_REVIEW);
  assert.equal(satisfied, false, 'a rule we have not written must not close a request');
  assert.match(evidence, /no live-check rule/);
});

test('stuck requests surface after the stale threshold and are not auto-closed', () => {
  const now = Date.parse('2026-08-10T00:00:00Z');
  const ledger = { entries: [
    { key: 'a', status: 'open', requestedAt: '2026-08-09T00:00:00Z' },  // 1 day
    { key: 'b', status: 'open', requestedAt: '2026-08-01T00:00:00Z' },  // 9 days
    { key: 'c', status: 'live', requestedAt: '2026-08-01T00:00:00Z' },  // already done
  ]};
  const stale = staleEntries(ledger, now);
  assert.deepEqual(stale.map((e) => e.key), ['b']);
  assert.equal(ledger.entries.find((e) => e.key === 'b').status, 'open',
    'stale must stay open — a failed request gets louder, never expires');
  assert.ok(STALE_AFTER_DAYS >= 1);
});

test('re-reporting the same request does not double-track it', () => {
  const first = buildEntry({ kind: 'missing-show', title: 'X' }, { submissionId: 'sub-1' });
  const dup = buildEntry({ kind: 'missing-show', title: 'X' }, { submissionId: 'sub-1' });
  const other = buildEntry({ kind: 'missing-show', title: 'X' }, { submissionId: 'sub-2' });
  const step1 = mergeEntries({ entries: [] }, [first]);
  assert.equal(step1.added, 1);
  const step2 = mergeEntries(step1.ledger, [dup, other]);
  assert.equal(step2.added, 1, 'same submission + same ask is one request');
  assert.equal(step2.ledger.entries.length, 2);
});

test('mergeEntries tolerates a missing or malformed ledger', () => {
  assert.equal(mergeEntries(null, []).ledger.entries.length, 0);
  assert.equal(mergeEntries({ entries: 'nope' }, []).ledger.entries.length, 0);
});

// ---------------------------------------------------------------------------
// Reporting content (2026-08-05 owner feedback on the first real email: the
// "see the page" link 404'd, the body named a count instead of a review, and a
// stuck request gave them nothing to click).
// ---------------------------------------------------------------------------

// Real review row from broadwayscorecard.com/data/shows/{id}.json.
const REVIEW = {
  cn: 'Pam Kragen', o: 'San Diego Union-Tribune', s: 79, d: '2025-03-03',
  u: 'https://www.sandiegouniontribune.com/2025/03/03/review-visceral/',
};

test('a satisfied review request names the review — critic, outlet, date', () => {
  const entry = buildEntry({ kind: 'missing-reviews', showId: 'lincoln', reviewCountAtRequest: 0 }, { submissionId: 's' });
  const { satisfied, reviews } = evaluateEntry(entry, { rv: [REVIEW] });
  assert.equal(satisfied, true);
  assert.equal(reviews.length, 1);
  assert.match(reviews[0].text, /Pam Kragen/);
  assert.match(reviews[0].text, /San Diego Union-Tribune/);
  assert.match(reviews[0].text, /2025-03-03/);
  assert.equal(reviews[0].url, REVIEW.u);
});

test('only the newly-added reviews are named, newest first', () => {
  const entry = buildEntry({ kind: 'missing-reviews', showId: 'x', reviewCountAtRequest: 1 }, { submissionId: 's' });
  const { reviews } = evaluateEntry(entry, { rv: [
    { o: 'Old', d: '2025-01-01' },
    { o: 'Newest', d: '2025-06-01' },
    { o: 'Middle', d: '2025-03-01' },
  ] });
  assert.deepEqual(reviews.map((r) => r.text.split(' · ')[0]), ['Newest', 'Middle'],
    'two were added on top of the one that existed — name those two, newest first');
});

test('naming is capped so a big backfill cannot produce an unreadable wall', () => {
  const entry = buildEntry({ kind: 'missing-reviews', showId: 'x', reviewCountAtRequest: 0 }, { submissionId: 's' });
  const rv = Array.from({ length: 20 }, (_, i) => ({ o: `Outlet ${i}`, d: `2025-01-${String(i + 1).padStart(2, '0')}` }));
  assert.equal(evaluateEntry(entry, { rv }).reviews.length, MAX_NAMED_REVIEWS);
});

test('a review with no byline or date still renders, without printing undefined', () => {
  const d = describeReview({ o: 'The Stage' });
  assert.equal(d.text, 'The Stage');
  assert.equal(d.url, null);
  assert.equal(describeReview({ cn: 'Unknown', o: 'BWW' }).text, 'BWW',
    '"Unknown" is the pipeline\'s placeholder byline, not a critic to name');
  assert.equal(describeReview(null), null);
});

test('an unsatisfied request names no reviews — nothing to claim yet', () => {
  const entry = buildEntry({ kind: 'missing-reviews', showId: 'x', reviewCountAtRequest: 3 }, { submissionId: 's' });
  assert.deepEqual(evaluateEntry(entry, { rv: [REVIEW] }).reviews, []);
  assert.deepEqual(evaluateEntry(entry, null).reviews, []);
});

// ---------------------------------------------------------------------------
// content-fix kind (task #1440): the "Manual Fix Needed" content-error asks
// (existing content is WRONG, not missing) get the same live/stuck treatment
// missing-show/missing-reviews already had. Live payload from the compact
// {base}/data/shows/{id}.json shape — `o` outlet, `cn` critic name.
// ---------------------------------------------------------------------------

test('wrong-critic-name: not satisfied until the live byline matches the correction', () => {
  const entry = buildEntry(
    { kind: 'content-fix', contentErrorType: 'wrong-critic-name', showId: 'x', expected: { outlet: 'BroadwayWorld', criticName: 'Pam Kragen' } },
    { submissionId: 's' }
  );
  // Still wrong.
  let res = evaluateEntry(entry, { rv: [{ o: 'BroadwayWorld', cn: 'Wrong Person' }] });
  assert.equal(res.satisfied, false);
  assert.match(res.evidence, /still credited to Wrong Person/);

  // Corrected — outlet match is case/whitespace-insensitive.
  res = evaluateEntry(entry, { rv: [{ o: 'broadwayworld ', cn: 'Pam Kragen' }] });
  assert.equal(res.satisfied, true);
  assert.match(res.evidence, /now credited to Pam Kragen/);

  // Outlet not even live yet — distinct evidence, still not satisfied.
  res = evaluateEntry(entry, { rv: [] });
  assert.equal(res.satisfied, false);
  assert.match(res.evidence, /no live review found yet/);
});

test('outlet-rename: satisfied once a review shows the renamed outlet', () => {
  const entry = buildEntry(
    { kind: 'content-fix', contentErrorType: 'outlet-rename', showId: 'x', expected: { newOutletName: 'New York Stage Review' } },
    { submissionId: 's' }
  );
  assert.equal(evaluateEntry(entry, { rv: [{ o: 'NYSR' }] }).satisfied, false);
  assert.equal(evaluateEntry(entry, { rv: [{ o: 'New York Stage Review' }] }).satisfied, true);
});

test('single-review content-fix names the review once live, like missing-reviews', () => {
  const entry = buildEntry(
    { kind: 'content-fix', contentErrorType: 'single-review', showId: 'x', expected: { outlet: 'San Diego Union-Tribune' } },
    { submissionId: 's' }
  );
  assert.equal(evaluateEntry(entry, { rv: [] }).satisfied, false);
  const res = evaluateEntry(entry, { rv: [REVIEW] });
  assert.equal(res.satisfied, true);
  assert.equal(res.reviews.length, 1);
  assert.match(res.reviews[0].text, /Pam Kragen/);
});

test('new-show-record is satisfied the moment the rebuilt record is live, same bar as missing-show', () => {
  const entry = buildEntry({ kind: 'content-fix', contentErrorType: 'new-show-record', showId: 'x' }, { submissionId: 's' });
  assert.equal(evaluateEntry(entry, null).satisfied, false);
  assert.equal(evaluateEntry(entry, LIVE_ONE_REVIEW).satisfied, true);
});

test('wrong-award-co-winner honestly reports it cannot auto-verify, and never falsely resolves', () => {
  const entry = buildEntry(
    { kind: 'content-fix', contentErrorType: 'wrong-award-co-winner', showId: 'x', expected: { ceremony: 'tony', category: 'Best Actor', person: 'Someone' } },
    { submissionId: 's' }
  );
  const res = evaluateEntry(entry, LIVE_ONE_REVIEW);
  assert.equal(res.satisfied, false, 'awards data is not in this live payload — must not guess satisfied');
  assert.match(res.evidence, /cannot auto-verify/);
});

test('a content-fix type with no rule yet never claims satisfied (same guarantee as an unknown kind)', () => {
  const entry = buildEntry({ kind: 'content-fix', contentErrorType: 'something-new', showId: 'x' }, { submissionId: 's' });
  const res = evaluateEntry(entry, LIVE_ONE_REVIEW);
  assert.equal(res.satisfied, false);
  assert.match(res.evidence, /no live-check rule for content error type/);
});

test('no owner email address is ever written into this public-repo module', () => {
  // The ledger file this module writes is committed to a PUBLIC repo, and the
  // module itself once carried a derived `+claude` owner alias. Neither the
  // address nor a way to reconstruct it belongs here (CLAUDE.md §11).
  const src = fs.readFileSync(
    new URL('../../scripts/lib/feedback-request-ledger.js', import.meta.url), 'utf8'
  );
  assert.doesNotMatch(src, /[\w.+-]+@(?:gmail|googlemail|outlook|yahoo)\./i,
    'a personal email address must never be committed here');
});

// BRO-10408: the Little Shop of Horrors request, Dec 31 2026. The add job failed two minutes in and the request
// was not due to reach a worker for 3 days.
const LS = { key: 'ls', kind: 'missing-show', status: 'open', issueNumber: 1270, workflow: 'add-requested-show.yml', requestedAt: '2026-12-31T11:44:10Z' };
const LS_NOW = Date.parse('2026-12-31T12:16:00Z');
const runs = (...list) => new Map([['add-requested-show.yml', { ok: true, runs: list.map(([startedAt, conclusion]) => ({ startedAt, conclusion, status: conclusion ? 'completed' : 'in_progress' })) }]]);

test('a request whose own run failed goes to a worker at the next check', () => {
  assert.deepEqual(entriesForWorker([LS], runs(['2026-12-31T11:44:09Z', 'failure']), LS_NOW), [LS]);
  assert.deepEqual(entriesForWorker([LS], runs(['2026-12-31T11:44:09Z', 'cancelled']), LS_NOW), [LS]);
});

test('a request is not handed over while its run works, succeeded, or cannot be told apart', () => {
  for (const r of [
    runs(['2026-12-31T11:44:09Z', null]),
    runs(['2026-12-31T11:44:09Z', 'success']),
    runs(['2026-12-31T11:44:09Z', 'failure'], ['2026-12-31T11:45:00Z', 'success']),
    runs(['2026-12-30T09:00:00Z', 'failure']), // before the request
    runs(['2026-12-31T12:15:30Z', 'failure']), // someone else's, later
    new Map([['add-requested-show.yml', { ok: false }]]),
    // a full page that no longer reaches back to the request: its own run may have dropped off
    new Map([['add-requested-show.yml', { ok: true, truncated: true, runs: [{ startedAt: '2026-12-31T11:50:00Z', status: 'completed', conclusion: 'failure' }] }]]),
    new Map(),
  ]) assert.deepEqual(entriesForWorker([LS], r, LS_NOW), []);
  assert.deepEqual(entriesForWorker([{ ...LS, status: 'live' }, { ...LS, handedToWorkerAt: 'x' }], runs(['2026-12-31T11:44:09Z', 'failure']), LS_NOW), []);
});

test('any open request is handed over after a day, while its card can still start by itself', () => {
  assert.deepEqual(entriesForWorker([LS], new Map(), LS_NOW + 86400000), [LS]);
  assert.ok(HAND_OFF_AFTER_DAYS < require('../../scripts/lib/feedback-card-filer.js').START_NOW_MAX_AGE_DAYS);
});

test('handing over labels the issue once, and a failed label is retried', async () => {
  const { handStuckToWorker } = require('../../scripts/verify-feedback-requests-live.js');
  const a = { ...LS }, b = { ...LS, key: 'ls2' };
  await handStuckToWorker([a], { token: 't', post: async () => { throw new Error('down'); } });
  assert.equal(a.handedToWorkerAt, undefined);
  const urls = [];
  await handStuckToWorker([a, b], { token: 't', post: async (u, body) => { urls.push([u, body.labels]); } });
  assert.equal(urls.length, 1);
  assert.match(urls[0][0], /issues\/1270\/labels$/);
  assert.deepEqual(urls[0][1], ['needs-review']);
  assert.ok(a.handedToWorkerAt && b.handedToWorkerAt);
});

test('the hourly check really hands them over, before the reporting that can exit early', () => {
  const src = fs.readFileSync(new URL('../../scripts/verify-feedback-requests-live.js', import.meta.url), 'utf8');
  const main = src.slice(src.indexOf('async function main()'));
  const at = main.indexOf('else await handStuckToWorker(forWorker)');
  assert.ok(at > 0 && at < main.indexOf('Nothing newly live, nothing stuck.'));
});

// BRO-10408: the added show had a page and no JSON (no reviews yet), so its request would have stayed open for good.
test('an added show with a page but no reviews counts as live', async () => {
  const { pageServed } = require('../../scripts/verify-feedback-requests-live.js');
  const get = (statusCode) => (url, opts, cb) => { cb({ statusCode, resume() {} }); return { on() {}, destroy() {} }; };
  assert.equal(await pageServed('https://x', get(200)), true);
  assert.equal(await pageServed('https://x', get(404)), false);
  assert.equal(evaluateEntry(LS, { rv: [] }).satisfied, true);
  assert.equal(evaluateEntry(LS, null).satisfied, false);
  const src = fs.readFileSync(new URL('../../scripts/verify-feedback-requests-live.js', import.meta.url), 'utf8');
  assert.match(src, /entry\.kind === 'missing-show' && await pageServed\(/);
});
