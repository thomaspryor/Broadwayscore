import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findLondonRun } = require('../../scripts/lib/transfer-detection');
const S = require('../../scripts/social-autopost/select');
const V = require('../../scripts/social-autopost/video-select');
const { buildFactPool } = require('../../scripts/social-autopost/facts');
const ny = { id: 'inter-alia-2026', title: 'Inter Alia', category: 'broadway', type: 'play', openingDate: '2026-12-01', status: 'open' };
const london = [
  { ...ny, id: 'inter-alia-west-end-2025', category: 'west-end', openingDate: '2025-07-23' },
  { ...ny, id: 'inter-alia-west-end-2026', category: 'west-end', openingDate: '2026-04-07' },
];
const find = (rows = [ny, ...london], hasScore = () => true, show = ny) => findLondonRun(show, rows, { hasScore });

test('confirmed chain picks newest scored predecessor, independently of input order', () => {
  assert.equal(find().london.id, london[1].id);
  assert.equal(find([ny, ...london].reverse()).london.id, london[1].id);
  assert.equal(find(undefined, id => id !== london[1].id).london.id, london[0].id);
  assert.equal(find(undefined, id => id !== ny.id).london, null);
  assert.equal(find(undefined, id => id === ny.id).london, null);
});

test('hidden London rows never qualify, even with a confirmed chain and a public score', () => {
  const hidden = london.map(s => ({ ...s, _devOnly: true }));
  assert.equal(find([ny, ...hidden]).london, null);
  assert.equal(find([ny, london[0], hidden[1]]).london.id, london[0].id);
  assert.equal(find([ny, hidden[0], london[1]]).london.id, london[1].id);
  assert.equal(find([ny, { ...london[1], _devOnly: false }]).london.id, london[1].id);
});

test('title-only London matching also excludes hidden rows with public scores', () => {
  const unknown = { ...ny, id: 'unverified-ny' };
  const hidden = { ...london[1], _devOnly: true };
  assert.equal(find([unknown, hidden], () => true, unknown).london, null);
});

test('hidden London scores cannot reappear as earlier-production caption facts', () => {
  const shows = [ny, ...london.map(s => ({ ...s, _devOnly: true }))];
  const slim = Object.fromEntries(shows.map(s => [s.id, { cs: 80, rc: 12 }]));
  const pool = buildFactPool(ny, { shows, slim }, Date.parse('2026-12-10T15:00:00Z'));
  assert.ok(!pool.facts.some(f => f.tag === 'earlier-production'));
});

test('confirmed chains retain title, type, date, provisional, score and tie guards', () => {
  for (const patch of [
    { title: 'Another Play' }, { type: 'opera' }, { openingDate: '2027-01-01' },
    { openingDate: '2020-01-01' }, { openingDate: null }, { provisional: true },
  ]) assert.equal(find([ny, { ...london[1], ...patch }]).london, null, JSON.stringify(patch));
  assert.equal(find(undefined, () => true, { ...ny, provisional: true }).london, null);
  assert.equal(find(undefined, () => true, { ...ny, openingDate: null }).london, null);
  assert.equal(find([ny, london[0], { ...london[1], openingDate: london[0].openingDate }]).london, null);
  assert.equal(find([ny, { ...london[1], openingDate: null, previewsStartDate: '2026-03-19' }]).london.id, london[1].id);
});

test('another scored revival cannot substitute for an unscored confirmed chain', () => {
  const other = { ...london[1], id: 'another-inter-alia', openingDate: '2026-10-01' };
  assert.equal(find([ny, ...london, other]).london.id, london[1].id);
  assert.equal(find([ny, ...london, other], id => [ny.id, other.id].includes(id)).london, null);
  const unknown = { ...ny, id: 'unverified-ny' };
  assert.match(findLondonRun(unknown, [unknown, ...london], { hasScore: () => true }).reason, /ambiguous/);
});

const now = Date.parse('2026-12-10T15:00:00Z');
const slim = Object.fromEntries([ny, ...london].map(s => [s.id, { cs: 80, rc: 12 }]));
const context = (over = {}) => ({ shows: [ny, ...london], textLedger: { posts: [] }, videoLedger: { posts: [] }, now,
  reviewsByShow: { [ny.id]: Array.from({ length: 14 }, (_, i) => ({ outletId: `critic-${i}`, assignedScore: 80, scoreConfidence: 'high' })) }, slim, getOutletTier: id => Number(id.split('-')[1]) < 3 ? 1 : 2, ...over });

test('missed video enters the existing daily queue without a historic text post; never bursts or repeats', () => {
  const ctx = context();
  const events = V.findVideoEvents(ctx).events.filter(e => e.fmt === 'compare');
  assert.equal(events.length, 1);
  const pick = V.pickToday(events, ctx.videoLedger, now).pick;
  assert.equal(pick.show.id, ny.id);
  const stamp = new Date(now).toISOString();
  const videoLedger = { posts: [{ type: pick.type, showId: pick.show.id, createdAt: stamp, dueAt: stamp,
    channels: Object.fromEntries(pick.targets.map(n => [n, { postId: 'test-post', createdAt: stamp }])) }] };
  assert.equal(V.pickToday(events, videoLedger, now).pick, null);
  assert.equal(V.findVideoEvents(context({ videoLedger, now: now + 864e5 })).events.filter(e => e.fmt === 'compare').length, 0);
  assert.equal(V.pickToday(events, { posts: [] }, now, { maxMakes: 0 }).pick, null);
});

test('recovery remains video-only, waits for opening and scores, and bypasses old text comparisons', () => {
  const ledger = { posts: [{ type: 'score', showId: ny.id, dueAt: '2026-12-02T15:00:00Z', channels: { twitter: { postId: 'old-score' } } }] };
  const ctx = { shows: [ny, ...london], ledger, now, slim, done: new Set() };
  assert.equal(S.londonCompareDecision(ny, ctx).why, 'too-old');
  assert.equal(S.londonCompareDecision(ny, ctx, { backfill: true }).due, true);
  const brief = { type: 'brief', pair: [ny.id, london[1].id].sort().join('+') };
  assert.equal(V.findVideoEvents(context({ textLedger: { posts: [brief] } })).events.filter(e => e.fmt === 'compare').length, 1);
  assert.equal(V.findVideoEvents(context({ slim: {} })).events.length, 0);
  assert.equal(V.findVideoEvents(context({ now: Date.parse('2026-11-01T15:00:00Z') })).events.length, 0);
  // Previews must not post even if a score entry predates opening.
  assert.equal(S.londonCompareDecision(ny, { ...ctx, now: Date.parse('2026-11-30T15:00:00Z'),
    ledger: { posts: [{ ...ledger.posts[0], dueAt: '2026-11-20T15:00:00Z' }] } }, { backfill: true }).why, 'not-yet');
});


test('recovery cannot bypass score confidence merely because a public score exists', () => {
  const ctx = context({ reviewsByShow: {} });
  assert.equal(S.scoreSettled(ny, ctx).why, 'not-confident');
  assert.equal(V.findVideoEvents(ctx).events.length, 0);
});

test('recovery delivery and retry history survive pruning and JSON reload', () => {
  const stamp = new Date(now).toISOString();
  const completed = { type: 'london-compare', showId: ny.id, createdAt: stamp, dueAt: stamp,
    channels: Object.fromEntries(V.NETWORKS.map(n => [n, { postId: 'test-post', createdAt: stamp }])) };
  const noise = Array.from({ length: 300 }, (_, i) => ({ type: 'score', showId: `other-${i}` }));
  const done = V.compactVideoLedger({ posts: [completed, ...noise], failures: [] }, 300, now);
  assert.equal(done.posts.length, 301);
  assert.ok(done.posts.some(p => p.showId === ny.id));
  assert.ok(V.videoDoneKeys(JSON.parse(JSON.stringify(done))).has(`london-compare:${ny.id}`));
  const failures = Array.from({ length: 4 }, (_, i) => ({ key: `london-compare:${ny.id}`, at: new Date(now - i * 864e5).toISOString() }));
  const skips = Array.from({ length: 300 }, (_, i) => ({ key: `score:other-${i}`, kind: 'skip', at: stamp }));
  const exhausted = V.compactVideoLedger({ posts: [], failures: [...failures, ...skips] }, 300, now);
  assert.equal(exhausted.failures.length, 304);
  assert.equal(V.attempts(JSON.parse(JSON.stringify(exhausted)), `london-compare:${ny.id}`, now).total, 4);
  for (const videoLedger of [done, exhausted]) {
    const compactedAgain = V.compactVideoLedger(videoLedger, 300, now + 400 * 864e5);
    const events = V.findVideoEvents(context({ videoLedger: compactedAgain })).events.filter(e => e.fmt === 'compare');
    assert.equal(V.pickToday(events, compactedAgain, now).pick, null);
  }
  // Daily skips and a partially posted comparison must remain retryable.
  const partial = { ...completed, channels: { tiktok: completed.channels.tiktok } };
  const pending = V.compactVideoLedger({ posts: [partial, ...noise], failures: [...failures.slice(0, 2), ...skips] }, 300);
  assert.equal(pending.posts.length, 301);
  assert.equal(V.attempts(pending, `london-compare:${ny.id}`, now).total, 2);
  const tomorrow = now + 864e5;
  const events = V.findVideoEvents(context({ videoLedger: pending, now: tomorrow })).events;
  assert.deepEqual(V.pickToday(events, pending, tomorrow).pick.targets, ['youtube']);
  const onlySkips = V.compactVideoLedger({ posts: [], failures: [...skips, ...skips] }, 300);
  assert.equal(onlySkips.failures.length, 300);
  assert.equal(V.attempts(onlySkips, `london-compare:${ny.id}`, now).total, 0);
});
