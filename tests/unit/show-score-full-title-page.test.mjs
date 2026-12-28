// BRO-10023: listing a regional "Sweeney Todd: The Demon Barber of Fleet Street" made the 2023
// Broadway run's own Show Score page look like another show's, and the scraper removed it.
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { checkShowScorePage, headFallback } = require('../../scripts/lib/show-score-page-check.js');

const FULL = 'Sweeney Todd: The Demon Barber of Fleet Street';
const bway = { id: 'sweeney-todd-2023', title: 'Sweeney Todd', category: 'broadway', openingDate: '2023-03-26', closingDate: '2024-05-05' };
const regional = { id: 'sweeney-todd-regional-2022', title: FULL, category: 'regional', openingDate: '2022-05-01' };
const html = (section = 'broadway-shows', name = `${FULL} (Broadway)`) => `<title>Show Score | ${name}</title><h1>${name}</h1>
<script type="application/ld+json">${JSON.stringify({ name, url: `https://www.show-score.com/${section}/x`, aggregateRating: { ratingValue: 4.5, reviewCount: 900 } })}</script>`;
const REJECT = { valid: false, reason: 'containing-title sibling: headings name "sweeney todd the demon barber of fleet street", a different show containing "Sweeney Todd"' };
const check = (page, name, shows = [bway, regional], reject = REJECT) => checkShowScorePage(page, bway, { jsonLdName: name, allShows: shows, validate: async () => reject });

test("a page under the show's own full title is accepted although a regional show has that title", async () => {
  assert.equal((await check(html(), `${FULL} (Broadway)`)).valid, true);
});

test('the other rejections stand', async () => {
  const name = `${FULL} (Broadway)`;
  assert.equal((await check(html('off-off-broadway-shows'), name)).valid, false, "the page's own address is another section");
  assert.equal((await check(html(), name, [bway, { ...regional, category: 'broadway' }])).valid, false, 'the longer title is a Broadway show of its own');
  const longer = 'Sweeney Todd Upon a Mattress';
  assert.equal((await check(html('broadway-shows', longer), longer)).valid, false, 'a longer title without a subtitle is another show');
  assert.equal((await check(html(), name, undefined, { valid: false, reason: 'year mismatch' })).valid, false);
});

test('finding the page and re-reading it use the same rule', () => {
  const name = `${FULL} (Broadway)`;
  assert.equal(headFallback(REJECT, name, bway, [bway, regional], html()).valid, true);
  const scraper = readFileSync(new URL('../../scripts/scrape-show-score-audience.js', import.meta.url), 'utf8');
  assert.match(scraper, /headFallback\(pageValidation, extractJsonLdName\(html\), show, showsData\.shows, html\)/);
});
