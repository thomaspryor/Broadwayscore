// BRO-4919 class guard: a review whose url stages the show at Braboeuf Manor, Guildford
// (Guildford Shakespeare Co's outdoor double bill) must read as "staged elsewhere" for a
// London show at another house. Three such reviews landed on the Shakespeare's Globe Much Ado
// and Love's Labour's Lost pages in 2026 and no url-place rule recognised the house or the town.
// Fixtures are urls and show rows only (no review text).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { urlStagedElsewhere } = require('../../scripts/lib/census-other-place.js');

const GLOBE_LLL = { id: 'loves-labours-lost-globe-off-west-end-2026', title: "Love's Labour's Lost", venue: 'Globe Theatre', category: 'off-west-end' };
const GLOBE_MUCH_ADO = { id: 'much-ado-about-nothing-globe-off-west-end-2026', title: 'Much Ado About Nothing', venue: 'Globe Theatre', category: 'off-west-end' };

const BRABOEUF_URLS = [
  ['https://www.theguardian.com/stage/2026/jul/12/loves-labours-lost-much-ado-about-nothing-review-braboeuf-manor-guildford', 'braboeuf-manor'],
  ['https://theatreandartreviews.com/2026/07/12/loves-labours-lost-braboeuf-manor/', 'braboeuf-manor'],
  ['https://www.whatsonstage.com/news/loves-labours-lost-and-much-ado-about-nothing-at-braboeuf-manor-review_1727216/', 'braboeuf-manor'],
];

test('Braboeuf Manor urls read as staged elsewhere on the Globe pages', () => {
  for (const show of [GLOBE_LLL, GLOBE_MUCH_ADO]) {
    for (const [url, place] of BRABOEUF_URLS) {
      assert.equal(urlStagedElsewhere(url, show, 'london'), place, `${show.id} <- ${url}`);
    }
  }
});

test('a Guildford-only url slug reads as staged elsewhere', () => {
  const url = 'https://www.example.co.uk/reviews/much-ado-about-nothing-review-guildford/';
  assert.equal(urlStagedElsewhere(url, GLOBE_MUCH_ADO, 'london'), 'guildford');
});

test('the Globe production\'s own reviews stay unflagged', () => {
  for (const url of [
    'https://www.whatsonstage.com/news/much-ado-about-nothing-at-shakespeares-globe-review_1725693/',
    'https://www.theguardian.com/stage/2026/jul/30/loves-labours-lost-review-shakespeares-globe-london',
    'https://www.thestage.co.uk/reviews/loves-labours-lost-review-2026-indiana-lown-collins-shakespeares-globe',
  ]) {
    assert.equal(urlStagedElsewhere(url, GLOBE_LLL, 'london'), null, url);
  }
});
