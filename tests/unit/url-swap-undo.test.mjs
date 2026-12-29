// BRO-9988: a plan may put back the url an automatic swap replaced, but only once the model vote ruled the swapped-in
// article another production. Invented placeholder text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { FIELD_VALUE_CHECKS, applyReviewFieldEdit } = require('../../scripts/lib/review-field-edit.js');
const S = require('../../scripts/lib/live-wrong-production-settlement.js');

const OWN = 'https://www.nydailynews.com/2014/03/10/a-show-theater-review/';
const OTHER_RUN = 'http://www.nydailynews.com/entertainment/theater-arts/a-show-burns-bright-broadway-article-1.2175377';
const swapped = (over = {}) => {
  const d = {
    showId: 'a-show-off-broadway-2014', outletId: 'nydailynews', outlet: 'New York Daily News', criticName: 'A Critic', url: OTHER_RUN, urlUpdatedFrom: OWN,
    fullText: 'The Broadway transfer keeps the bite of the original and adds a bigger set. '.repeat(20), contentVerification: { wrongProduction: true, confidence: 'low' }, ...over,
  };
  return S.applyPlan(d, S.planRow(d, { tally: { outcome: 'decided', verdict: 'other_production', counts: { other_production: 3 }, answered: 3 } }));
};
const refused = /not provably wrong/;

test('the swapped-out url goes back once the vote ruled the new one another production', () => {
  const d = swapped();
  assert.equal(FIELD_VALUE_CHECKS.url(OWN, d), null);
  const r = applyReviewFieldEdit(d, { field: 'url', oldValue: OTHER_RUN, newValue: OWN }, { fixId: 't', at: '2026-12-29T00:00:00Z' }, {});
  assert.equal(r.ok, true, r.error);
  assert.equal(r.record.url, OWN);
  assert.equal(r.record.needsRefetch, true);
});

test('nothing else is let through: another url, no ruling, or a ruling about other text', () => {
  assert.match(FIELD_VALUE_CHECKS.url('https://www.nydailynews.com/2016/01/01/another-theater-review/', swapped()), refused);
  const unruled = swapped();
  delete unruled[S.STAMP];
  assert.match(FIELD_VALUE_CHECKS.url(OWN, unruled), refused);
  assert.match(FIELD_VALUE_CHECKS.url(OWN, { ...swapped(), fullText: 'A page fetched since the vote. '.repeat(30) }), refused);
  assert.match(FIELD_VALUE_CHECKS.url(OWN, { ...swapped(), wrongProduction: false }), refused);
  assert.match(FIELD_VALUE_CHECKS.url(OWN, { ...swapped(), urlUpdatedFrom: undefined, urlCorrectedFrom: OWN }), refused, 'a url a plan replaced as wrong');
});
