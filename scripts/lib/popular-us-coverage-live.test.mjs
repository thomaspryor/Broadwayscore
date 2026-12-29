// LIVE-DATA-LANE: reads the real shows.json and diary-shows.json; runs in check-corpus-drift.yml, not the blocking batch.
// BRO-10189 class guard: a US run outside New York with 10+ diary ratings must have a page, or a reader's visit opens a dead end.
// Fix a failure by adding the show (add-show fix plan), listing the page that covers it, or allowlisting it with a reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const { popularUsRunsWithoutPage } = createRequire(import.meta.url)('./popular-us-coverage.js');
const data = f => fileURLToPath(new URL(`../../data/${f}`, import.meta.url));

const ALLOWLIST = {
  'blue-man-group-us-regional-1995': 'open-ended attraction in Boston, no single run to score',
  'blue-man-group-us-regional-1997': 'open-ended attraction in Chicago, no single run to score',
  'twisted-the-untold-story-of-a-royal-vizier-us-regional-mzyfDNHg8nyO': 'a student group online release; three nights on stage in 2013',
  'the-last-five-years-us-regional-mzBHJEbAuHGI': 'one night at the Hollywood Bowl',
  'hairspray-us-regional-2022': 'one week of a national tour, not its own production',
  'tootsie-us-regional-2021': 'one week of a national tour, not its own production',
  'the-wiz-us-regional-2023': 'one week of the tour before Broadway; the 2024 Broadway page covers the production',
  'pretty-woman-the-musical-us-regional-2021': 'the engagement was cancelled',
  'the-guy-who-didnt-like-musicals-us-regional-2025': 'StarKid fan run; no critic reviewed it',
  'nerdy-prudes-must-die-us-regional-mzyZrWtGqxb8': 'StarKid fan run; no critic reviewed it',
  'cinderellas-castle-us-regional-mzhoUcZpPFDM': 'StarKid fan run; no critic reviewed it',
  'shear-madness-us-regional-1980': 'open-ended attraction in Boston, no single run to score',
};

// Diary run -> the page that covers it.
const COVERED_ELSEWHERE = {};

// Skips only on a machine without the private data. In CI a missing file must fail, not look healthy.
const noData = !process.env.CI && (!fs.existsSync(data('shows.json')) || !fs.existsSync(data('diary-shows.json')));

test('every much-logged US run outside New York has a show page', { skip: noData }, () => {
  const read = f => JSON.parse(fs.readFileSync(data(f), 'utf8'));
  const diary = read('diary-shows.json').shows;
  const popular = diary.filter(d => d.category === 'us-regional' && d.audienceRatingsCount >= 10);
  assert.ok(popular.length >= 150, `only ${popular.length} popular US runs in the diary catalogue; the category or ratings field broke`);
  const missing = popularUsRunsWithoutPage(diary, read('shows.json').shows, read('tour-schedules.json').tours, { minRatings: 10, allow: ALLOWLIST, coveredElsewhere: COVERED_ELSEWHERE })
    .map(d => `${d.id}: ${d.title} (${d.venue}, ${d.city}, ${d.openingDate}, ${d.audienceRatingsCount} ratings)`);
  assert.deepEqual(missing, []);
});
