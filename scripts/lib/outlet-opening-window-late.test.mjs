// BRO-7574: One Minute Critic posts days after press night. It must be polled and matched in the
// opening-window poller past the 0-3 day window. Shows are the real ones the sweep had to find.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const ow = createRequire(import.meta.url)('./outlet-opening-window.js');

const DAY = 86400000;
const shows = [
  { id: 'the-visitors-off-broadway-2026', category: 'off-broadway', openingDate: '2026-11-09' },
  { id: 'slanted-floors-off-broadway-2026', category: 'off-broadway', openingDate: '2026-11-02' },
];
const now = Date.parse('2026-11-14T17:10:00Z'); // minutes after OMC published The Visitors (+5d)
const strategies = { 'one-minute-critic': { strategy: 'rss', url: 'https://1minutecritic.com/feed' } };

test('the 0-3 day window alone misses The Visitors at +5 days (the original gap)', () => {
  assert.equal(ow.selectWindowShows(shows, now).length, 0);
});

test('late window includes The Visitors and polls one-minute-critic', () => {
  const late = ow.selectLateWindowShows(shows, now);
  assert.ok(late.some((s) => s.id === 'the-visitors-off-broadway-2026')); // superset: the longest late window (LSA, 14d) also holds Slanted Floors
  assert.deepEqual(ow.lateOutletsToPoll(late, strategies, {}), ['one-minute-critic']);
});

test('one-minute-critic matches The Visitors; other outlets get it title-match only (BRO-8125)', () => {
  const win = ow.selectWindowShows(shows, now);
  const late = ow.selectLateWindowShows(shows, now);
  assert.deepEqual(ow.poolForOutlet('one-minute-critic', win, late, now).map((s) => s.id), ['the-visitors-off-broadway-2026']);
  const pool = ow.poolForOutlet('variety', win, late, now);
  assert.deepEqual(pool.map((s) => s.id), ['the-visitors-off-broadway-2026']);
  assert.deepEqual([...ow.lateOnlyShowIds('variety', win, pool)], ['the-visitors-off-broadway-2026']);
});

test('one-minute-critic window ends: no match 11+ days past opening', () => {
  const at = Date.parse('2026-11-21T00:00:00Z');
  const late = ow.selectLateWindowShows(shows, at);
  assert.deepEqual(ow.poolForOutlet('one-minute-critic', ow.selectWindowShows(shows, at), late, at), []);
});

test('late window ends: no polling 15+ days past opening', () => {
  const late = ow.selectLateWindowShows(shows, Date.parse('2026-11-25T00:00:00Z'));
  assert.equal(late.length, 0);
  assert.deepEqual(ow.lateOutletsToPoll(late, strategies, {}), []);
});

test('outlet without a window strategy is not polled', () => {
  assert.deepEqual(ow.lateOutletsToPoll([{ id: 'x' }], {}, {}), []);
});

// BRO-8035: LondonTheatre1 reviewed The Lives of Others (West End, opened 2026-10-29) on 2026-11-02,
// day 4, past the 3-day West End window. Reverting londontheatre1 in LATE_PUBLISHER_WINDOW_DAYS fails this.
test('londontheatre1 is matched against The Lives of Others at +4 days (BRO-8035)', () => {
  const lives = [{ id: 'the-lives-of-others-west-end-2026', category: 'west-end', openingDate: '2026-10-29' }];
  const at = Date.parse('2026-11-02T00:20:00Z'); // minutes after LondonTheatre1 published
  const win = ow.selectWindowShows(lives, at);
  const late = ow.selectLateWindowShows(lives, at);
  assert.equal(win.length, 0);
  assert.deepEqual(ow.lateOutletsToPoll(late, {}, { londontheatre1: {} }), ['londontheatre1']);
  assert.deepEqual(ow.poolForOutlet('londontheatre1', win, late, at).map((s) => s.id), ['the-lives-of-others-west-end-2026']);
});

// BRO-7436: Lighting & Sound America posted Other Bodies (Off-Broadway, opened 2026-11-23) on 2026-12-02, day 9, and
// The Visitors (opened 2026-11-09) on 2026-11-19, day 10. Its RSS holds one publishing day, so only a run inside the
// window that day can read it. Reverting lighting-and-sound-america in LATE_PUBLISHER_WINDOW_DAYS fails this.
test('lighting-and-sound-america is polled and matched at +9 and +10 days (BRO-7436)', () => {
  const lsaRss = { 'lighting-and-sound-america': { strategy: 'rss', url: 'https://lightingandsoundamerica.com/news/rss.asp' } };
  for (const [show, at] of [
    [{ id: 'other-bodies-off-broadway-2026', category: 'off-broadway', openingDate: '2026-11-23' }, '2026-12-02T18:00:00Z'],
    [{ id: 'the-visitors-off-broadway-2026', category: 'off-broadway', openingDate: '2026-11-09' }, '2026-11-19T18:00:00Z'],
  ]) {
    const t = Date.parse(at);
    const win = ow.selectWindowShows([show], t);
    const late = ow.selectLateWindowShows([show], t);
    assert.equal(win.length, 0, `${show.id} is past the 0-3 day window`);
    assert.deepEqual(ow.lateOutletsToPoll(late, lsaRss, {}), ['lighting-and-sound-america']);
    assert.deepEqual(ow.poolForOutlet('lighting-and-sound-america', win, late, t).map((s) => s.id), [show.id]);
  }
});

test('lighting-and-sound-america window: day 14 in, day 15 out', () => {
  const show = { id: 'other-bodies-off-broadway-2026', category: 'off-broadway', openingDate: '2026-11-23' };
  const pool = (at) => { const t = Date.parse(at); return ow.poolForOutlet('lighting-and-sound-america', ow.selectWindowShows([show], t), ow.selectLateWindowShows([show], t), t); };
  assert.deepEqual(pool('2026-12-07T12:00:00Z').map((s) => s.id), [show.id]); // day 14
  assert.deepEqual(pool('2026-12-08T12:00:00Z'), []); // day 15
  assert.equal(ow.LATE_WINDOW_MAX_DAYS, 14);
});

// Cousin: Theater Scene posted 2:22 A Ghost Story (opened 2026-11-05) after the 0-3 day window; the sweep found it
// 2026-11-12 11:58 UTC. Reverting theater-scene in LATE_PUBLISHER_WINDOW_DAYS fails this.
test('theater-scene is polled and matched at +6 days (BRO-7436 cousin)', () => {
  const show = { id: '222-a-ghost-story-off-broadway-2026', category: 'off-broadway', openingDate: '2026-11-05' };
  const t = Date.parse('2026-11-11T18:00:00Z');
  const win = ow.selectWindowShows([show], t);
  const late = ow.selectLateWindowShows([show], t);
  assert.equal(win.length, 0);
  assert.deepEqual(ow.lateOutletsToPoll(late, { 'theater-scene': { strategy: 'rss', url: 'https://www.theaterscene.net/feed/' } }, {}), ['theater-scene']);
  assert.deepEqual(ow.poolForOutlet('theater-scene', win, late, t).map((s) => s.id), [show.id]);
});

// BRO-9079: The Stage reviewed The Lives of Others (West End, opened 2026-10-29) on 2026-11-02, day 4, past the 3-day West End
// window; the audit sweep found it. Reverting thestage in LATE_PUBLISHER_WINDOW_DAYS fails this.
test('thestage is polled and matched against The Lives of Others at +4 days (BRO-9079)', () => {
  const lives = [{ id: 'the-lives-of-others-west-end-2026', category: 'west-end', openingDate: '2026-10-29' }];
  const at = Date.parse('2026-11-02T09:00:00Z');
  const win = ow.selectWindowShows(lives, at);
  const late = ow.selectLateWindowShows(lives, at);
  assert.equal(win.length, 0);
  assert.deepEqual(ow.lateOutletsToPoll(late, { thestage: { strategy: 'listing-html', url: 'https://www.thestage.co.uk/reviews' } }, {}), ['thestage']);
  assert.deepEqual(ow.poolForOutlet('thestage', win, late, at).map((s) => s.id), ['the-lives-of-others-west-end-2026']);
});

// BRO-9079 boundary: The Stage's late window ends after day 10 (93% of its reviews land inside it); day 11 is out.
test('thestage late pool includes day 10 and drops day 11 (BRO-9079)', () => {
  const show = [{ id: 'the-lives-of-others-west-end-2026', category: 'west-end', openingDate: '2026-10-29' }];
  const day10 = Date.parse('2026-11-08T09:00:00Z');
  const day11 = Date.parse('2026-11-09T12:00:00Z');
  const ids = (t) => ow.poolForOutlet('thestage', ow.selectWindowShows(show, t), ow.selectLateWindowShows(show, t), t).map((s) => s.id);
  assert.deepEqual(ids(day10), ['the-lives-of-others-west-end-2026']);
  assert.deepEqual(ids(day11), []);
});
