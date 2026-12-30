/**
 * Shows marked as seen with no stars (seen_unrated) in Stats (BRO-10294).
 *
 * They used to reach only the Seen tab, so the season and Tony checklists
 * listed shows the person had been to as "not seen yet". They must count
 * wherever Stats asks "have you been?", and move nothing that needs a rating
 * or a date.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeStatsBundle, type StatsShow } from '../../src/lib/stats-ui/bundle';
import { reviewerDetail } from '../../src/lib/stats-ui/aisle-mates';
import { showsSublabel } from '../../src/lib/stats-ui/format';
import { unloggedSeenIds } from '../../src/lib/stats/seen-unrated';
import type { StatsCanon, StatsReviews } from '../../src/lib/stats';
import { ratingsByShow } from '../../src/lib/unrated';
import type { UserReview } from '../../src/types/user';

const TODAY = '2026-12-30';

const show = (id: string, venue: string, extra: Partial<StatsShow> = {}): StatsShow => ({
  id, title: id, slug: id, venue, type: 'musical', runtime: '2h 30m', category: 'broadway', status: 'closed',
  compositeScore: 70, criticReviewCount: 20, audienceGrade: 'A', posterUrl: null, openingDate: '2020-01-01', diaryOnly: false, ...extra,
});
const SHOWS: Record<string, StatsShow> = Object.fromEntries([
  show('logged-a', 'Majestic Theatre'),
  show('logged-b', 'Shubert Theatre'),
  show('logged-c', 'Shubert Theatre'),
  show('new-opening', 'Broadhurst Theatre', { status: 'open', compositeScore: 95, openingDate: '2026-10-09' }),
  show('tony-winner', 'Gershwin Theatre'),
  show('london', 'Lyceum Theatre', { category: 'west-end' }),
].map((s) => [s.id, s]));

const CANON = {
  ceremonies: [{ ceremony: 77, date: '2024-06-16' }, { ceremony: 78, date: '2025-06-08' }],
  bestMusical: [{ id: 'tony-winner', t: 'Tony Winner', ceremony: 78, season: '2024-25' }],
  bestPlay: [],
} as unknown as StatsCanon;

const review = (show_id: string, rating: number, date_seen: string | null): UserReview => ({
  id: `r-${show_id}-${date_seen}`, user_id: 'u', show_id, rating, review_text: null, date_seen,
  visibility: 'private', created_at: '', updated_at: '',
});
const REVIEWS = [review('logged-a', 4, '2025-03-01'), review('logged-b', 3, '2026-04-01'), review('logged-c', 5, '2026-11-01')];
const MARKED = ['new-opening', 'tony-winner', 'london'];

const bundle = (seenUnratedIds: string[], reviews = REVIEWS) =>
  computeStatsBundle({ reviews, seenUnratedIds, shows: SHOWS, canon: CANON, statsReviews: null, scope: null, today: TODAY });

test('a show present only in seen_unrated is seen in season openings and canon checklists, and does not change average rating or shows per year', () => {
  const before = bundle([]);
  const after = bundle(MARKED);

  assert.deepEqual([before.season.seen, after.season.seen], [0, 1]);
  assert.deepEqual(after.season.unseen, []);
  assert.deepEqual([before.canonStats.bestMusical.seen, after.canonStats.bestMusical.seen], [0, 1]);
  assert.equal(after.canonStats.bestMusical.sawBeforeItWon, 0, 'no date, so no claim about when');

  for (const key of ['allRows', 'rows', 'reviewsInScope', 'scopes', 'diary', 'histogram', 'critics', 'audience', 'distinctShows', 'hoursEstimated'] as const) {
    assert.deepEqual(after[key], before[key], `${key} must not move`);
  }
});

test('theaters: the tracker and the Theaters tile both count the house, and agree', () => {
  const before = bundle([]);
  const after = bundle(MARKED);
  assert.deepEqual([before.theaters.broadway.visited, after.theaters.broadway.visited], [2, 4]);
  assert.deepEqual([before.theaters.westEnd.visited, after.theaters.westEnd.visited], [0, 1]);
  assert.equal(after.theaterCounts.distinctBroadwayHouses, after.theaters.broadway.visited);
  assert.equal(after.theaterCounts.distinctWestEndHouses, after.theaters.westEnd.visited);
});

test('a dated view cannot place an undated show, so its Theaters tile leaves it out', () => {
  const y2026 = bundle([]).scopes.find((s) => s.kind === 'year' && s.year === 2026)!;
  const b = computeStatsBundle({ reviews: REVIEWS, seenUnratedIds: MARKED, shows: SHOWS, canon: CANON, statsReviews: null, scope: y2026, today: TODAY });
  assert.equal(b.theaterCounts.distinctTheaters, 1);
  assert.equal(b.season.seen, 1, 'checklists stay lifetime');
});

test('a marked show is not offered as one to see', () => {
  assert.deepEqual(bundle([]).gold.unseen.map((g) => g.id), ['new-opening']);
  assert.deepEqual(bundle(MARKED).gold.unseen, []);

  const reviews = {
    critics: [{ name: 'A Critic', outlet: 'The Paper' }], outlets: ['The Paper'],
    shows: { 'new-opening': [[0, 0, 95]], 'tony-winner': [[0, 0, 90]], 'logged-a': [[0, 0, 80]] },
  } as unknown as StatsReviews;
  const d = reviewerDetail(bundle(['new-opening']).seenRows, reviews, { kind: 'critic', index: 0 });
  assert.deepEqual(d.unseen.map((u) => u.showId), ['tony-winner']);
});

test('no double count: logged shows and repeats are skipped, a plan does not hide a marked show', () => {
  const rows = [
    { show_id: 'logged', rating: 4, date_seen: '2026-01-01' },
    { show_id: 'undated', rating: 0, date_seen: null },
    { show_id: 'planned', rating: 0, date_seen: '2027-02-01' },
  ];
  assert.deepEqual(unloggedSeenIds(rows, ['logged', 'undated', 'planned', 'x', 'x', ''], TODAY), ['planned', 'x']);
  assert.deepEqual(bundle(['logged-a']).theaters, bundle([]).theaters);
});

test('the Shows tile says why there can be more theaters than shows', () => {
  assert.equal(bundle(MARKED).notLogged, 3);
  assert.equal(bundle([]).notLogged, 0);
  assert.equal(showsSublabel(3, 3, 0), undefined);
  assert.equal(showsSublabel(115, 112, 0), '115 entries');
  assert.equal(showsSublabel(3, 3, 3), '+\u00a03\u00a0not\u00a0logged');
  assert.equal(showsSublabel(115, 112, 3), '115 entries +\u00a03\u00a0not\u00a0logged');
});

test('an entry dated after today is a plan: not seen, and never counted beside its own mark', () => {
  const planned = [...REVIEWS, review('new-opening', 0, '2027-02-01')];
  assert.deepEqual(bundle([], planned), bundle([]), 'a plan alone changes nothing');
  assert.deepEqual(bundle(MARKED, planned), bundle(MARKED), 'a plan plus a mark counts once');
});

test('poster corner and "how many have you seen": a marked show is seen, a rating still wins', () => {
  const map = ratingsByShow([{ show_id: 'a', rating: 0 }, { show_id: 'a', rating: 4 }, { show_id: 'b', rating: 0 }], ['a', 'b', 'marked']);
  assert.deepEqual(Object.fromEntries(map), { a: 4, b: 0, marked: 0 });
});
