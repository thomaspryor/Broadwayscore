// BRO-10172: the Show Score update run deleted Sweeney Todd (2023)'s page link because the page
// bills the show by its full title, which a regional production is also listed under. The rule
// that keeps such a page is in show-score-page-check.js (BRO-10023); this runs it over the REAL
// page validator, and checks the link is mapped again.
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { checkShowScorePage } = require('../../scripts/lib/show-score-page-check.js');
const { validatePageMatchesShow } = require('../../scripts/lib/page-validator.js');

const FULL = 'Sweeney Todd: The Demon Barber of Fleet Street';
const URL_2023 = 'https://www.show-score.com/broadway-shows/sweeney-todd-the-demon-barber-of-fleet-street-broadway';
const bway = { id: 'sweeney-todd-2023', title: 'Sweeney Todd', category: 'broadway', openingDate: '2023-03-26', closingDate: '2024-05-05' };
const regional = { id: 'sweeney-todd-regional-2022', title: FULL, category: 'regional', openingDate: '2022-09-19' };
const name = `${FULL} (Broadway)`;
const html = `<title>Show Score | ${name}</title><h1>${name}</h1>
<script type="application/ld+json">${JSON.stringify({ name, url: URL_2023, aggregateRating: { ratingValue: 4.5, reviewCount: 900 } })}</script>`;
const validate = (h, title, opts) => validatePageMatchesShow(h, title, { ...opts, skipLlm: true, shows: [bway, regional] });

test('the real validator rejects the full-title page on its own, and the Show Score check keeps it', async () => {
  const alone = await validate(html, bway.title, {});
  assert.equal(alone.valid, false);
  assert.match(alone.reason, /^containing-title sibling: /);
  const result = await checkShowScorePage(html, bway, { jsonLdName: name, url: URL_2023, allShows: [bway, regional], validate });
  assert.equal(result.valid, true, result.reason);
});

// Skipped in GitHub Actions: bots rewrite this file, and a lost link must not turn an unrelated
// landing red. The card's close-out check runs this outside Actions.
test('Sweeney Todd 2023 and 2005 are mapped to their Show Score pages again', { skip: process.env.GITHUB_ACTIONS === 'true' && 'live bot-written data' }, () => {
  const map = JSON.parse(readFileSync(new URL('../../data/show-score-urls.json', import.meta.url), 'utf8'));
  assert.equal(map.shows['sweeney-todd-2023'], URL_2023);
  assert.equal(map.shows['sweeney-todd-2005'], `${URL_2023}-2005`);
});
