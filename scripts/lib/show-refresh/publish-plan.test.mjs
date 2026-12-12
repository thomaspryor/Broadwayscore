// Tests for scripts/lib/show-refresh/publish-plan.js (BRO-8214, plan v14-final §1.5 steps 3-6, row 11).
// Run: node --test scripts/lib/show-refresh/publish-plan.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planPublish, OUTCOMES, SKIPS } = require('./publish-plan.js');

const NOW = Date.UTC(2026, 10, 24, 12, 0);
const h = (c) => c.repeat(16);
const mshow = (o = {}) => ({ slug: 's', hash: h('a'), held: false, imagesSig: 'img', reviewCount: 2, reviewsSig: 'sig', ...o });
const manifest = (shows = { x: mshow() }, o = {}) => ({
  schema: 1, sliceVersion: 1, manifestId: 'm1', buildInstant: NOW - 3600e3, registrySha: 'reg',
  dataShas: { 'shows.json': 'z' }, showCount: Object.keys(shows).length, shows, ...o,
});
const hshow = (o = {}) => ({ hash: h('a'), held: false, slug: 's', imagesSig: 'img', reviewCount: 2, reviewsSig: 'sig', ...o });
const head = (shows = { x: hshow() }, o = {}) => ({ registrySha: 'reg', sliceVersion: 1, shows, ...o });
const plan = (a) => planPublish({ now: NOW, ...a });

test('no-op: HEAD == manifest => nothing-to-do, 0 targets, empty home', () => {
  const r = plan({ manifest: manifest(), head: head() });
  assert.equal(r.outcome, OUTCOMES.NOTHING_TO_DO);
  assert.deepEqual(r.targets, []);
  assert.equal(r.skips.x, SKIPS.UNCHANGED);
  assert.deepEqual(r.nextHome, { manifestId: 'm1', shows: {}, pending: {} });
});

test('a changed, eligible show is a target and goes to pending with its hash', () => {
  const r = plan({ manifest: manifest(), head: head({ x: hshow({ hash: h('b') }) }) });
  assert.equal(r.outcome, OUTCOMES.PUBLISH);
  assert.deepEqual(r.targets, [{ id: 'x', hash: h('b') }]);
  assert.deepEqual(r.nextHome.shows, { x: { hash: h('b') } });
  assert.deepEqual(r.nextHome.pending, { x: { since: NOW, expect: h('b') } });
  assert.equal(r.counts.targets, 1);
});

test('unusable manifest', () => {
  const r = plan({ manifest: { schema: 1, invalid: true }, head: head() });
  assert.equal(r.outcome, OUTCOMES.MANIFEST_UNUSABLE);
  assert.deepEqual(r.targets, []);
  assert.equal(plan({ manifest: null, head: head() }).outcome, OUTCOMES.MANIFEST_UNUSABLE);
});

test('slice version mismatch', () => {
  const r = plan({ manifest: manifest(), head: head({ x: hshow({ hash: h('b') }) }, { sliceVersion: 2 }) });
  assert.equal(r.outcome, OUTCOMES.SLICE_VERSION);
  assert.deepEqual(r.targets, []);
});

test('held at build / held at HEAD are never targets', () => {
  const r = plan({ manifest: manifest({ x: mshow({ held: true }), y: mshow() }), head: head({ x: hshow({ hash: h('b') }), y: hshow({ hash: h('b'), held: true }) }) });
  assert.equal(r.skips.x, SKIPS.HELD_BUILD);
  assert.equal(r.skips.y, SKIPS.HELD_HEAD);
  assert.deepEqual(r.targets, []);
});

test('images changed, flagged, compute error, not in HEAD', () => {
  const r = plan({
    manifest: manifest({ a: mshow(), b: mshow(), c: mshow(), d: mshow() }),
    head: head({ a: hshow({ hash: h('b'), imagesSig: 'new' }), b: hshow({ hash: h('b') }), c: { error: 'boom' } }),
    flagged: new Set(['b']),
  });
  assert.equal(r.skips.a, SKIPS.IMAGES_CHANGED);
  assert.equal(r.skips.b, SKIPS.FLAGGED);
  assert.equal(r.skips.c, SKIPS.COMPUTE_ERROR);
  assert.equal(r.skips.d, SKIPS.NOT_IN_HEAD);
  assert.deepEqual(r.targets, []);
  assert.equal(plan({ manifest: manifest(), head: head({ x: hshow({ hash: h('b') }) }), flagged: ['x'] }).skips.x, SKIPS.FLAGGED, 'array accepted');
});

test('review count drop is never published, even on the rebuild step', () => {
  const a = { manifest: manifest(), head: head({ x: hshow({ hash: h('b'), reviewCount: 1, reviewsSig: 'other' }) }) };
  assert.equal(plan(a).skips.x, SKIPS.REVIEW_COUNT_DROP);
  assert.equal(plan({ ...a, rebuildStep: true }).skips.x, SKIPS.REVIEW_COUNT_DROP);
});

test('review list changed: skipped on cron, published on the rebuild step', () => {
  const a = { manifest: manifest(), head: head({ x: hshow({ hash: h('b'), reviewCount: 3, reviewsSig: 'other' }) }) };
  assert.equal(plan(a).skips.x, SKIPS.REVIEW_LIST_CHANGED);
  const r = plan({ ...a, rebuildStep: true });
  assert.deepEqual(r.targets, [{ id: 'x', hash: h('b') }]);
});

test('an old manifest without review meta skips changed shows as no-review-meta', () => {
  const { reviewCount, reviewsSig, ...old } = mshow();
  const r = plan({ manifest: manifest({ x: old }), head: head({ x: hshow({ hash: h('b') }) }) });
  assert.equal(r.skips.x, SKIPS.NO_REVIEW_META);
  assert.equal(plan({ manifest: manifest({ x: old }), head: head() }).skips.x, SKIPS.UNCHANGED, 'unchanged stays unchanged');
});

test('shows at HEAD that the build did not render are dirty, never carried', () => {
  const r = plan({ manifest: manifest(), head: head({ x: hshow(), fresh: hshow({ hash: h('c') }) }) });
  assert.deepEqual(r.dirty, ['fresh']);
  assert.deepEqual(r.targets, []);
  assert.equal('fresh' in r.nextHome.shows, false);
});

test('registry mismatch: nothing new; keeps prev entries whose HEAD hash still matches', () => {
  const prevHome = { manifestId: 'm1', shows: { x: { hash: h('b') }, y: { hash: h('b') } }, pending: {} };
  const r = plan({
    manifest: manifest({ x: mshow(), y: mshow(), z: mshow() }),
    head: head({ x: hshow({ hash: h('b') }), y: hshow({ hash: h('c') }), z: hshow({ hash: h('d') }) }, { registrySha: 'other' }),
    prevHome,
  });
  assert.equal(r.outcome, OUTCOMES.REGISTRY_MISMATCH);
  assert.deepEqual(r.targets, []);
  assert.deepEqual(r.nextHome.shows, { x: { hash: h('b') } });
  assert.deepEqual(r.nextHome.pending.y, { since: NOW, expect: 'base' });
});

test('over the cap: nothing new; keeps prev entries whose HEAD hash still matches', () => {
  const shows = {}; const hs = {};
  for (let i = 0; i < 5; i++) { shows[`s${i}`] = mshow(); hs[`s${i}`] = hshow({ hash: h('b') }); }
  const prevHome = { manifestId: 'm1', shows: { s0: { hash: h('b') } }, pending: {} };
  const r = plan({ manifest: manifest(shows), head: head(hs), prevHome, cap: 3 });
  assert.equal(r.outcome, OUTCOMES.CAP);
  assert.deepEqual(r.targets, []);
  assert.deepEqual(r.nextHome.shows, { s0: { hash: h('b') } });
  assert.equal(r.counts.eligible, 5);
  assert.equal(plan({ manifest: manifest(shows), head: head(hs), cap: 5 }).outcome, OUTCOMES.PUBLISH, 'exactly the cap is allowed');
});

test('prevHome from another manifest is ignored (restart)', () => {
  const prevHome = { manifestId: 'old', shows: { x: { hash: h('b') }, gone: { hash: h('e') } }, pending: { q: { since: 1, expect: 'base' } } };
  const r = plan({ manifest: manifest(), head: head({ x: hshow({ hash: h('b') }) }), prevHome });
  assert.deepEqual(r.nextHome.shows, { x: { hash: h('b') } });
  assert.deepEqual(r.nextHome.pending, { x: { since: NOW, expect: h('b') } });
});

test('row 11: a published id that is no longer a target leaves home and goes to pending base', () => {
  const prevHome = { manifestId: 'm1', shows: { x: { hash: h('b') }, y: { hash: h('b') }, z: { hash: h('b') } }, pending: {} };
  const r = plan({
    manifest: manifest({ x: mshow(), y: mshow(), z: mshow() }),
    // x reverted to the build hash, y now flagged, z unchanged since the last publish
    head: head({ x: hshow(), y: hshow({ hash: h('c') }), z: hshow({ hash: h('b') }) }),
    prevHome, flagged: ['y'],
  });
  assert.deepEqual(r.nextHome.shows, { z: { hash: h('b') } });
  assert.deepEqual(r.nextHome.pending, { x: { since: NOW, expect: 'base' }, y: { since: NOW, expect: 'base' } });
  assert.equal(r.outcome, OUTCOMES.PUBLISH, 'a removal is a home change');
  assert.deepEqual(r.counts.removed, 2);
});

test('same manifest: unchanged published targets are not re-queued; existing pending entries are kept', () => {
  const prevHome = { manifestId: 'm1', shows: { x: { hash: h('b') } }, pending: { x: { since: 5, expect: h('b') }, old: { since: 4, expect: 'base' } } };
  const r = plan({ manifest: manifest(), head: head({ x: hshow({ hash: h('b') }) }), prevHome });
  assert.equal(r.outcome, OUTCOMES.NOTHING_TO_DO);
  assert.deepEqual(r.targets, [{ id: 'x', hash: h('b') }]);
  assert.deepEqual(r.nextHome.pending, { x: { since: 5, expect: h('b') }, old: { since: 4, expect: 'base' } });
  const r2 = plan({ manifest: manifest(), head: head({ x: hshow({ hash: h('c') }) }), prevHome });
  assert.equal(r2.outcome, OUTCOMES.PUBLISH);
  assert.deepEqual(r2.nextHome.pending.x, { since: NOW, expect: h('c') });
  assert.deepEqual(r2.nextHome.pending.old, { since: 4, expect: 'base' });
});

test('exports the CLI-only outcomes', () => {
  assert.equal(OUTCOMES.KILLED, 'killed');
  assert.equal(OUTCOMES.CAS_LOST, 'cas-lost');
});

test('a renamed show (HEAD slug != build slug) waits for the deploy: the reader would reject its slice', () => {
  const r = plan({ manifest: manifest({ x: mshow({ slug: 'old' }) }), head: head({ x: hshow({ hash: h('b'), slug: 'new' }) }) });
  assert.equal(r.skips.x, SKIPS.SLUG_CHANGED);
  assert.deepEqual(r.targets, []);
  const same = plan({ manifest: manifest({ x: mshow({ slug: 'old' }) }), head: head({ x: hshow({ hash: h('b'), slug: 'old' }) }) });
  assert.deepEqual(same.targets, [{ id: 'x', hash: h('b') }]);
});

test('a backstop run never reverts what a rebuild step published for a review-list change', () => {
  const m = manifest();
  const reviewed = hshow({ hash: h('b'), reviewCount: 3, reviewsSig: 'other' });
  const byRebuild = plan({ manifest: m, head: head({ x: reviewed }), rebuildStep: true });
  assert.deepEqual(byRebuild.nextHome.shows, { x: { hash: h('b') } });
  const prevHome = { manifestId: 'm1', ...byRebuild.nextHome };
  // Same HEAD on the backstop: carried as is, no home change.
  const same = plan({ manifest: m, head: head({ x: reviewed }), prevHome });
  assert.equal(same.outcome, OUTCOMES.NOTHING_TO_DO);
  assert.deepEqual(same.nextHome.shows, { x: { hash: h('b') } });
  assert.equal(same.skips.x, undefined);
  // HEAD moved on (say audience data) with the review list still unvetted: keep the published slice.
  const moved = plan({ manifest: m, head: head({ x: hshow({ hash: h('c'), reviewCount: 3, reviewsSig: 'other' }) }), prevHome });
  assert.equal(moved.skips.x, SKIPS.REVIEW_LIST_KEPT);
  assert.deepEqual(moved.targets, []);
  assert.deepEqual(moved.nextHome.shows, { x: { hash: h('b') } });
  assert.equal(moved.nextHome.pending.x.expect, h('b'), 'not re-queued to base');
  assert.equal(moved.outcome, OUTCOMES.NOTHING_TO_DO);
  assert.equal(moved.counts.kept, 1);
  // The next rebuild step vets the new list and publishes it.
  assert.deepEqual(plan({ manifest: m, head: head({ x: hshow({ hash: h('c'), reviewCount: 3, reviewsSig: 'other' }) }), prevHome, rebuildStep: true }).targets, [{ id: 'x', hash: h('c') }]);
});

test('registry mismatch / cap drop a kept entry back to the build (carry nothing new)', () => {
  const m = manifest();
  const prevHome = { manifestId: 'm1', shows: { x: { hash: h('b') } }, pending: {} };
  const moved = head({ x: hshow({ hash: h('c'), reviewCount: 3, reviewsSig: 'other' }) });
  const reg = plan({ manifest: m, head: { ...moved, registrySha: 'other' }, prevHome });
  assert.equal(reg.outcome, OUTCOMES.REGISTRY_MISMATCH);
  assert.deepEqual(reg.nextHome.shows, {});
  assert.equal(reg.nextHome.pending.x.expect, 'base');
  const cap = plan({ manifest: manifest({ x: mshow(), y: mshow() }), head: head({ x: moved.shows.x, y: hshow({ hash: h('d') }) }), prevHome, cap: 0 });
  assert.equal(cap.outcome, OUTCOMES.CAP);
  assert.deepEqual(cap.nextHome.shows, {});
});

// BRO-8909 W2a: a lane run is scoped with `only`. Lane publishes always change the review list, so the
// scoped run needs rebuildStep to carry them; every show outside the list is left exactly as published.
test('only: a changed review list is published for the named show and for no other', () => {
  const m = manifest({ x: mshow(), y: mshow() });
  const hd = head({ x: hshow({ hash: h('b'), reviewCount: 3, reviewsSig: 'new' }), y: hshow({ hash: h('c'), reviewCount: 3, reviewsSig: 'new' }) });
  const noScope = plan({ manifest: m, head: hd, rebuildStep: true });
  assert.deepEqual(noScope.targets.map((t) => t.id), ['x', 'y']);
  const scoped = plan({ manifest: m, head: hd, rebuildStep: true, only: ['x'] });
  assert.deepEqual(scoped.targets, [{ id: 'x', hash: h('b') }]);
  assert.equal(scoped.skips.y, SKIPS.NOT_SELECTED);
  assert.equal(scoped.outcome, OUTCOMES.PUBLISH);
});

test('only: without rebuildStep the lane show is still skipped (the backstop cannot vouch), and Set input works', () => {
  const m = manifest({ x: mshow() });
  const hd = head({ x: hshow({ hash: h('b'), reviewCount: 3, reviewsSig: 'new' }) });
  const r = plan({ manifest: m, head: hd, rebuildStep: false, only: new Set(['x']) });
  assert.deepEqual(r.targets, []);
  assert.equal(r.skips.x, SKIPS.REVIEW_LIST_CHANGED);
  const ok = plan({ manifest: m, head: hd, rebuildStep: true, only: new Set(['x']) });
  assert.equal(ok.targets.length, 1);
});

test('only: a review-count drop is still refused for the named show', () => {
  const r = plan({ manifest: manifest({ x: mshow({ reviewCount: 5 }) }), head: head({ x: hshow({ hash: h('b'), reviewCount: 4, reviewsSig: 'new' }) }), rebuildStep: true, only: ['x'] });
  assert.deepEqual(r.targets, []);
  assert.equal(r.skips.x, SKIPS.REVIEW_COUNT_DROP);
});

test('only: shows outside the list keep their published entry (never reverted to the build)', () => {
  const m = manifest({ x: mshow(), y: mshow() });
  const hd = head({ x: hshow({ hash: h('b'), reviewCount: 3, reviewsSig: 'new' }), y: hshow({ hash: h('c'), reviewCount: 3, reviewsSig: 'new2' }) });
  const prevHome = { manifestId: 'm1', shows: { y: { hash: h('d') } }, pending: {} };
  const r = plan({ manifest: m, head: hd, prevHome, rebuildStep: true, only: ['x'] });
  assert.deepEqual(r.nextHome.shows, { x: { hash: h('b') }, y: { hash: h('d') } });
  assert.equal(r.skips.y, SKIPS.NOT_SELECTED);
  assert.deepEqual(r.targets.map((t) => t.id), ['x']);
  // and an empty/absent list means no scoping
  assert.equal(plan({ manifest: m, head: hd, rebuildStep: true, only: null }).targets.length, 2);
});

test('only: a whole-run bail-out (registry mismatch) still carries shows outside the list', () => {
  const m = manifest({ x: mshow(), y: mshow() });
  const hd = head({ x: hshow({ hash: h('b'), reviewCount: 3, reviewsSig: 'new' }), y: hshow({ hash: h('c'), reviewCount: 3, reviewsSig: 'new2' }) });
  hd.registrySha = 'different';
  const prevHome = { manifestId: 'm1', shows: { y: { hash: h('d') } }, pending: {} };
  const r = plan({ manifest: m, head: hd, prevHome, rebuildStep: true, only: ['x'] });
  assert.equal(r.outcome, OUTCOMES.REGISTRY_MISMATCH);
  assert.deepEqual(r.nextHome.shows, { y: { hash: h('d') } });
  // without a scope the same bail-out reverts y (its HEAD hash moved): today's behavior is unchanged
  const u = plan({ manifest: m, head: hd, prevHome, rebuildStep: true });
  assert.deepEqual(u.nextHome.shows, {});
});

test('only: an empty list selects nothing (never widens to all); an unknown id selects nothing and keeps published shows', () => {
  const m = manifest({ x: mshow() });
  const hd = head({ x: hshow({ hash: h('b'), reviewCount: 3, reviewsSig: 'new' }) });
  assert.equal(plan({ manifest: m, head: hd, rebuildStep: true, only: [] }).targets.length, 0);
  const prevHome = { manifestId: 'm1', shows: { x: { hash: h('d') } }, pending: {} };
  const r = plan({ manifest: m, head: hd, prevHome, rebuildStep: true, only: ['missing'] });
  assert.deepEqual(r.targets, []);
  assert.deepEqual(r.nextHome.shows, { x: { hash: h('d') } });
  assert.equal(r.outcome, OUTCOMES.NOTHING_TO_DO);
});
