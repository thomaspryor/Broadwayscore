// LIVE-DATA-LANE: reads the real shows.json and diary-shows.json; runs in check-corpus-drift.yml, not the blocking batch.
// BRO-9879 class guard: a London run with 200+ diary ratings must have a show page.
// Fix a failure by adding the show (add-show fix plan), or allowlist it with a reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const { popularLondonRunsWithoutPage } = createRequire(import.meta.url)('./popular-london-coverage.js');
const data = f => fileURLToPath(new URL(`../../data/${f}`, import.meta.url));

const ALLOWLIST = {
  'millenials-west-end-2022': 'misspelled in the diary catalogue; the page is millennials-off-west-end-2022',
};

// Skips only on a machine without the private data. In CI a missing file must fail, not look healthy.
const noData = !process.env.CI && (!fs.existsSync(data('shows.json')) || !fs.existsSync(data('diary-shows.json')));

test('every much-logged London run since 2017 has a show page', { skip: noData }, () => {
  const read = f => JSON.parse(fs.readFileSync(data(f), 'utf8')).shows;
  const diary = read('diary-shows.json');
  const popular = diary.filter(d => d.city === 'London' && d.audienceRatingsCount >= 200);
  assert.ok(popular.length >= 150, `only ${popular.length} popular London runs in the diary catalogue; the city or ratings field broke`);
  const missing = popularLondonRunsWithoutPage(diary, read('shows.json'), { allow: ALLOWLIST })
    .map(d => `${d.title} (${d.venue}, ${d.openingDate}, ${d.audienceRatingsCount} ratings)`);
  assert.deepEqual(missing, []);
});
