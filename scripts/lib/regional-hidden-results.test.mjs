// Results the search provider returns without a working link (BRO-10446). Rows are real ones from 2026-12-31 and 2027-01-01.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { addHiddenResults, MAX_FOLLOW_UPS } = require('./regional-hidden-results.js');
const { findMovedLink, fetchPageOrMoved } = require('./moved-link.js');
const TALE = { id: 'the-winters-tale-regional-2026', title: "The Winter's Tale", market: 'regional', venue: 'Chicago Shakespeare Theater, Chicago, IL' };
const BROKEN = 'https://thirdcoastreview.com/2026/10/21/review-chicago-shakes-the-winters-tale';
const REAL = 'https://thirdcoastreview.com/stages/2026/10/21/review-chicago-shakes-the-winters-tale';
const answer = (url, ok = true) => async () => ({ ok, url });

test('a rebuilt link is opened at the address the site moved it to', async () => {
  assert.equal(await findMovedLink(BROKEN, { fetchImpl: answer(REAL) }), REAL);
  assert.equal(await findMovedLink(BROKEN, { fetchImpl: answer(BROKEN, false) }), null);
  // A dead address sent home, to a section or to another site has not found the article.
  for (const to of ['https://thirdcoastreview.com/', 'https://thirdcoastreview.com/stages/', 'https://parked.test/review-chicago-shakes-the-winters-tale']) {
    assert.equal(await findMovedLink(BROKEN, { fetchImpl: answer(to) }), null, to);
  }
});

test('a page that did not load is read once more where the site keeps it; otherwise the first error stands', async () => {
  const read = async (u) => { if (u !== REAL) throw new Error('first'); return 'page'; };
  assert.deepEqual(await fetchPageOrMoved(BROKEN, read, { find: async () => REAL }), { page: 'page', url: REAL });
  await assert.rejects(fetchPageOrMoved(BROKEN, read, { find: async () => null }), /first/);
  await assert.rejects(fetchPageOrMoved(BROKEN, read, { find: async () => `${REAL}/gone` }), /first/);
  // A trailing slash or www is the same page: a failed (paid) read is not repeated.
  let reads = 0;
  const fails = async () => { reads++; throw new Error('first'); };
  await assert.rejects(fetchPageOrMoved(BROKEN, fails, { find: async () => `${BROKEN.replace('//', '//www.')}/` }), /first/);
  assert.equal(reads, 1);
  assert.deepEqual(await fetchPageOrMoved(REAL, read, { find: async () => assert.fail('not asked when it loads') }), { page: 'page', url: REAL });
});

test('a hidden result is looked up by its headline; social posts, held sites and other shows are not', async () => {
  const hidden = [
    { title: "Review: 'The Winter's Tale' at Chicago Shakes - Third Coast Review", snippet: '', displayed_link: 'https://thirdcoastreview.com › stages' },
    { title: "The Winter's Tale review", snippet: '', displayed_link: 'https://www.facebook.com › posts' },
    { title: "Review: The Winter's Tale", snippet: '', displayed_link: 'https://chicagoreader.com › theater' },
    { title: 'Review: Hamlet in the park', snippet: '', displayed_link: 'https://newcitystage.com › reviews' },
  ];
  const asked = [];
  const r = await addHiddenResults(TALE, [], hidden, {
    isOutlet: () => true, knownUrls: ['https://chicagoreader.com/theater/x'],
    search: async (q) => { asked.push(q); return [{ title: hidden[0].title, url: REAL }]; },
  });
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^site:thirdcoastreview\.com /);
  assert.deepEqual(r.results.map((x) => x.url), [REAL]);
});

test('a rebuilt link that opens nothing is looked up, and kept for the page reader when that finds nothing', async () => {
  const row = { title: "Review: The Winter's Tale at Chicago Shakes", url: BROKEN, urlReconstructed: true };
  const deps = { isOutlet: () => true, openLink: async () => null };
  assert.deepEqual((await addHiddenResults(TALE, [row], [], { ...deps, search: async () => [{ title: row.title, url: REAL }] })).results.map((x) => x.url), [REAL]);
  assert.deepEqual((await addHiddenResults(TALE, [row], [], { ...deps, search: async () => null })).results, [row]);
  // Kept too when another page of the same site is already in hand.
  assert.deepEqual((await addHiddenResults(TALE, [row], [], { ...deps, knownUrls: ['https://thirdcoastreview.com/about'], search: async () => assert.fail('held site') })).results, [row]);
});

test('follow-up searches are capped and stop when the run is out of time', async () => {
  const hidden = Array.from({ length: 9 }, (_, i) => ({ title: `Review: The Winter's Tale number ${i}`, snippet: '', displayed_link: `https://site${i}.com › x` }));
  let n = 0;
  const deps = { isOutlet: () => true, search: async () => { n++; return []; } };
  await addHiddenResults(TALE, [], hidden, deps);
  assert.equal(n, MAX_FOLLOW_UPS);
  await addHiddenResults(TALE, [], hidden, { ...deps, budget: { exceeded: () => true } });
  assert.equal(n, MAX_FOLLOW_UPS);
});
