import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hintsOf, matchCatalogShow } from '../../src/lib/import-match.ts';

// BRO-9879: the website import's matcher, on the shapes a real import produced.
const s = (id, title, od, cd, extra = {}) => ({ id, title, od, cd, status: cd && cd < '2026' ? 'closed' : 'open', ...extra });
const SHOWS = [
  s('guys-2009', 'Guys and Dolls', '2009-03-01', '2009-06-14', { venue: 'Nederlander Theatre' }),
  s('guys-bridge', 'Guys and Dolls', '2023-03-14', '2025-01-04', { venue: 'Bridge Theatre', category: 'off-west-end' }),
  s('sweeney-regional', 'Sweeney Todd: The Demon Barber of Fleet Street', '2023-05-01', undefined, { dy: true, category: 'us-regional' }),
  s('sweeney-2023', 'Sweeney Todd', '2023-03-26', '2024-05-05', { venue: 'Lunt-Fontanne Theatre' }),
  s('salesman-2012', 'Death of a Salesman', '2012-03-15', '2012-06-02'),
  s('salesman-2022', 'Death of a Salesman', '2022-10-09', '2023-01-15'),
];
const fuzzy = hits => ({ search: () => hits.map(id => ({ item: SHOWS.find(x => x.id === id), score: 0.1 })) });
const match = (name, hints, venue, hits = []) => matchCatalogShow(SHOWS, fuzzy(hits), name, venue, hints);

test('Guys & Dolls with no date, below a 2024 row, is the London run', () => {
  assert.equal(match('Guys & Dolls', { notAfter: '2024-09-27' }).match.id, 'guys-bridge');
});

test('a venue settles it even with no date', () => {
  assert.equal(match('Guys & Dolls', {}, 'The Bridge Theatre').match.id, 'guys-bridge');
});

test('a row seen before any run began is held back, not imported', () => {
  assert.ok(match('Sweeney Todd', { notAfter: '2001-01-01' }).score < 0.7);
});

test('the printed market reaches past a regional row with the exact long title', () => {
  assert.equal(match('Sweeney Todd: The Demon Barber of Fleet Street', { market: 'broadway' }).match.id, 'sweeney-2023');
});

test('a misspelled title still uses the printed year', () => {
  assert.equal(match('Deth of a Salesman', { market: 'broadway', year: 2022 }, undefined, ['salesman-2012']).match.id, 'salesman-2022');
});

test('want-to-see rows ignore their place in the list', () => {
  const base = { date: null, notAfter: '2020-01-01', market: null, productionYear: null };
  assert.deepEqual([hintsOf({ ...base, kind: 'watchlist' }).notAfter, hintsOf({ ...base, kind: 'diary' }).notAfter], [null, '2020-01-01']);
});

test('the import screen uses this matcher for both kinds of row', () => {
  const src = readFileSync(new URL('../../src/app/my-shows/ImportShows.tsx', import.meta.url), 'utf8');
  assert.equal(src.match(/matchCatalogShow\(showsRef\.current, fuseRef\.current, raw\.title, raw\.venue \|\| undefined, hintsOf\(raw\)\)/g)?.length, 2);
});

test('an old run with no recorded end does not claim a later visit elsewhere (BRO-10189)', () => {
  // A reader saw the 2025 San Francisco staging; two 2024 London rows had no closing date.
  const rows = [
    s('kims-park-2024', "Kim's Convenience", '2024-01-12', undefined, { dy: true, status: 'closed', venue: 'Park Theatre' }),
    s('kims-riverside-2024', "Kim's Convenience", '2024-09-05', undefined, { dy: true, status: 'closed', venue: 'Riverside Studios' }),
    s('sleep-no-more', 'Sleep No More', '2011-04-13', undefined, { dy: true, status: 'closed', venue: 'McKittrick Hotel' }),
  ];
  const at = (name, venue, dateSeen) => matchCatalogShow(rows, { search: () => [] }, name, venue, { dateSeen });
  assert.ok(at("Kim's Convenience", undefined, '2025-09-27').score < 0.7);
  assert.ok(at("Kim's Convenience", 'Toni Rembe Theater', '2025-09-27').score < 0.7);
  assert.equal(at("Kim's Convenience", 'Riverside Studios', '2025-09-27').score, 1);
  assert.equal(at('Sleep No More', undefined, '2019-03-02').score, 1, 'the only run of its title may have been a long one');
  rows.push(s('kinky-tour', 'Kinky Boots', '2025-11-19', undefined, { dy: true, status: 'open', category: 'tour', venue: 'North American Tour' }));
  assert.ok(at('Kinky Boots', 'Orpheum Theatre', '2026-12-20').score > 0.7, 'a tour still out after a year');
});
