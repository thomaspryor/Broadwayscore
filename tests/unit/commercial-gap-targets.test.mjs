/**
 * BRO-9171: the daily deep-research run (--gaps) picks running/upcoming commercial Broadway shows
 * missing capitalization or weekly running cost. Pins who is picked and in what order, and that the
 * script and the workflow's schedule actually use it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { missingFigureTargets } = require('../../scripts/lib/commercial-gap-targets.js');

const NOW = '2026-12-14T12:00:00Z';
const show = (slug, extra = {}) => ({ slug, status: 'open', category: 'broadway', openingDate: '2026-11-01', ...extra });

test('picks open/upcoming shows missing a figure and names what is missing', () => {
  const shows = [show('a'), show('b', { status: 'upcoming', openingDate: '2027-03-01' }), show('c')];
  const comm = { a: { capitalization: 1e7 }, c: { capitalization: 1e7, weeklyRunningCost: 6e5 } };
  const got = missingFigureTargets(shows, comm, {}, NOW);
  assert.deepEqual(got, [
    { slug: 'a', missing: ['weeklyRunningCost'] },
    { slug: 'b', missing: ['capitalization', 'weeklyRunningCost'] },
  ]);
});

test('skips closed, non-Broadway, nonprofit, recouped, pending and recently researched shows', () => {
  const shows = [
    show('closed', { status: 'closed' }),
    show('ob', { category: 'off-broadway' }),
    show('np'), show('rec'), show('pend'), show('recent'), show('stale'),
  ];
  const comm = {
    np: { nonprofitOrg: 'MTC' },
    rec: { recouped: true },
    recent: { lastResearchedAt: '2026-12-10T00:00:00Z' },
    stale: { lastResearchedAt: '2026-11-01T00:00:00Z' },
  };
  const got = missingFigureTargets(shows, comm, { pend: {} }, NOW).map(g => g.slug);
  assert.deepEqual(got, ['stale']);
});

test('never-researched first, then oldest research, ties by soonest opening', () => {
  const shows = [
    show('old', { openingDate: '2026-01-01' }),
    show('never-late', { openingDate: '2027-05-01' }),
    show('never-soon', { openingDate: '2026-12-20' }),
    show('older', { openingDate: '2026-01-01' }),
  ];
  const comm = {
    old: { lastResearchedAt: '2026-11-20T00:00:00Z' },
    older: { lastResearchedAt: '2026-10-01T00:00:00Z' },
  };
  const got = missingFigureTargets(shows, comm, {}, NOW).map(g => g.slug);
  assert.deepEqual(got, ['never-soon', 'never-late', 'older', 'old']);
});

test('deep-research-commercial.js has a --gaps mode that uses the helper', () => {
  const src = fs.readFileSync(new URL('../../scripts/deep-research-commercial.js', import.meta.url), 'utf8');
  assert.match(src, /flags\['gaps'\]/);
  assert.match(src, /missingFigureTargets\(/);
  // A gap target is not stopped by the 3-attempt give-up cap (the 14-day recheck throttles it instead).
  assert.match(src, /!gapSlugSet\.has\(slug\) && !namedSlugSet\.has\(slug\) && existingEntry && researchAttemptsExhausted\(existingEntry/);
});

test('the workflow runs --gaps --queue on its daily schedule', () => {
  const wf = fs.readFileSync(new URL('../../.github/workflows/deep-research-commercial.yml', import.meta.url), 'utf8');
  assert.match(wf, /schedule:\s*\n\s*- cron:/);
  assert.match(wf, /--gaps --queue/);
});

test('a show already labeled Nonprofit is not a gap target even without nonprofitOrg', () => {
  const got = missingFigureTargets([show('np')], { np: { designation: 'Nonprofit' } }, {}, NOW);
  assert.deepEqual(got, []);
});

test('the script stamps a gap try before the call and re-queues shows cut by --max-shows', () => {
  const src = fs.readFileSync(new URL('../../scripts/deep-research-commercial.js', import.meta.url), 'utf8');
  const stamp = src.indexOf('gapTries[slug] = new Date().toISOString();');
  const call = src.indexOf('const isBackfill = HOLD_ALL || backfillSlugSet.has(slug);');
  assert.ok(stamp > 0 && stamp < call, 'gap try stamped before research starts, so a failed try is not retried daily');
  assert.match(src, /const cutQueued = targetSlugs\.slice\(MAX_SHOWS\)\.filter/);
});

test('a recent gap try (even a failed one) waits the recheck window like finished research', () => {
  const shows = [show('tried'), show('fresh')];
  const got = missingFigureTargets(shows, {}, {}, NOW, 14, { tried: '2026-12-13T06:00:00Z' }).map(g => g.slug);
  assert.deepEqual(got, ['fresh']);
  const later = missingFigureTargets(shows, {}, {}, NOW, 14, { tried: '2026-11-01T06:00:00Z' }).map(g => g.slug);
  assert.deepEqual(later, ['fresh', 'tried']);
});

test('the workflow redispatch input runs the daily gaps scope', () => {
  const wf = fs.readFileSync(new URL('../../.github/workflows/deep-research-commercial.yml', import.meta.url), 'utf8');
  assert.match(wf, /^\s+redispatched\s*:\s*$/m);
  assert.match(wf, /inputs\.redispatched \}\}" = "true" \]; then/);
  assert.match(wf, /git-add-existing\.sh data\/commercial-gap-tries\.json/);
});

test('the 3-attempt research cap is a 30-day window, not a lifetime ban', () => {
  const { researchAttemptsExhausted, nextResearchAttempts } = require('../../scripts/lib/commercial-gap-targets.js');
  const recent = { researchAttempts: 3, lastResearchedAt: '2026-12-01T00:00:00Z' };
  const old = { researchAttempts: 3, lastResearchedAt: '2026-11-10T00:00:00Z' };
  assert.equal(researchAttemptsExhausted(recent, NOW), true, 'three tries this month: wait');
  assert.equal(researchAttemptsExhausted(old, NOW), false, 'a month on, a running show is looked at again');
  assert.equal(researchAttemptsExhausted({ researchAttempts: 2, lastResearchedAt: '2026-12-13T00:00:00Z' }, NOW), false);
  assert.equal(researchAttemptsExhausted({ researchAttempts: 3 }, NOW), true, 'no date keeps the old cap');
  assert.equal(nextResearchAttempts(old, NOW), 1, 'a stale window starts over');
  assert.equal(nextResearchAttempts({ researchAttempts: 2, lastResearchedAt: '2026-12-10T00:00:00Z' }, NOW), 3);
});

test('the research script uses the window for every cap check', () => {
  const src = fs.readFileSync(new URL('../../scripts/deep-research-commercial.js', import.meta.url), 'utf8');
  assert.equal((src.match(/researchAttempts \|\| 0\) >= MAX_RESEARCH_ATTEMPTS/g) || []).length, 0, 'a raw lifetime check is back');
  assert.ok((src.match(/researchAttemptsExhausted\(/g) || []).length >= 5);
});

test('a show named in --shows is not skipped by the attempt cap (run 49391025885 researched 0 of 16)', () => {
  const src = fs.readFileSync(new URL('../../scripts/deep-research-commercial.js', import.meta.url), 'utf8');
  assert.match(src, /const namedSlugSet = new Set\(SHOW_LIST \?/);
  assert.match(src, /!namedSlugSet\.has\(slug\) && existingEntry && researchAttemptsExhausted\(existingEntry/);
});

test('pending rows (researchedAt, no lastResearchedAt) age out too, and a held backfill row restarts its count', async () => {
  const { holdForBackfill } = require('../../scripts/lib/commercial-apply-gate.js');
  const { researchAttemptsExhausted } = require('../../scripts/lib/commercial-gap-targets.js');
  const old = { researchAttempts: 3, researchedAt: '2026-10-01T00:00:00.000Z' };
  const recent = { researchAttempts: 3, researchedAt: '2026-12-10T00:00:00.000Z' };
  assert.equal(researchAttemptsExhausted(old, '2026-12-14T00:00:00.000Z'), false);
  assert.equal(researchAttemptsExhausted(recent, '2026-12-14T00:00:00.000Z'), true);
  assert.equal(holdForBackfill({}, old).researchAttempts, 1);
  assert.equal(holdForBackfill({}, { researchAttempts: 1, researchedAt: new Date().toISOString() }).researchAttempts, 2);
  assert.equal(holdForBackfill({}, old, { reset: true }).researchAttempts, 1);
  const src = fs.readFileSync(new URL('../../scripts/deep-research-commercial.js', import.meta.url), 'utf8');
  assert.match(src, /isBackfill && !FORCE && !OUT_PATH && !namedSlugSet\.has\(slug\) && priorPending/);
});

test('BRO-9171: a show named with --shows is researched even when this batch already completed it, unless it just finished', () => {
  const { skipCompletedThisBatch, markCompletedThisBatch, NAMED_RERUN_COOLDOWN_MS } = require('../../scripts/lib/commercial-gap-targets.js');
  const now = Date.parse('2026-12-15T12:00:00Z');
  const progress = { completed: ['the-heart', 'legacy'], completedAt: { 'the-heart': '2026-12-15T11:30:00Z' } };
  // Unnamed (scheduled) runs keep the plain checkpoint.
  assert.equal(skipCompletedThisBatch('the-heart', progress, { nowMs: now }), true);
  assert.equal(skipCompletedThisBatch('legacy', progress, { nowMs: now }), true);
  assert.equal(skipCompletedThisBatch('other', progress, { nowMs: now }), false);
  // Named: finished 30 minutes ago, so a re-dispatch of the same list skips it (no paying twice)...
  assert.equal(skipCompletedThisBatch('the-heart', progress, { named: true, nowMs: now }), true);
  // ...but past the cooldown, or with no recorded time, a named show runs.
  assert.equal(skipCompletedThisBatch('the-heart', progress, { named: true, nowMs: now + NAMED_RERUN_COOLDOWN_MS }), false);
  assert.equal(skipCompletedThisBatch('legacy', progress, { named: true, nowMs: now }), false);
  // --force runs a named show even right after it finished; it does not lift the checkpoint for unnamed shows.
  assert.equal(skipCompletedThisBatch('the-heart', progress, { named: true, force: true, nowMs: now }), false);
  assert.equal(skipCompletedThisBatch('the-heart', progress, { force: true, nowMs: now }), true);
  // A repeat completion is recorded once, with its new time.
  markCompletedThisBatch(progress, 'the-heart', '2026-12-15T12:05:00Z');
  markCompletedThisBatch(progress, 'new-show', '2026-12-15T12:06:00Z');
  assert.deepEqual(progress.completed, ['the-heart', 'legacy', 'new-show']);
  assert.equal(progress.completedAt['the-heart'], '2026-12-15T12:05:00Z');
  assert.equal(markCompletedThisBatch({}, 'x', 't').completed.length, 1);
  // The script uses these (not a bare includes()) and keeps completedAt when it saves progress.
  const src = fs.readFileSync(new URL('../../scripts/deep-research-commercial.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /progress\.completed\.push\(/);
  assert.match(src, /skipCompletedThisBatch\(slug, progress, \{ named: namedSlugSet\.has\(slug\), force: FORCE \}\)/);
  assert.match(src, /completedAt: progress\.completedAt \|\| \{\}/);
  // Scheduled runs never name shows, so their resume checkpoint is unchanged.
  const wf = fs.readFileSync(new URL('../../.github/workflows/deep-research-commercial.yml', import.meta.url), 'utf8');
  assert.match(wf, /node scripts\/deep-research-commercial\.js --gaps --queue --max-shows=2/);
});
