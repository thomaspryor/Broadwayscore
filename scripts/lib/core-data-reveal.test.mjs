import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { reviewsByShow, classifyCoreReveal, coreReviewReveal, NON_BROADWAY_ID_END_RE } = require('./core-data-reveal.js');
const { openingIdsFrom } = require('./deploy-reveal.js');

const row = (showId, url, assignedScore = 80) => ({ showId, url, assignedScore, outletId: 'o', criticName: 'c' });
const doc = (...reviews) => JSON.stringify({ reviews });
const by = (...r) => reviewsByShow(doc(...r));
const OLD = row('hamilton-2015', 'u0');

test('BRO-10386: first reviews of any Broadway show are a reveal', () => {
  assert.deepEqual(classifyCoreReveal(by(OLD), by(OLD, row('new-2026', 'u1')), []), { reveal: true, reason: 'core-first-reviews', showId: 'new-2026' });
});
test('BRO-10386: in the opening window an added, removed or re-scored review is a reveal; elsewhere it is not', () => {
  const a = row('new-2026', 'u1'), b = row('new-2026', 'u2');
  for (const [x, y] of [[[a], [a, b]], [[a, b], [a]], [[a], [row('new-2026', 'u1', 81)]]]) {
    assert.equal(classifyCoreReveal(by(OLD, ...x), by(OLD, ...y), ['new-2026']).reason, 'core-reviews-changed');
    assert.equal(classifyCoreReveal(by(OLD, ...x), by(OLD, ...y), ['other-2026']).reveal, false);
    assert.equal(classifyCoreReveal(by(OLD, ...x), by(OLD, ...y), null).reveal, true, 'unknown window: any change counts');
  }
});
test('BRO-10386: a change no visitor sees is not a reveal', () => {
  const r = classifyCoreReveal(by(OLD), by({ ...OLD, modelAgreement: 'changed', pullQuote: 'changed' }), ['hamilton-2015']);
  assert.equal(r.reveal, false);
});
test('BRO-10386: other markets are skipped by the market segment before the year only', () => {
  for (const id of ['hamlet-west-end-2026', 'x-off-broadway-2026', 'cats-uk-tour-2026', 'x-regional', 'x-tour-2026-2', 'a-christmas-carol-regional-2026-a-noise-within']) assert.ok(NON_BROADWAY_ID_END_RE.test(id), id);
  for (const id of ['london-assurance-1974', 'the-tourist-2026', 'detour-2026', 'hamilton-2015']) assert.ok(!NON_BROADWAY_ID_END_RE.test(id), id);
  const we = row('hamlet-west-end-2026', 'w');
  assert.equal(classifyCoreReveal(by(OLD), by(OLD, we), []).reveal, false);
  const all = (...r) => reviewsByShow(doc(...r), { revealCategories: null });
  assert.equal(classifyCoreReveal(all(OLD), all(OLD, we), []).reveal, true, 'the all-categories switch still works');
});

const status = JSON.stringify({ generatedAt: '2026-12-31T00:00:00Z', shows: [{ id: 'new-2026' }], upcoming: [] });
const refEpochSec = Date.parse('2026-12-31T01:00:00Z') / 1000;
const serve = (blobs) => async (url) => {
  const key = url.includes('/contents/') ? 'status' : url.split('/').pop();
  const text = blobs[key];
  return { ok: text != null, status: text != null ? 200 : 404, text: async () => text };
};
const ask = (blobs, o = {}) => coreReviewReveal({ baseSha: 'b', nowSha: 'n', headSha: 'h', token: 't', openingIdsFrom, refEpochSec, fetchImpl: serve(blobs), ...o });

test('BRO-10386: Opening Night Express case, a new review only in the private data is found', async () => {
  const a = row('new-2026', 'u1');
  assert.equal((await ask({ b: doc(OLD, a), n: doc(OLD, a, row('new-2026', 'u2')), status })).reason, 'core-reviews-changed');
  assert.equal((await ask({ b: doc(OLD, a), n: doc(OLD, row('hamilton-2015', 'u9'), a), status })).reveal, false);
});
test('BRO-10386: same blob is a proven no, anything unknown is null and never a no', async () => {
  assert.equal((await ask({}, { nowSha: 'b', fetchImpl: () => { throw new Error('must not download'); } })).reveal, false);
  for (const [blobs, o] of [[{}, {}], [{ b: doc(OLD), n: '{"reviews":[]}', status }, {}], [{ b: doc(OLD), n: '{', status }, {}], [{}, { baseSha: null }], [{}, { nowSha: null }], [{}, { token: '' }]]) {
    assert.equal((await ask(blobs, o)).reveal, null);
  }
  // an unreadable opening-night list makes every change count
  assert.equal((await ask({ b: doc(OLD), n: doc(OLD, row('hamilton-2015', 'u9')) })).reveal, true);
});
