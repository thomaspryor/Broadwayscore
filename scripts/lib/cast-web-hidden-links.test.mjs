// BRO-10236: a cast search whose links the provider hid (or that never ran) must not stamp the show
// as "checked, no cast". 9 of 9 results for Heated Rivalry were hidden on 2026-12-28 and it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { processShow, searchCast } = require('../backfill-cast-web.js');
const { shouldTombstone } = require('./cast-tombstone.js');

const show = { id: 'seven-guitars-off-broadway-2026', title: 'Seven Guitars', category: 'off-broadway', venue: 'Signature', openingDate: '2026-11-12' };
const run = (serp) => processShow(show, [show], { searchCast: (s, all) => searchCast(s, all, { serp }), sleep: async () => {}, fetchPageText: async () => 'x', extractCastWithLLM: async () => [] });
const hide = (rows, results = []) => async (q, o) => { o?.hiddenRows?.push(...rows); return results; };

test('the cast search asks for hidden links to be opened', async () => {
  let opts;
  await searchCast(show, [show], { serp: async (q, o) => { opts = o; return []; } });
  assert.equal(opts.resolveOpaque, true);
});

test('hidden results about the show: retry, never a stamp', async () => {
  const r = await run(hide([{ title: 'Seven Guitars cast announced', snippet: '', displayed_link: 'playbill.com › article' }]));
  assert.equal(shouldTombstone(r), false);
});

test('one readable but unusable page beside a hidden one: retry, never a stamp', async () => {
  const r = await run(hide([{ title: 'Seven Guitars full cast', snippet: '', displayed_link: 'playbill.com' }], [{ url: 'https://parterre.com/seven-guitars', title: 'Seven Guitars Off-Broadway cast 2026' }]));
  assert.equal(shouldTombstone(r), false);
});

test('every provider down: retry, never a stamp', async () => {
  assert.equal(shouldTombstone(await run(async () => null)), false);
});

test('a readable search with nothing hidden, or only unrelated rows hidden, still stamps', async () => {
  assert.equal(shouldTombstone(await run(hide([]))), true);
  assert.equal(shouldTombstone(await run(hide([{ title: 'Guitar shop hours', snippet: '', displayed_link: 'shop.com' }]))), true);
});

test('a slower gap spaces the GETs, never under the 3s floor, and still opens three links per search', async () => {
  const o = require('./serp-opaque-resolve.js');
  assert.equal(o.gapMs({}), o.GAP_MS);
  assert.equal(o.gapMs({ SERP_OPAQUE_RESOLVE_GAP_MS: '10' }), o.GAP_MS);
  o.resetOpaqueResolveState();
  let t = 1e6; const at = [];
  const deps = {
    env: { SERP_OPAQUE_RESOLVE_GAP_MS: '12000' }, now: () => t, sleep: async (ms) => { t += ms; },
    fetchImpl: async () => { at.push(t); return { status: 302, headers: { get: () => `https://playbill.com/article/${at.length}` } }; },
  };
  const rows = [1, 2, 3].map((n) => ({ url: `https://www.google.com/url?url=CAES${n}${'x'.repeat(40)}&sa=U`, title: 'Seven Guitars cast' }));
  const r = await o.resolveOpaqueResults(rows, '"Seven Guitars" cast', deps);
  o.resetOpaqueResolveState();
  assert.equal(r.resolved, 3);
  assert.deepEqual([at[1] - at[0], at[2] - at[1]], [12000, 12000]);
});

test('three links opened and read: the unopened long tail does not block the stamp', async () => {
  const opened = [1, 2, 3].map((n) => ({ url: `https://shop.com/${n}`, title: 'Guitar shop', tokenResolved: true }));
  const more = [{ title: 'Seven Guitars tickets', snippet: '', displayed_link: 'x.com' }];
  assert.equal(shouldTombstone(await run(hide(more, opened))), true);
  assert.equal(shouldTombstone(await run(hide(more, opened.slice(1)))), false);
});

test('a headline that drops the subtitle still counts as about the show', async () => {
  const hr = { ...show, title: 'Heated Rivalry: The Unauthorized Musical Parody' };
  const r = await searchCast(hr, [hr], { serp: hide([{ title: 'New stars join Heated Rivalry parody', snippet: '', displayed_link: 'theatermania.com' }]) });
  assert.equal(r.hiddenRelevant, 1);
});
