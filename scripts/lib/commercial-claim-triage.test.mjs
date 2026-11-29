import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { triageRecoupedClaim } = require('./commercial-claim-triage.js');
const { buildShowKeyIndex } = require('./commercial-slug-key.js');

// BRO-8481: a human-locked, not-recouped show must not be re-carded every sweep.
const shows = [{ id: 'indecent-2017', slug: 'indecent-2017', title: 'Indecent', category: 'broadway', openingDate: '2017-04-18', closingDate: '2017-08-06' }];
const ctx = (existing) => ({ showKeyIndex: buildShowKeyIndex(shows), commercialShows: { 'indecent-2017': existing } });
const claim = { recouped: true, recoupedDate: '2017-08', confidence: 'medium', recoupedSource: 'American Theatre: "broke even" https://www.americantheatre.org/2019/03/06/daryl-roth-producing-with-a-purpose/' };

test('human-locked not-recouped show: claim is human-adjudicated', () => {
  const t = triageRecoupedClaim('indecent-2017', claim, ctx({ recouped: false, humanReviewedDesignation: true, notes: 'Source: https://www.americantheatre.org/2019/03/06/daryl-roth-producing-with-a-purpose/' }));
  assert.equal(t.verdict, 'human-adjudicated');
  assert.equal(t.slug, 'indecent-2017');
});

test('high-confidence claim on a locked show still goes to a person', () => {
  const t = triageRecoupedClaim('indecent-2017', { ...claim, confidence: 'high' }, ctx({ recouped: false, humanReviewedDesignation: true, notes: 'https://www.americantheatre.org/2019/03/06/daryl-roth-producing-with-a-purpose/' }));
  assert.equal(t, null);
});

test('unlocked show is not adjudicated', () => {
  const t = triageRecoupedClaim('indecent-2017', claim, ctx({ recouped: false }));
  assert.equal(t, null);
});

test('locked show but claim cites only new sources: still reported to a person', () => {
  const fresh = { ...claim, recoupedSource: 'Variety: recouped https://variety.com/2017/legit/news/indecent-recoups-1234567890/' };
  const t = triageRecoupedClaim('indecent-2017', fresh, ctx({ recouped: false, humanReviewedDesignation: true, notes: 'Source: https://www.americantheatre.org/2019/03/06/daryl-roth-producing-with-a-purpose/' }));
  assert.equal(t, null);
});
