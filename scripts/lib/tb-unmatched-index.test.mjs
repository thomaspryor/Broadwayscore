import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const t = require('./tb-unmatched-index.js');
const census = require('./outlet-census.js');

const entries = [
  { url: 'https://www.talkinbroadway.com/page/ob/A.html', title: 'A', date: '2026-12-01', section: 'ob', rank: 0 },
  { url: 'https://www.talkinbroadway.com/page/world/B.html', title: 'B', section: 'world', rank: 3 },
  { url: 'https://www.talkinbroadway.com/page/world/C.html', title: 'C', section: 'world', rank: 200 },
  { url: 'https://www.talkinbroadway.com/page/ob/D.html', title: 'D', date: '2026-12-02', section: 'ob', rank: 1 },
];
const skipped = [
  { url: entries[0].url, title: 'A', why: 'no-tracked-show' }, { url: entries[1].url + '/', title: 'B', why: 'no-tracked-show' },
  { url: entries[2].url, title: 'C', why: 'no-tracked-show' }, { url: entries[3].url, title: 'D', why: 'held' },
];
test('join by url keeps dated entries only; drops other reasons and undated Broadway links', () => {
  const r = t.unmatchedFromPlan(entries, skipped);
  assert.deepEqual(r.map((x) => x.title), ['A']);
  assert.equal(r[0].date, '2026-12-01');
});
test('date-outside-run entries (a revival of a tracked title) are kept too', () => {
  const sk = [{ url: entries[3].url, title: 'D', why: 'date-outside-run' }];
  assert.deepEqual(t.unmatchedFromPlan(entries, sk).map((x) => x.title), ['D']);
});
test('cap keeps the newest entries', () => {
  const doc = t.mergeWindow(null, [
    { url: 'https://x/1.html', title: '1', date: '2026-12-01', section: 'ob' }, { url: 'https://x/2.html', title: '2', date: '2026-12-05', section: 'ob' }, { url: 'https://x/3.html', title: '3', date: '2026-12-03', section: 'ob' },
  ], { now: new Date('2026-12-20'), maxEntries: 2 });
  assert.deepEqual(doc.entries.map((e) => e.title), ['2', '3']);
});
test('merge keeps firstSeen and dedupes', () => {
  const d1 = t.mergeWindow(null, t.unmatchedFromPlan(entries, skipped), { now: new Date('2026-12-10') });
  const d2 = t.mergeWindow(d1, t.unmatchedFromPlan(entries, skipped), { now: new Date('2026-12-20') });
  assert.equal(d2.entries.length, 1);
  assert.equal(d2.entries[0].firstSeen, '2026-12-10');
});
test('window and cap prune; rewrite is byte-identical', () => {
  const old = { entries: [{ url: 'https://x/o.html', title: 'O', date: '2025-01-01', section: 'ob', firstSeen: '2025-01-02' }] };
  const d = t.mergeWindow(old, t.unmatchedFromPlan(entries, skipped), { now: new Date('2026-12-20') });
  assert.equal(d.entries.some((e) => e.title === 'O'), false);
  assert.equal(t.mergeWindow(d, [], { now: new Date('2026-12-20'), maxEntries: 1 }).entries.length, 1);
  assert.equal(JSON.stringify(t.mergeWindow(d, [], { now: new Date('2026-12-20') })), JSON.stringify(d));
});
test('census items feed bucketItem: nycFocused titles become catalog gaps', () => {
  const ctx = { shows: [], nycIds: new Set(), corpus: census.buildCorpusIndex([]), outletShowUrls: census.buildOutletShowIndex([]), nycVenues: census.nycVenuePhrases([]) };
  const d = t.mergeWindow(null, t.unmatchedFromPlan(entries, skipped), { now: new Date('2026-12-20') });
  const items = t.toCensusItems(d);
  assert.equal(items.length, 1);
  for (const it of items) assert.equal(census.bucketItem({ ...it, outletId: 'talkinbroadway-unmatched', sourceSaysReview: true, nycFocused: true }, ctx).bucket, 'catalog-gap');
});
test('planWrite: a run with no list page read writes nothing and counts dropped undated links', () => {
  const none = t.planWrite(null, entries, skipped, 0);
  assert.equal(none.doc, null);
  const ok = t.planWrite(null, entries, skipped, 2, { now: new Date('2026-12-20') });
  assert.equal(ok.doc.entries.length, 1); assert.equal(ok.undated, 2);
});
test('enumerateFromFile: missing, bad and empty files are incomplete; a stale file is only noted', () => {
  const bad = (f) => { const e = new Error('nope'); e.code = 'ENOENT'; throw e; };
  assert.equal(census.isIncompleteEnumeration(t.enumerateFromFile('x.json', bad).notes), true);
  assert.equal(census.isIncompleteEnumeration(t.enumerateFromFile('x.json', () => '{"entries":[]}').notes), true);
  assert.equal(census.isIncompleteEnumeration(t.enumerateFromFile('x.json', () => 'not json').notes), true);
  const doc = JSON.stringify({ entries: [{ url: 'u', title: 'T', date: '2026-01-01', firstSeen: '2026-01-02' }] });
  const stale = t.enumerateFromFile('x.json', () => doc, { now: new Date('2026-12-20') });
  assert.equal(stale.items.length, 1); assert.match(stale.notes[0], /may have stalled/); assert.equal(census.isIncompleteEnumeration(stale.notes), false);
  assert.deepEqual(t.enumerateFromFile('x.json', () => doc, { now: new Date('2026-01-10') }).notes, []);
});
test('source wired: committed-file kind, separate id, collector and workflow call it', async () => {
  const fs = await import('node:fs');
  const { SOURCES } = require('./outlet-census-sources.js');
  assert.equal(SOURCES['talkinbroadway-unmatched'].kind, 'committed-file');
  assert.equal(SOURCES.talkinbroadway.kind, 'unreadable');
  assert.match(fs.readFileSync(new URL('../outlet-census.js', import.meta.url), 'utf8'), /committed-file/);
  assert.match(fs.readFileSync(new URL('../collect-talkinbroadway-index.js', import.meta.url), 'utf8'), /recordUnmatched\(entries, skipped, listPagesRead\)/);
  assert.match(fs.readFileSync(new URL('../../.github/workflows/collect-talkinbroadway-index.yml', import.meta.url), 'utf8'), /git add data\/audit\/tb-unmatched-index\.json/);
});
