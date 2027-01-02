// LIVE-DATA-LANE: reads data/reviews.json (untracked core data); data/shows.json (untracked core data); data/audience-buzz.json (untracked core data); +7 more. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// Regression guard: out-of-town (regional/pre-Broadway-tryout) shows were
// entirely invisible in the Weekly Round-up newsletter — PRIMARY only ever
// covers broadway/off-broadway (or west-end/off-west-end for the WE
// edition), so a category:'regional' show never rendered anywhere in
// generate.mjs even after it had been pulled into the pipeline and reviewed.
// Per owner direction: an out-of-town show that gets pulled in and reviewed
// THAT week should also go in the weekly roundup.
//
// This test runs the real generator (never a copy of its logic, per
// CLAUDE.md §15) against the live data checkout for the exact week Elephant
// Shoes (Two River Theater / Deaf West, a regional world premiere) got its
// first scored review (njarts, 2026-06-19, inside the Mon 2026-06-15 -
// Sun 2026-06-21 window) and asserts:
//   1. The Out of Town section fires and renders the show that week.
//   2. It does NOT repeat the following week, once the show has an earlier
//      review on record (the section is a one-time "just reviewed" signal,
//      not a standing regional-shows feed).
//   3. The West End edition never renders it — "out of town" is a Broadway
//      idiom and West End regional houses use their own vocabulary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

// Redirect the generator's cross-issue state file into a per-file temp copy
// (BRO-2606). Every test here drives the real generate.mjs, which reads AND
// REWRITES data/newsletter-state.json; `node --test` runs test FILES
// concurrently, so sharing that one tracked path made these files race each
// other, and a local run left the checkout dirty. One copy per file (not per
// run) keeps the cross-run sharing these tests already had.
const STATE_SANDBOX_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'newsletter-state-sandbox-'));
const STATE_SANDBOX = path.join(STATE_SANDBOX_DIR, 'newsletter-state.json');
fs.copyFileSync(path.join(repoRoot, 'data/newsletter-state.json'), STATE_SANDBOX);
// Module scope, so an `after()` hook would not run if the file aborts before
// the test runner takes over. 'exit' fires on a normal end AND on an early
// throw, which is what leaves these behind on a CI runner otherwise.
process.on('exit', () => { try { fs.rmSync(STATE_SANDBOX_DIR, { recursive: true, force: true }); } catch { /* no-op */ } });

const SHOW_ID = 'elephant-shoes-regional-2026';
const SHOW_TITLE = 'Elephant Shoes';
const FIRST_REVIEW_WEEK = '2026-06-15';
const FOLLOWING_WEEK = '2026-06-22';

function runGenerator(weekStart, extraEnv = {}) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'out-of-town-openings-test-'));
  execFileSync('node', [path.join(repoRoot, 'scripts/newsletter/generate.mjs'), weekStart], {
    cwd: repoRoot,
    env: { ...process.env, NEWSLETTER_OUT_DIR: outDir, NEWSLETTER_STATE_PATH: STATE_SANDBOX, ...extraEnv },
    stdio: 'pipe',
    timeout: 60_000,
  });
  const meta = JSON.parse(fs.readFileSync(path.join(outDir, `A-${weekStart}.meta.json`), 'utf8'));
  const html = fs.readFileSync(path.join(outDir, `A-${weekStart}.html`), 'utf8');
  fs.rmSync(outDir, { recursive: true, force: true });
  return { meta, html };
}

// The section lists at most five shows, best score first, and counts the rest in a "See N more out-of-town
// openings" link (BEYOND_NYC_MAX). Which shows make the five changes whenever a regional review is added for
// that week, so no test here may expect one named show in the list (BRO-10537: 15 shows by January 2027).
const outOfTownShows = (meta) => meta.openingShows.filter((s) => s.category === 'regional');
const moreCount = (html) => Number(html.match(/See (\d+) more out-of-town opening/)?.[1] ?? 0);

test('broadway edition renders Out of Town section for the week a regional show is first reviewed', () => {
  const { meta, html } = runGenerator(FIRST_REVIEW_WEEK);

  const section = meta.sections.find((s) => s.name === 'out-of-town-openings');
  assert.ok(section, 'expected an out-of-town-openings section entry');
  assert.equal(section.fired, true, `expected out-of-town-openings to fire; skipReason=${section.skipReason}`);
  assert.ok(html.includes('Out of Town'), 'expected the "Out of Town" section heading in the rendered HTML');

  // meta.openingShows is the list the lede/completeness gates read: every show in it must be on the page.
  const listed = outOfTownShows(meta);
  assert.ok(listed.length > 0, 'expected regional shows in meta.openingShows');
  for (const show of listed) assert.ok(html.includes(`/show/${show.slug}`), `expected ${show.id} to render in the body`);

  // The pinned show is a candidate that week: leaving it out must shorten the section by exactly one.
  const without = runGenerator(FIRST_REVIEW_WEEK, { NEWSLETTER_EXCLUDE_SHOWS: SHOW_ID });
  assert.equal(listed.length + moreCount(html), outOfTownShows(without.meta).length + moreCount(without.html) + 1,
    `expected ${SHOW_ID} to count as an out-of-town opening this week`);
  const named = listed.some((s) => s.id === SHOW_ID);
  assert.ok(named || (listed.length === 5 && moreCount(html) > 0),
    `expected ${SHOW_ID} to be listed, or the list to be full with a "See N more" link (listed ${listed.length}, more ${moreCount(html)})`);
});

test('broadway edition does not repeat out-of-town shows the week after their first review', () => {
  const firstWeek = outOfTownShows(runGenerator(FIRST_REVIEW_WEEK).meta);
  const { meta, html } = runGenerator(FOLLOWING_WEEK);
  assert.ok(!html.includes(SHOW_TITLE), `expected ${SHOW_TITLE} not to render again the following week`);
  const again = new Set(outOfTownShows(meta).map((s) => s.id));
  for (const id of [SHOW_ID, ...firstWeek.map((s) => s.id)]) {
    assert.ok(!again.has(id), `expected ${id} not to reappear in meta.openingShows the following week`);
  }
});

test('west-end edition never renders an Out of Town section', () => {
  const { meta, html } = runGenerator(FIRST_REVIEW_WEEK, { NEWSLETTER_EDITION: 'west-end' });
  assert.ok(!html.includes('Out of Town'), 'expected no "Out of Town" heading in the West End edition');
  const section = meta.sections.find((s) => s.name === 'out-of-town-openings');
  if (section) assert.equal(section.fired, false, 'expected out-of-town-openings to never fire in the West End edition');
});
