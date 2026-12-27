// LIVE-DATA-LANE: reads the real shows.json and diary-shows.json; runs in check-corpus-drift.yml, not the blocking batch.
// BRO-9879 class guard: a London run with 100+ diary ratings must have a show page.
// Fix a failure by adding the show (add-show fix plan), listing the page that covers it, or allowlisting it with a reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const { popularLondonRunsWithoutPage } = createRequire(import.meta.url)('./popular-london-coverage.js');
const data = f => fileURLToPath(new URL(`../../data/${f}`, import.meta.url));

const ALLOWLIST = {
  'millenials-west-end-2022': 'misspelled in the diary catalogue; the page is millennials-off-west-end-2022',
  'once-west-end-2023': 'concert, a few nights at most',
  'kinky-boots-west-end-2022': 'concert, a few nights at most',
  'bonnie-and-clyde-theatre-royal-drury-lane-west-end-2022': 'concert, a few nights at most',
  'the-addams-family-west-end-2024': 'concert, a few nights at most',
  'pippin-west-end-2024': 'concert, a few nights at most',
  'bare-a-pop-opera-west-end-2024': 'concert, a few nights at most',
  'its-starkid-innit-west-end-2024': 'concert, a few nights at most',
  'something-rotten-west-end-2024': 'concert, a few nights at most',
  'the-hunchback-of-notre-dame-west-end-2025': 'concert, a few nights at most',
  'songs-for-a-new-world-west-end-2025': 'concert, a few nights at most',
  'love-never-dies-west-end-mzTpzLAnJT9O': 'concert, a few nights at most',
  'the-nutcracker-west-end-2021': 'ballet',
};

// Diary run at one venue -> the page that covers it under another venue.
const COVERED_ELSEWHERE = {
  'les-miserables-west-end-2019': 'les-miserables-west-end-2021', // staged concert while the Sondheim was rebuilt
  'six-west-end-2019': 'six-the-musical-west-end-2021', // moved house
  'six-west-end-2020': 'six-the-musical-west-end-2021', // moved house
  'a-little-life-savoy-theatre-west-end-2023': 'a-little-life-west-end-2023', // moved house
  '222-a-ghost-story-apollo-theatre-west-end-2023': '2-22-a-ghost-story-west-end-2023', // moved house
  '42nd-street-west-end-2023': '42nd-street-uk-tour-regional-2023', // tour stop
};

// Skips only on a machine without the private data. In CI a missing file must fail, not look healthy.
const noData = !process.env.CI && (!fs.existsSync(data('shows.json')) || !fs.existsSync(data('diary-shows.json')));

test('every much-logged London run since 2017 has a show page', { skip: noData }, () => {
  const read = f => JSON.parse(fs.readFileSync(data(f), 'utf8')).shows;
  const diary = read('diary-shows.json');
  const popular = diary.filter(d => d.city === 'London' && d.audienceRatingsCount >= 100);
  assert.ok(popular.length >= 250, `only ${popular.length} popular London runs in the diary catalogue; the city or ratings field broke`);
  const missing = popularLondonRunsWithoutPage(diary, read('shows.json'), { minRatings: 100, allow: ALLOWLIST, coveredElsewhere: COVERED_ELSEWHERE })
    .map(d => `${d.title} (${d.venue}, ${d.openingDate}, ${d.audienceRatingsCount} ratings)`);
  assert.deepEqual(missing, []);
});
