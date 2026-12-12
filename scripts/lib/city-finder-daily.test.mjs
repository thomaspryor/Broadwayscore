// LIVE-DATA-LANE: reads data/outlet-registry.json (untracked core data); runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { planPickup, matchShow } = createRequire(import.meta.url)('./city-finder-daily.js');

const shows = [{ id: 'cyrano-regional-2026', title: 'Cyrano', venue: 'The Old Globe, San Diego, CA', city: 'san-diego-ca' },
  { id: 'cyrano-chicago', title: 'Cyrano', venue: 'The Old Globe, Chicago, IL', city: 'chicago-il' }];
const reviews = [{ showId: 'cyrano-regional-2026', url: 'https://www.example.com/a/' }];
const staged = { productions: [
  { title: 'Cyrano', theatre: 'The Old Globe', start: '2026-07-23', reviews: [
    { url: 'http://example.com/a', outletId: 'x' }, { url: 'https://example.com/b?utm=1', outletId: 'y' },
    { url: 'https://example.com/b', outletId: 'y' }, { url: 'https://example.com/c', outletId: '' } ] },
  { title: 'Brand New', theatre: 'Moxie Theatre', start: '2026-11-01', reviews: [{}, {}, {}] },
  { title: 'Too Few', theatre: 'Moxie Theatre', start: '2026-11-01', reviews: [{}] },
] };

test('only unseen, de-duplicated URLs with an outlet id are planned, for the hub show only', () => {
  const r = planPickup({ staged, shows, reviews, hubSlug: 'san-diego-ca' });
  assert.deepEqual(r.ingest, { 'cyrano-regional-2026': [{ url: 'https://example.com/b?utm=1', outlet: 'y' }] });
});
test('productions with no show become candidates only at the minimum', () => {
  const r = planPickup({ staged, shows, reviews, hubSlug: 'san-diego-ca' });
  assert.deepEqual(r.candidates.map((c) => c.title), ['Brand New']);
});
test('URLs dispatched on an earlier run are not planned again', () => {
  const r = planPickup({ staged, shows, reviews, hubSlug: 'san-diego-ca', dispatched: ['https://www.example.com/b/'] });
  assert.deepEqual(r.ingest, {});
});
test('the outlet id sent to ingest is mapped to the registry id', () => {
  const r = planPickup({ staged, shows, reviews, hubSlug: 'san-diego-ca', outletId: (id) => `reg-${id}` });
  assert.equal(r.ingest['cyrano-regional-2026'][0].outlet, 'reg-y');
});
test('every finder outlet maps to an id in the outlet registry', async () => {
  const fs = await import('node:fs');
  const { FINDERS, registryId } = createRequire(import.meta.url)('./city-finder-config.js');
  const reg = JSON.parse(fs.readFileSync(new URL('../../data/outlet-registry.json', import.meta.url), 'utf8'));
  const o = reg.outlets || reg;
  const ids = new Set(Array.isArray(o) ? o.map((x) => x.id) : Object.keys(o));
  const bad = [];
  for (const f of Object.values(FINDERS)) for (const out of f.outlets) if (!ids.has(registryId(out.id))) bad.push(`${f.key}:${out.id}`);
  assert.deepEqual(bad, []);
});

test('matchShow falls back to a title that is unique in the hub when the venue name differs', () => {
  const shows = [{ id: 'a', title: 'Two Strangers', venue: "A.R.T.'s Loeb Drama Center" }, { id: 'b', title: 'Annie', venue: 'X' }, { id: 'c', title: 'Annie', venue: 'Y' }];
  assert.equal(matchShow({ title: 'Two Strangers', theatre: 'American Repertory Theater' }, shows).id, 'a');
  assert.equal(matchShow({ title: 'Annie', theatre: 'Z' }, shows), null);
});

test('BRO-8402: matchShow finds an ArtsEmerson show filed under its house when the title is not unique', () => {
  const shows = [{ id: 'ae', title: 'Hamlet', venue: 'Emerson Cutler Majestic Theatre, Boston, MA' }, { id: 'h', title: 'Hamlet', venue: 'Huntington Theatre, Boston, MA' }];
  assert.equal(matchShow({ title: 'Hamlet', theatre: 'ArtsEmerson' }, shows)?.id, 'ae');
  assert.equal(matchShow({ title: 'Hamlet', theatre: 'Huntington Theatre' }, shows)?.id, 'h');
});
