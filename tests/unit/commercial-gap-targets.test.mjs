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
  assert.match(src, /!gapSlugSet\.has\(slug\) && existingEntry && \(existingEntry\.researchAttempts/);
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
