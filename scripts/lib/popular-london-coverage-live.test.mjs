// LIVE-DATA-LANE: reads the real shows.json and diary-shows.json; runs in check-corpus-drift.yml, not the blocking batch.
// BRO-9879 class guard: a London run with 200+ diary ratings must have a show page.
// Fix a failure by adding the show (add-show fix plan), or allowlist it with a reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const { popularLondonRunsWithoutPage } = createRequire(import.meta.url)('./popular-london-coverage.js');
const data = f => path.join(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../data'), f);

const ALLOWLIST = {
  'millenials-west-end-2022': 'misspelled in the diary catalogue; the page is millennials-off-west-end-2022',
};

test('every much-logged London run since 2017 has a show page',
  { skip: !fs.existsSync(data('shows.json')) || !fs.existsSync(data('diary-shows.json')) }, () => {
    const read = f => JSON.parse(fs.readFileSync(data(f), 'utf8')).shows;
    const missing = popularLondonRunsWithoutPage(read('diary-shows.json'), read('shows.json'), { allow: ALLOWLIST })
      .map(d => `${d.title} (${d.venue}, ${d.openingDate}, ${d.audienceRatingsCount} ratings)`);
    assert.deepEqual(missing, []);
  });
