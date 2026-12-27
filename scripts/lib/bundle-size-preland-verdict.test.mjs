// BRO-9137: the pre-land bundle verdict refuses a cap breach and fails open
// when there is nothing to judge. Run: node --test scripts/lib/bundle-size-preland-verdict.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findCapBreaches, decidePrelandVerdict, isMainBundleRed, MAIN_RED_GRACE_KB } = require('./bundle-size-preland-verdict.js');
const EXEMPT = /^\/(studio|admin|test|dev)(\/|$)/;
const report = (pages, cap) => JSON.stringify({ cap, capBreaches: findCapBreaches(pages, cap, EXEMPT), pages });

// Every past incident of the class, with the sizes their cards measured.
const INCIDENTS = [
  ['BRO-7830 crypto polyfill', { '/show/[slug]': 440.3, '/': 290 }, 330],
  ['BRO-8416 /my-shows creep', { '/my-shows': 331.7, '/show/[slug]': 320 }, 330],
  ['BRO-9120 /my-shows creep', { '/my-shows': 330.2, '/show/[slug]': 321.2 }, 330],
  ['BRO-9240 heavy data in shared chunk', { '/': 2168, '/show/[slug]': 2149 }, 330],
  ['BRO-9628 /my-shows creep (land run 50494473527)', { '/my-shows': 332.2, '/show/[slug]': 324.4 }, 330],
];
for (const [name, pages, cap] of INCIDENTS) {
  test(`refuses past incident: ${name}`, () => {
    const v = decidePrelandVerdict(report(pages, cap));
    assert.equal(v.verdict, 'refuse');
    assert.match(v.reason, new RegExp(`over the ${cap}kB`));
  });
}

test('passes when every page is under the cap', () => {
  assert.equal(decidePrelandVerdict(report({ '/my-shows': 335.9, '/show/[slug]': 330.3 }, 340)).verdict, 'pass');
});

test('a page exactly at the cap passes (cap is exclusive, matches check-bundle-size.js)', () => {
  assert.equal(decidePrelandVerdict(report({ '/my-shows': 340 }, 340)).verdict, 'pass');
});

test('exempt internal tools never refuse', () => {
  assert.equal(decidePrelandVerdict(report({ '/studio/[[...tool]]': 1600, '/admin/x': 900 }, 340)).verdict, 'pass');
});

test('fails open with no report, empty, garbage or wrong-shape report', () => {
  for (const t of [null, '', '  ', '{not json', '{"pages":{}}', '{"cap":340}', 'null']) {
    assert.equal(decidePrelandVerdict(t).verdict, 'allow', `input ${JSON.stringify(t)}`);
  }
});

test('findCapBreaches sorts heaviest first and ignores non-numbers', () => {
  assert.deepEqual(findCapBreaches({ '/a': 341, '/b': 400, '/c': null, '/d': 100 }, 340, EXEMPT),
    [{ page: '/b', size: 400 }, { page: '/a', size: 341 }]);
});

test('main already red: an inherited-size breach is allowed so fixes can land', () => {
  const v = decidePrelandVerdict(report({ '/my-shows': 345.4 }, 340), { mainRed: true });
  assert.equal(v.verdict, 'allow');
  assert.match(v.reason, /already red on main/);
});

test(`main already red: a jump of more than ${MAIN_RED_GRACE_KB}kB over the cap still refuses (BRO-9240, BRO-7830)`, () => {
  assert.equal(decidePrelandVerdict(report({ '/': 2168, '/my-shows': 345 }, 330), { mainRed: true }).verdict, 'refuse');
  assert.equal(decidePrelandVerdict(report({ '/show/[slug]': 440.3 }, 330), { mainRed: true }).verdict, 'refuse');
  assert.equal(decidePrelandVerdict(report({ '/x': 340 + MAIN_RED_GRACE_KB }, 340), { mainRed: true }).verdict, 'allow');
});

test('main already red does not change pass or fail-open', () => {
  assert.equal(decidePrelandVerdict(report({ '/': 300 }, 340), { mainRed: true }).verdict, 'pass');
  assert.equal(decidePrelandVerdict(null, { mainRed: true }).verdict, 'allow');
});

test('isMainBundleRed reads the alert ledger entry check-performance.yml writes', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const led = (e) => JSON.stringify({ conditions: { 'workflow-alert:bundle-size-red-on-main': e, other: { status: 'open' } } });
  assert.equal(isMainBundleRed(led({ status: 'open', lastSeen: '2026-12-22T10:00:00Z' }), now), true);
  assert.equal(isMainBundleRed(led({ status: 'resolved', lastSeen: '2026-12-22T10:00:00Z' }), now), false);
  assert.equal(isMainBundleRed(led({ status: 'open', lastSeen: '2026-12-01T10:00:00Z' }), now), false, 'stale open entry is not evidence');
  assert.equal(isMainBundleRed(led({ status: 'open' }), now), false);
  for (const bad of ['', '{', 'null', '{}', JSON.stringify({ conditions: {} })]) assert.equal(isMainBundleRed(bad, now), false);
});
