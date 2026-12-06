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

test('reviewed later announcement is archived, but earlier or uncertain dates remain for review', () => {
  const show = { id: 'moulin-rouge-2019', slug: 'moulin-rouge', category: 'broadway', openingDate: '2019-07-25' };
  const context = { showKeyIndex: buildShowKeyIndex([show]), commercialShows: { 'moulin-rouge': { recouped: true, recoupedDate: '2022-11', recoupedSource: 'Broadway News: "recouped its investment in November 2022"' } }, archive: { shows: { 'moulin-rouge': { pendingKey: show.id, archivedReason: 'reviewed-duplicate', rejectedSources: ['https://deadline.com/article'] } } } };
  const entry = { slug: show.slug, recouped: true, recoupedDate: '2023-07', recoupedSource: 'https://deadline.com/article' };
  assert.equal(triageRecoupedClaim(show.id, entry, context)?.verdict, 'reviewed-duplicate');
  for (const date of ['2022-10', '2022', 'invalid']) assert.equal(triageRecoupedClaim(show.id, { ...entry, recoupedDate: date }, context), null);
  assert.equal(triageRecoupedClaim(show.id, entry, { ...context, archive: { shows: {} } }), null);
  assert.equal(triageRecoupedClaim(show.id, { ...entry, recoupedSource: 'https://example.com/new-evidence' }, context), null);
  assert.equal(triageRecoupedClaim(show.id, entry, { ...context, commercialShows: { [show.slug]: { ...context.commercialShows[show.slug], recoupedSource: 'Broadway News' } } }), null);
  const prose = { ...entry, recoupedSource: 'Reviewed article without a link in the prose', sources: [{ url: 'https://deadline.com/article' }] };
  const proseContext = { ...context, archive: { shows: { [show.slug]: { ...context.archive.shows[show.slug], recoupedSource: prose.recoupedSource, sources: prose.sources } } } };
  assert.equal(triageRecoupedClaim(show.id, prose, proseContext)?.verdict, 'reviewed-duplicate');
  assert.equal(triageRecoupedClaim(show.id, { ...prose, sources: [...prose.sources, { url: 'https://example.com/new-evidence' }] }, proseContext), null);
});
