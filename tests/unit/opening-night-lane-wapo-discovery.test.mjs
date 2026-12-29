import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const d = require('../../scripts/lib/opening-night-lane/discovery');
const show = { id: 'cult-of-love-test', title: 'Cult of Love', category: 'broadway' };
process.on('exit', require('../../scripts/lib/shows-json-fixture').useShowsFixture([show]));
const index = 'https://www.washingtonpost.com/entertainment/theater/';
const article = 'https://www.washingtonpost.com/entertainment/theater/2026/12/02/cult-love-round-house-theatre-is-gift-that-keeps-giving/';
// Two links from the Washington Post theater index, captured 2026-12-29. The date is supplied by the article page.
const recorded = `<main><a href="${article}" class="wpds-c-cQtMqw wpds-c-cQtMqw-cCvByH-as-a">Review</a><a href="${article}"><h3>‘Cult of Love’ at Round House Theatre is the gift that keeps on giving</h3></a></main>`;
async function discover(night) {
  const outlets = d.defaultLaneSectionIndexes(show).filter((x) => x.outletId === 'washpost');
  return d.runDiscoveryPass({ show, night, now: Date.parse('2026-12-02T20:00:00Z'), startedAt: Date.parse('2026-12-02T19:00:00Z'),
    adapters: [d.sectionIndexAdapter({ outlets })],
    fetchText: async (url) => url === index ? recorded : '<meta property="article:published_time" content="2026-12-02T11:00:00.000Z"/>',
  });
}
test('Washington Post theater index discovers a dated review', async () => {
  const result = await discover('2026-12-02');
  assert.deepEqual(result.admitted.map((r) => r.key), [d.canonicalUrl(article)]);
});
test('the Washington Post index does not bypass the opening-night date window', async () => {
  const result = await discover('2026-11-25');
  assert.equal(result.admitted.length, 0);
  assert.ok(result.rejected.some((r) => r.reason === 'outside-night-window'));
});
