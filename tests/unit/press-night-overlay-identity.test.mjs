// RULE21 / BRO-9600: static and overlay copies of one article must not manufacture a drop.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { mergeReviews } = require('../../scripts/lib/press-night-overlay-sample');
const record = require('../../scripts/lib/press-night-record');

const named = { outlet: 'The Guardian', critic: 'Brian Logan', date: '2026-12-18',
  url: 'https://www.theguardian.com/stage/2026/dec/18/taylor-mac-holiday-sauce-review' };
const unknown = { ...named, critic: null };
const fresh = () => record.emptyRecord({ showId: 'holiday-sauce', night: '2026-12-18', embargoAt: '2026-12-18T21:00:00Z' });

test('same article with a missing static byline is counted once and survives the overlay expiring', () => {
  const r = fresh();
  record.applySample(r, { at: '2026-12-18T20:30:05.815Z', reviews: mergeReviews([unknown], [named]) });
  record.applySample(r, { at: '2026-12-18T21:00:16.522Z', reviews: mergeReviews([named], []) });
  assert.equal(r.perReview.length, 1);
  assert.equal(r.perReview[0].critic, named.critic);
  assert.equal(r.perReview[0].url, named.url);
  assert.equal(r.perReview[0].firstLiveAt, '2026-12-18T20:30:05.815Z');
  assert.deepEqual(r.dropped, []);
});

test('unknown overlay copy and canonical URL variants do not add another review', () => {
  assert.deepEqual(mergeReviews([named], [{ ...unknown, url: named.url.replace('www.', '') + '/' }]), [named]);
  assert.equal(mergeReviews([{ ...unknown, critic: 'Unknown' }], [named])[0].critic, named.critic);
});

test('distinct articles, missing URLs, different outlets, and named coauthors stay separate', () => {
  for (const extra of [
    { ...unknown, url: named.url + '-another-article' },
    { ...unknown, url: null },
    { ...unknown, outlet: 'Another Outlet' },
    { ...named, critic: 'Another Critic' },
  ]) assert.equal(mergeReviews([named], [extra]).length, 2);
});

test('ambiguous byline matches do not collapse multiple critics sharing an article', () => {
  const other = { ...named, critic: 'Another Critic' };
  assert.equal(mergeReviews([named, other], [unknown]).length, 3);
  assert.equal(mergeReviews([unknown], [named, other]).length, 3);
});

test('genuine removal still fails stability after URL identity is recorded', () => {
  const r = fresh();
  record.applySample(r, { at: '2026-12-18T21:00:00Z', reviews: mergeReviews([named], []) });
  record.applySample(r, { at: '2026-12-18T21:05:00Z', reviews: [] });
  assert.equal(r.dropped.length, 1);
  assert.equal(record.evaluateCheck(r).gates.find(g => g.name === 'stability').status, 'fail');
});

// BRO-9600 gate side: records written before the merge fix (or with no URLs) still hold both rows.
// The unbylined row vanishing while the named row stays live is a relabel when one file proves one article.
const stab = (r) => record.evaluateCheck(r).gates.find(g => g.name === 'stability');
const noUrl = (x) => ({ ...x, url: undefined });
const twoRowNight = (named0 = noUrl(named), unk0 = noUrl(unknown)) => {
  const r = fresh();
  record.applySample(r, { at: '2026-12-18T20:30:05.815Z', reviews: [unk0, named0] });
  record.applySample(r, { at: '2026-12-18T21:00:16.522Z', reviews: [named0] });
  return r;
};
const gfile = (critic) => ({ outletId: 'guardian', critic, includable: true, firstSeenAt: '2026-12-18T19:53:00Z' });

test('unbylined drop with a live named sibling: one file for the outlet proves a relabel, two files do not', () => {
  const r = twoRowNight();
  assert.equal(r.dropped.length, 1);
  assert.equal(stab(r).status, 'fail'); // no proof without the file snapshot
  r.fileState = { files: [gfile('Brian Logan')] };
  assert.equal(stab(r).status, 'pass');
  r.fileState = { files: [gfile('Brian Logan'), gfile('Arifa Akbar')] };
  assert.equal(stab(r).status, 'fail'); // the outlet has two reviews: the unbylined one could be the other
  r.fileState = { files: [gfile('Arifa Akbar')] };
  assert.equal(stab(r).status, 'fail'); // the sole file is not the live named row's
});

test('sole-file proof needs the twin rows to agree on publish date and tier', () => {
  const r = twoRowNight(noUrl(named), { ...noUrl(unknown), date: '2026-11-02' });
  r.fileState = { files: [gfile('Brian Logan')] };
  assert.equal(stab(r).status, 'fail'); // a different (older) article, now gone: a real drop
  const t = twoRowNight(noUrl(named), { ...noUrl(unknown), tier: 3 });
  t.fileState = { files: [gfile('Brian Logan')] };
  assert.equal(stab(t).status, 'fail');
});

test('observedCoverage2h treats the superseded twin as no open drop, like the gate and coverageAt', () => {
  const r = twoRowNight();
  r.fileState = { files: [gfile('Brian Logan')] };
  r.reference = { '2h': { coverage: 1, covered: 1, count: 1, missing: [], fetchedAt: '2026-12-18T22:00:00Z' } };
  const obs = Date.parse('2026-12-18T21:00:00Z');
  assert.notEqual(record.observedCoverage2h(r, obs), null);
  r.fileState = { files: [gfile('Brian Logan'), gfile('Arifa Akbar')] };
  assert.equal(record.observedCoverage2h(r, obs), null);
});

test('unbylined drop: matching URLs prove a relabel without a snapshot, different URLs do not', () => {
  assert.equal(stab(twoRowNight(named, unknown)).status, 'pass');
  const other = twoRowNight(named, { ...unknown, url: named.url + '-another-article' });
  other.fileState = { files: [gfile('Brian Logan')] };
  assert.equal(stab(other).status, 'fail'); // URLs disagree: two articles, the file count does not override
});

test('the named sibling must stay live and must have been live by the drop', () => {
  const r = twoRowNight();
  r.fileState = { files: [gfile('Brian Logan')] };
  record.applySample(r, { at: '2026-12-18T21:05:00Z', reviews: [] }); // named row drops too
  assert.equal(stab(r).status, 'fail');
  const late = fresh();
  late.fileState = { files: [gfile('Brian Logan')] };
  record.applySample(late, { at: '2026-12-18T20:30:00Z', reviews: [noUrl(unknown)] });
  record.applySample(late, { at: '2026-12-18T21:00:00Z', reviews: [] });
  record.applySample(late, { at: '2026-12-18T22:00:00Z', reviews: [noUrl(named)] }); // a gap: readers saw none
  assert.equal(stab(late).status, 'fail');
});

test('a drop records the row URL for later audits', () => {
  const r = fresh();
  record.applySample(r, { at: '2026-12-18T21:00:00Z', reviews: [named] });
  record.applySample(r, { at: '2026-12-18T21:05:00Z', reviews: [] });
  assert.equal(r.dropped[0].url, named.url);
});

test('Holiday Sauce 2026-12-18 record shape (fixture copied from the committed audit record) grades stability pass', () => {
  const row = (outlet, critic, tier, firstLiveAt, liveNow, baseline = true) => ({ key: `${outlet}|${critic || 'unknown'}`.toLowerCase(),
    outlet, critic, tier, publishAt: '2026-12-18', publishPrecision: 'approx', firstLiveAt, prevOkSampleAt: null, baseline, liveNow });
  const r = { ...fresh(), market: 'off-west-end' };
  Object.assign(r.probe, { startedAt: '2026-12-18T20:30:05.815Z', samples: 77, failedSamples: 0, lastOkSampleAt: '2026-12-19T02:55:14.547Z' });
  r.perReview = [
    row('The Guardian', null, 1, '2026-12-18T20:30:05.815Z', false),
    row('The Guardian', 'Brian Logan', 1, '2026-12-18T20:30:05.815Z', true),
    row('Theatre and Tonic', 'Greta', 3, '2026-12-18T21:30:22.641Z', true, false),
  ];
  r.dropped = [{ key: 'the guardian|unknown', outlet: 'The Guardian', critic: null, firstLiveAt: '2026-12-18T20:30:05.815Z', droppedAt: '2026-12-18T21:00:16.522Z', restoredAt: null }];
  r.fileState = { capturedAt: '2026-12-19T03:00:45.934Z', files: [gfile('Brian Logan'), { outletId: 'theatreandtonic', critic: 'Eleanor Bywater', includable: true }] };
  assert.equal(stab(r).status, 'pass');
});
