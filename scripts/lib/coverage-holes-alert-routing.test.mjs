// BRO-8381 class guard: "<show>: N review(s) need a decision" cards (BRO-7955, BRO-8250, BRO-8355) came from
// audit-coverage-holes.js --alert routing every unexplained B/F/G row of a recent show to a person. BRO-9070 moved
// those rows to the automatic settler; this test pins the BEHAVIOUR (not the source text): alert() must route a card
// only for rows the settler failed on MAX_FAILURES times, and must resolve the condition for any other row.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const routed = [];
const resolved = [];
const routerPath = require.resolve('./owner-alert-router.js');
require.cache[routerPath] = {
  id: routerPath, filename: routerPath, loaded: true,
  exports: {
    routeAlert: async (a) => { routed.push(a); return true; },
    resolveCondition: (key) => { resolved.push(key); return true; },
    loadLedger: () => ({ conditions: {} }),
  },
};
// Restore the real router so an in-process import of this file never leaks the stub.
after(() => { delete require.cache[routerPath]; });
const { alert } = require('../audit-coverage-holes.js');
const { MAX_FAILURES } = require('./coverage-hole-settlement.js');

const out = (rows) => ({ recentShows: ['fixture-show-2026'], scannedShows: [], A: [], B: [], C: [], D: [], E: [], F: [], G: [], ...rows });
const reset = () => { routed.length = 0; resolved.length = 0; };

test('unsettled B/F/G/C rows the settler has not failed on never file a card', async () => {
  reset();
  const show = 'fixture-show-2026';
  await alert(out({
    B: [{ show, file: `${show}/a.json`, blockedBy: 'nonReview' }],
    F: [{ show, file: `${show}/b.json`, settlerFailures: MAX_FAILURES - 1 }],
    G: [{ show, file: `${show}/c.json`, twin: 'x.json' }],
    C: [{ show, file: `${show}/d.json`, hasText: true }],
  }), { only: show });
  assert.equal(routed.length, 0, `routed: ${JSON.stringify(routed.map((r) => r.title))}`);
  assert.deepEqual(resolved, [`coverage-holes:${show}`]);
});

test('a row the settler failed on MAX_FAILURES times files one settler-repair card, never a read-and-decide ask', async () => {
  reset();
  const show = 'fixture-show-2026';
  await alert(out({ B: [{ show, file: `${show}/a.json`, blockedBy: 'nonReview', settlerFailures: MAX_FAILURES }] }), { only: show });
  assert.equal(routed.length, 1);
  assert.doesNotMatch(routed[0].title, /need a decision/i);
  assert.doesNotMatch(routed[0].description, /read each text/i);
  assert.match(routed[0].title, /automatic settler cannot settle/);
});

test('every settler class (B, F, G, C) at MAX_FAILURES files the repair card', async () => {
  const show = 'fixture-show-2026';
  for (const cls of ['B', 'F', 'G', 'C']) {
    reset();
    await alert(out({ [cls]: [{ show, file: `${show}/z.json`, hasText: true, settlerFailures: MAX_FAILURES }] }), { only: show });
    assert.equal(routed.length, 1, `${cls} row at MAX_FAILURES must route`);
  }
});
