import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { isCastPageGap, shouldRetryCastPageGap, gapShowsFirst, overdueCastPageGaps, castEditWarnings, GAP_SLOTS } = createRequire(import.meta.url)('./cast-page-gaps.js');

// BRO-9826: 53 open shows had a cast in shows.json while the page said "not yet available".
const NOW = Date.parse('2026-12-23T12:00:00Z');
const cast = [{ name: 'A', role: 'B' }];
const show = (id, extra = {}) => ({ id, status: 'open', category: 'west-end', openingDate: '2021-01-01', cast, ...extra });
const empty = (scrapedAt, source = 'web-search') => ({ source, scrapedAt, openingNightCast: [], currentCast: null });

test('gap = on stage, cast in shows.json, nothing the page can list', () => {
  assert.equal(isCastPageGap(show('a'), null), true);
  assert.equal(isCastPageGap(show('a'), empty('2026-08-05')), true);
  assert.equal(isCastPageGap(show('a'), { openingNightCast: [], currentCast: cast }), false, 'current cast alone fills the page');
  assert.equal(isCastPageGap(show('a'), { openingNightCast: cast }), false);
  assert.equal(isCastPageGap(show('a', { status: 'closed' }), null), false);
  assert.equal(isCastPageGap(show('a', { cast: [] }), null), false);
  assert.equal(isCastPageGap(show('blue-man-group-a-new-holiday-surprise-2026'), null), false);
});

test('a gap is retried weekly, not monthly, and never over a hand-checked file', () => {
  assert.equal(shouldRetryCastPageGap(show('a'), empty('2026-12-15T06:00:00Z'), NOW), true);
  assert.equal(shouldRetryCastPageGap(show('a'), empty('2026-12-21T06:00:00Z'), NOW), false);
  assert.equal(shouldRetryCastPageGap(show('a'), { ...empty('2026-08-05'), lastAttemptAt: '2026-12-21T06:00:00Z' }, NOW), false);
  assert.equal(shouldRetryCastPageGap(show('a'), empty('2026-08-05', 'manual-verified'), NOW), false);
  assert.equal(shouldRetryCastPageGap(show('a'), { ...empty('2026-08-05'), notes: 'x' }, NOW), false, 'the job could never save over this file');
});

test('gap shows of any market go first, capped, and the rest of the queue keeps its slots', () => {
  const gaps = Array.from({ length: 30 }, (_, i) => show(`g${i}`, { category: i % 2 ? 'off-broadway' : 'off-west-end' }));
  const queue = [gaps[0], show('q1', { cast: [] }), show('q2', { cast: [] })];
  const out = gapShowsFirst(queue, [...gaps.slice(0, 20), show('bw', { category: 'broadway' }), show('reg', { category: 'regional' })], () => null, { now: NOW });
  assert.equal(out.filter((s) => s.id.startsWith('g')).length, GAP_SLOTS);
  assert.deepEqual(out.slice(GAP_SLOTS).map((s) => s.id), ['q1', 'q2']);
  assert.ok(!gapShowsFirst([], [show('bw', { category: 'broadway' }), show('reg', { category: 'regional' })], () => null, { now: NOW }).length, 'Broadway has the IBDB job; regional gaps go to the health row');
  const seen = new Set([0, 1].flatMap((step) => gapShowsFirst([], gaps, () => null, { now: NOW, step }).map((s) => s.id)));
  assert.equal(seen.size, 30, 'two runs cover all 30');
});

test('health row reports only gaps the weekly job has had time to close', () => {
  const rows = [show('old'), show('new', { openingDate: '2026-12-16' }), show('nodate', { openingDate: null }),
    show('long-previews', { status: 'previews', openingDate: '2027-01-10', previewsStartDate: '2026-12-01' })];
  assert.deepEqual(overdueCastPageGaps(rows, () => null, NOW).map((s) => s.id), ['old', 'nodate', 'long-previews']);
});

test('a fix plan that sets cast warns unless the page file has one', () => {
  const edit = (field, newValue) => ({ type: 'data-edit', file: 'shows.json', showId: 'a', field, newValue });
  assert.equal(castEditWarnings([edit('cast', cast)], () => null).length, 1);
  assert.match(castEditWarnings([edit('cast', cast)], () => null)[0], /data\/cast\/a\.json/);
  assert.equal(castEditWarnings([edit('cast', cast)], () => ({ currentCast: cast })).length, 0);
  assert.equal(castEditWarnings([{ type: 'add-show', show: { id: 'b', cast } }], () => null).length, 1);
  assert.equal(castEditWarnings([edit('cast', []), edit('venue', 'X')], () => null).length, 0);
});

test('a cast the description check called wrong is read again, once, and never swapped for a shorter one (BRO-10303)', () => {
  const { castRecheckDue, recheckReplaces } = createRequire(import.meta.url)('./cast-page-gaps.js');
  const now = Date.parse('2026-12-31T10:41:00Z');
  const bad = show('fourteen-again', { synopsisCheck: { at: '2026-12-30', result: 'people' } });
  const file = { source: 'web-search', scrapedAt: '2026-12-21T19:15:22.877Z', openingNightCast: cast, currentCast: cast };
  assert.equal(castRecheckDue(bad, file, now), true);
  assert.equal(castRecheckDue(bad, { ...file, scrapedAt: '2026-12-31T10:00:00Z' }, now), false, 'already read again');
  assert.equal(castRecheckDue(bad, { ...file, source: 'manual-verified' }, now), false, 'typed in by hand');
  assert.equal(castRecheckDue({ ...bad, status: 'closed' }, file, now), false);
  assert.equal(castRecheckDue({ ...bad, synopsisCheck: { at: '2026-12-30', result: 'stands' } }, file, now), false);
  assert.equal(castRecheckDue(bad, file, now + 20 * 864e5), false, 'gives up after two weeks');
  assert.equal(recheckReplaces(file, []), false);
  assert.equal(recheckReplaces(file, cast), true);
});
