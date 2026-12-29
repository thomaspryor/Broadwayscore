import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seasonOpenings } from '../../src/lib/stats/season-openings';
import seasonRule from '../../scripts/lib/broadway-season-start';

const show = (id: string, openingDate: string | null, category = 'broadway') => ({ id, title: id, category, openingDate });
const seen = (show_id: string, date_seen: string | null) => ({ show_id, rating: 4, date_seen });
const opts = { seasonStart: seasonRule.seasonStartIso(2026), today: '2026-12-29' };

test('counts Broadway shows from Memorial Day through tonight, and nothing else', () => {
  const r = seasonOpenings([], [
    show('last-season', '2026-05-24'), show('memorial-day', '2026-05-25'), show('tonight', '2026-12-29'),
    show('tomorrow', '2026-12-30'), show('undated', null), show('bad', '2026'), show('off', '2026-10-01', 'off-broadway'),
  ], opts);
  assert.deepEqual(r.entries.map(e => e.id), ['tonight', 'memorial-day']);
  assert.equal(r.label, '2026-27');
  assert.equal(r.total, 2);
  assert.equal(r.completion, 0);
});

test('seen shows lead, newest opening first in each group', () => {
  const r = seasonOpenings([seen('a', '2026-10-01'), seen('c', null)],
    [show('a', '2026-06-01'), show('b', '2026-12-01'), show('c', '2026-07-01'), show('d', '2026-11-01')], opts);
  assert.deepEqual(r.entries.map(e => e.id), ['c', 'a', 'b', 'd']);
  assert.equal(r.seen, 2);
  assert.deepEqual(r.unseen.map(e => e.id), ['b', 'd']);
});

test('a preview counts as seen; a future date is only a plan; two visits count once', () => {
  const shows = [show('p', '2026-11-20'), show('q', '2026-11-20')];
  const r = seasonOpenings([seen('p', '2026-11-01'), seen('p', '2026-12-01'), seen('q', '2027-01-04')], shows, opts);
  assert.equal(r.seen, 1);
  assert.deepEqual(r.unseen.map(e => e.id), ['q']);
});

test('an empty season has no NaN', () => {
  assert.equal(seasonOpenings([], [], opts).completion, 0);
});

test('a show from outside the catalog never changes the total', () => {
  const r = seasonOpenings([seen('x', '2026-10-01')], [show('a', '2026-10-01'), { ...show('x', '2026-10-01'), diaryOnly: true }], opts);
  assert.equal(r.total, 1);
  assert.equal(r.seen, 0);
});
