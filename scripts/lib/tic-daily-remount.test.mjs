import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { runDaily, pickRemountChecks, priorSeasonUrls } = require('./tic-daily');

// BRO-9615: Jacob Marley's Christmas Carol (TIC 12759) and the Oil Lamp It's a Wonderful Life (TIC 11488)
// kept filing 2026 reviews under their 2025 rows.
const HOST = 'https://www.theatreinchicago.com';
const rowFor = (id, tic, opening) => ({ id, title: 'Show', openingDate: opening, closingDate: '2025-12-21', evidenceUrls: [`${HOST}/show/${tic}/`] });

test('a remount that is not ready yet is looked at again within days, not in 45', async () => {
  const prior = rowFor('show-regional-2025', 12759, '2025-12-05');
  const listing = [{ id: 12759, reviewCount: 2 }];
  const page = { id: 12759, venue: 'Lifeline Theatre', closingDate: '2026-12-20', reviews: [{ outlet: 'A', url: 'a' }, { outlet: 'B', url: 'b' }] };
  const io = { page: async () => page, dates: async () => assert.fail('under-3 outlets stops first'), knownUrls: () => new Set() };
  const { seen } = await runDaily({ listing, shows: [prior], seen: { 12759: { reason: 'added', listed: 2 } }, today: '2026-12-11', io });
  assert.equal(seen[12759].remountRetry, true);
  assert.equal(pickRemountChecks(listing, [prior], seen, '2026-12-13').length, 0);
  assert.equal(pickRemountChecks(listing, [prior], seen, '2026-12-14').length, 1);
});

test('a final verdict keeps the long cooldown and clears an old retry flag', async () => {
  const prior = rowFor('show-regional-2025', 12759, '2025-12-05');
  const listing = [{ id: 12759, reviewCount: 3 }];
  const io = { page: async () => ({ id: 12759, venue: 'Lifeline Theatre', closingDate: '2025-12-21', reviews: [] }) };
  const { seen } = await runDaily({ listing, shows: [prior], seen: { 12759: { reason: 'added', listed: 3, remountRetry: true, remountCheckedOn: '2026-12-01' } }, today: '2026-12-11', io });
  assert.equal(seen[12759].remountRetry, undefined);
  assert.equal(pickRemountChecks(listing, [prior], seen, '2026-12-20').length, 0);
});

test('next season links already filed under the old row do not count as the old season', () => {
  const prior = rowFor('show-regional-2025', 11488, '2025-11-23');
  const urls = priorSeasonUrls([
    { showId: prior.id, url: 'old', publishDate: '2025-11-23' },
    { showId: prior.id, url: 'new', publishDate: 'November 23, 2026' },
    { showId: prior.id, url: 'undated' },
    { showId: 'other', url: 'x', publishDate: '2025-11-23' },
  ], prior);
  assert.deepEqual([...urls].sort(), ['old', 'undated']);
});

test("a long run's late reviews with no break in coverage stay part of the run", () => {
  const prior = rowFor('show-regional-2024', 1, '2024-07-21');
  const rows = ['2024-07-21', '2024-12-01', '2025-04-01', '2025-08-01'].map((d) => ({ showId: prior.id, url: d, publishDate: d }));
  assert.equal(priorSeasonUrls(rows, prior).size, 4);
});

test('unreadable dates retry soon only when the links are new', async () => {
  const prior = rowFor('show-regional-2025', 9, '2025-12-05');
  const listing = [{ id: 9, reviewCount: 3 }];
  const reviews = ['A', 'B', 'C'].map((o) => ({ outlet: o, url: o }));
  const run = async (known) => (await runDaily({
    listing, shows: [prior], seen: { 9: { reason: 'added', listed: 3 } }, today: '2026-12-11',
    io: { page: async () => ({ id: 9, venue: 'Lifeline Theatre', closingDate: '2026-12-20', reviews }), dates: async () => null, knownUrls: () => new Set(known) },
  })).seen[9].remountRetry;
  assert.equal(await run([]), true);
  assert.equal(await run(['A', 'B', 'C']), undefined);
});
