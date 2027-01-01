// BRO-9604 class guard: every exclusion reason rebuild-all-reviews.js logs must be
// classified in stage-latency.js (terminal, terminal-when-abandoned, or non-terminal
// on purpose). An unclassified reason would page as "opening-night reviews stuck".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const sl = require('./lib/stage-latency.js');
const src = fs.readFileSync(path.join(import.meta.dirname, 'rebuild-all-reviews.js'), 'utf8');

// Literal reasons, plus those routed through logPostDedupExclusion and the dupe guard's return values.
const reasons = [...new Set([
  ...src.matchAll(/(?:logExclusion|logPostDedupExclusion)\(\s*["']([A-Za-z]+)["']/g),
  ...src.matchAll(/["'](skipped[A-Za-z]*(?:Dedup|Dupe|Duplicate[A-Za-z]*))["']/g),
].map(m => m[1]))];

const { makeTmpDir } = require('./lib/tmpdir-for-tests.js');

test('rebuild logs a plausible number of literal exclusion reasons', () => {
  assert.ok(reasons.length > 40, `found ${reasons.length}`);
});

test('every logged exclusion reason is classified', () => {
  const unclassified = reasons.filter(r => !sl.TERMINAL_EXCLUSION_REASONS.has(r)
    && !sl.TERMINAL_WHEN_ABANDONED_REASONS.has(r) && !sl.NON_TERMINAL_EXCLUSION_REASONS.has(r));
  assert.deepEqual(unclassified, [], 'classify in scripts/lib/stage-latency.js: terminal (junk) or NON_TERMINAL_EXCLUSION_REASONS (a real review may sit behind it)');
});

test('no reason is both terminal and non-terminal', () => {
  const both = [...sl.NON_TERMINAL_EXCLUSION_REASONS].filter(r => sl.TERMINAL_EXCLUSION_REASONS.has(r) || sl.TERMINAL_WHEN_ABANDONED_REASONS.has(r));
  assert.deepEqual(both, []);
});

test('Theatre Record duplicates cannot exclude the retained review identity', () => {
  const reason = 'skippedTheatreRecordDuplicate';
  const now = new Date('2026-12-28T12:00:00Z');
  const review = { url: 'https://example.test/review', outletId: 'example', firstSeenAt: '2026-12-28T11:00:00Z' };
  assert.equal(sl.NON_TERMINAL_EXCLUSION_REASONS.has(reason), true);
  assert.equal(sl.reviewIdentity('show', `example:Wrong Byline:${review.url}`),
    sl.reviewIdentity('show', `example:Alice Smith:${review.url}`));
  assert.equal(sl.shouldEmitExcludedStage(reason, review, now), false);
  assert.equal(sl.shouldEmitExcludedStage(reason, { ...review, fetchDiscoveryAbandoned: true }, now), false);
  assert.equal(sl.shouldEmitExcludedStage('skippedWrongShow', review, now), true);
});

test('abandoned unscored stub emits excluded; inherited-flag duplicates stay page-worthy', () => {
  const base = { url: 'https://x.test/a', outletId: 'o', firstSeenAt: new Date().toISOString() };
  assert.equal(sl.shouldEmitExcludedStage('skippedDuplicateOfInheritedFlag', base), false);
  assert.equal(sl.shouldEmitExcludedStage('skippedNoScore', base), false);
  assert.equal(sl.shouldEmitExcludedStage('skippedNoScore', { ...base, fetchDiscoveryAbandoned: true }), true);
});

// Real cases, replayed from data/audit/stage-latency.jsonl (BRO-9604 follow-up).
test('a show still skipped whole on its opening day is held until that evening, then pages', () => {
  const held = (...a) => sl.isHeldBeforeOpeningNight(...a);
  // card, skip reason, openingDate, category, time the card was filed
  for (const [card, why, d, cat, at] of [
    ['BRO-7828', 'skippedPreviewsShows', '2026-11-19', 'broadway', '2026-11-19T11:16:56Z'],
    ['BRO-7913', 'skippedUpcomingShows', '2026-11-21', 'off-west-end', '2026-11-21T02:24:39Z'],
    ['BRO-8836', 'skippedPreviewsShows', '2026-12-06', 'broadway', '2026-12-06T13:41:50Z'],
    ['BRO-9599', 'skippedUpcomingShows', '2026-12-19', 'off-broadway', '2026-12-19T06:22:07Z'],
  ]) assert.equal(held(why, d, cat, new Date(at)), true, card);
  // Press night itself: a status nobody flipped is the stall the SLA exists for.
  assert.equal(held('skippedUpcomingShows', '2026-11-21', 'off-west-end', new Date('2026-11-21T18:00:00Z')), false);
  assert.equal(held('skippedPreviewsShows', '2026-12-06', 'broadway', new Date('2026-12-06T21:59:00Z')), true);
  assert.equal(held('skippedPreviewsShows', '2026-12-06', 'broadway', new Date('2026-12-06T22:00:00Z')), false);
  // No date: same answer as isHeldBeforeOpening.
  assert.equal(held('skippedUpcomingShows', null, 'broadway', new Date()), true);
  assert.equal(held('skippedPreviewsShows', 'TBA', 'broadway', new Date()), false);
});

test('rebuild uses the opening-night hold, with the show category', () => {
  assert.match(src, /isHeldBeforeOpeningNight\(statKey, heldShow\.openingDate, heldShow\.category\)/);
});

test('an exclusion after a url correction also clears the url the review was first seen under (BRO-8720)', (t) => {
  const show = 'jack-and-the-beanstalk-off-west-end-2026';
  const a = 'https://eastmidlandstheatre.com/2026/12/02/review-jack-and-the-beanstalk-arts-theatre-cambridge/';
  const b = 'https://eastmidlandstheatre.com/2026/11/30/review-jack-and-the-beanstalk-theatre-royal-nottingham/comment-page-1/';
  const log = [{ showId: show, reviewKey: `east-midlands-theatre:philiplowe:${a}`, stage: 'review-first-seen', at: '2026-12-03T02:00:48.533Z' }];
  const emit = sl.createExcludedStageEmitter({
    logFile: '/nonexistent/stage-latency.jsonl',
    now: new Date('2026-12-03T02:23:29Z'),
    emit: (e) => log.push({ ...e, at: '2026-12-03T02:23:29.052Z' }),
  });
  const data = { url: b, urlCorrectedFrom: a, outletId: 'east-midlands-theatre', firstSeenAt: '2026-12-03T02:00:48.953Z' };
  emit(show, 'skippedWrongProduction', data, `east-midlands-theatre:philiplowe:${b}`);
  emit(show, 'skippedWrongProduction', data, `east-midlands-theatre:philiplowe:${b}`);
  assert.equal(log.length, 3, 'one line per url, once');
  const { evaluateSlaForReviews } = require('./lib/opening-night-sla.js');
  const at = (now) => evaluateSlaForReviews(log, { now: new Date(now), activeShowIds: [show] }).pages.length;
  assert.equal(at('2026-12-03T04:38:04Z'), 0);
  // Found again at the first url afterwards: back in flight.
  log.push({ ...log[0], at: '2026-12-03T05:00:00.000Z' });
  assert.equal(at('2026-12-03T07:00:00Z') > 0, true);
  // The next rebuild is a new process: it must not write the old-url line again.
  const next = sl.createExcludedStageEmitter({ logFile: writeLog(t, log), now: new Date('2026-12-03T05:30:00Z'), emit: (e) => log.push({ ...e, at: '2026-12-03T05:30:00.000Z' }) });
  next(show, 'skippedWrongProduction', data, `east-midlands-theatre:philiplowe:${b}`);
  assert.equal(at('2026-12-03T07:00:00Z') > 0, true);
});

function writeLog(t, entries) {
  const file = path.join(makeTmpDir(t, 'stage-log-'), 'stage-latency.jsonl');
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}

test('re-collecting excluded junk with no text does not put it back in flight; real text does', () => {
  const { evaluateSlaForReviews } = require('./lib/opening-night-sla.js');
  const show = 'galileo-2026';
  const k = (critic) => `deadline:${critic}:https://deadline.com/2026/11/raul-esparza-michael-park-broadway-galileo-1237226617/`;
  const log = (textLength) => [
    { showId: show, reviewKey: k('unknown'), stage: 'review-first-seen', at: '2026-12-06T17:52:46.066Z' },
    { showId: show, reviewKey: k('unknown'), stage: 'excluded', at: '2026-12-06T18:08:05.477Z', metadata: { reason: 'skippedNonReview' } },
    { showId: show, reviewKey: k('Unknown'), stage: 'review-text-collected', at: '2026-12-06T20:08:18.252Z', metadata: { textLength } },
  ];
  const pages = (n) => evaluateSlaForReviews(log(n), { now: new Date('2026-12-06T20:17:00Z'), activeShowIds: [show] }).pages.length;
  assert.equal(pages(0), 0);
  assert.equal(pages(3654), 1);
});
