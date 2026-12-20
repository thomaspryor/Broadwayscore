// BRO-9171 (owner, 2026-12-14): weekly costs from private industry sources are
// stored and shown only as a ±5% range; no single figure exists to leak.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { costRange, costRangeText, costRangeProblem, rangeOf, isRangeOnlyCost } = require('../../scripts/lib/cost-range.js');
const L = require('../../scripts/money-monthly/lib.js');
const { renderHtml } = require('../../scripts/money-monthly/render.js');
const { commercialRecordErrors } = require('../../scripts/lib/commercial-record-checks.js');
const { buildCommercialEntry } = require('../../scripts/lib/commercial-apply-gate.js');
const { missingFigureTargets } = require('../../scripts/lib/commercial-gap-targets.js');

const RANGE = { low: 510000, high: 570000 };
const PRIVATE = { designation: 'TBD', weeklyRunningCost: null, weeklyRunningCostRange: RANGE, costMethodology: 'producer-confirmed', weeklyRunningCostSource: 'Industry source (Nov 20, 2026): weekly operating budget' };

test('the owner\'s example: $735K is stored as $700K to $770K and reads "$700K–$770K"', () => {
  assert.deepEqual(costRange(735000), { low: 700000, high: 770000 });
  assert.equal(costRangeText(costRange(735000)), '$700K–$770K');
  assert.equal(costRangeText(costRange(980000)), '$930K–$1.03M');
  assert.equal(costRange(0), null);
});

test('only a well-formed stored range counts', () => {
  assert.deepEqual(rangeOf(PRIVATE), RANGE);
  assert.equal(isRangeOnlyCost({ weeklyRunningCost: 540000 }), false);
  for (const bad of [{ low: 515000, high: 570000 }, { low: 570000, high: 510000 }, { low: 100000, high: 900000 }, { low: '510000', high: 570000 }, null]) {
    assert.ok(costRangeProblem(bad), JSON.stringify(bad));
    assert.equal(costRangeText(bad), null);
  }
});

test('the record check refuses a figure next to a range, and a malformed range', () => {
  assert.deepEqual(commercialRecordErrors('x', PRIVATE).filter((e) => /weeklyRunningCostRange/.test(e)), []);
  assert.ok(commercialRecordErrors('x', { ...PRIVATE, weeklyRunningCost: 540000 }).some((e) => /keeps only the range/.test(e)));
  assert.ok(commercialRecordErrors('x', { ...PRIVATE, weeklyRunningCostRange: { low: 515000, high: 570000 } }).some((e) => /multiples/.test(e)));
});

test('research never writes a figure over a private-source range', () => {
  const out = buildCommercialEntry({ weeklyRunningCost: 541000, weeklyRunningCostSource: 'Some outlet (Dec 1, 2026): $541,000 a week', costMethodology: 'deep-research' }, PRIVATE, { overlay: true });
  assert.equal(out.weeklyRunningCost, null);
  assert.deepEqual(out.weeklyRunningCostRange, RANGE);
  assert.equal(out.costMethodology, 'producer-confirmed');
  const est = buildCommercialEntry({ weeklyRunningCost: 541000, isEstimate: { weeklyRunningCost: true }, weeklyRunningCostSource: 'x', costMethodology: 'deep-research' }, PRIVATE, { overlay: true });
  assert.notEqual(est.isEstimate?.weeklyRunningCost, true);
  assert.deepEqual(commercialRecordErrors('x', { ...PRIVATE, weeklyRunningCostBasis: 'running' }).filter((e) => /Basis/.test(e)), []);
});

test('a range is a known cost: the gap job does not research it', () => {
  const shows = [{ slug: 'pa', status: 'open', market: 'broadway', type: 'play', title: 'P' }];
  const t = missingFigureTargets(shows, { pa: { ...PRIVATE, capitalization: 1e7 } }, {}, '2026-12-15T00:00:00Z');
  assert.equal(t.length, 0);
});

test('the monthly email prints the range with no outlet and no "was", and the snapshot holds no figure', () => {
  const NOV = L.resolveWindow({ today: '2026-12-07' });
  const show = { slug: 'pa', title: 'Paranormal Activity', market: 'broadway', status: 'open', type: 'play' };
  const issue = L.buildIssue({ commercial: { pa: PRIVATE }, shows: [show], snapshot: { pa: { nut: 600000, pct: null } }, window: NOV });
  const [f] = issue.sections.figures;
  assert.deepEqual(f.nut.range, RANGE);
  assert.equal(f.nut.value, null);
  assert.deepEqual(f.outlets, []);
  const html = renderHtml(issue);
  assert.match(html, /Weekly cost <b[^>]*>\$510K–\$570K<\/b>/);
  assert.doesNotMatch(html, /\(was \$/);
  assert.doesNotMatch(html, /Industry source/);
  const snap = L.snapshotOf({ pa: PRIVATE }).pa;
  assert.equal(snap.nut, null);
  assert.deepEqual(snap.nutRange, RANGE);
  // An unchanged range is not news the next month.
  assert.equal(L.buildIssue({ commercial: { pa: PRIVATE }, shows: [show], snapshot: { pa: snap }, window: NOV }).sections.figures.length, 0);
});

test('a fix plan may set a well-formed range and nothing else', () => {
  const { planOnlyValueProblem, PLAN_ONLY_COMMERCIAL_FIELDS } = require('../../scripts/lib/cleared-field-guard.js');
  assert.ok(PLAN_ONLY_COMMERCIAL_FIELDS.includes('weeklyRunningCostRange'));
  assert.equal(planOnlyValueProblem('weeklyRunningCostRange', undefined, RANGE), null);
  assert.match(planOnlyValueProblem('weeklyRunningCostRange', undefined, { low: 541000, high: 570000 }), /multiples/);
  assert.match(planOnlyValueProblem('weeklyRunningCostRange', undefined, 540000), /low, high/);
});

test('BRO-9565: a private-source single figure is an error; a Form D ceiling stored as sold still warns', () => {
  const { commercialRecordWarnings, commercialRecordErrors } = require('../../scripts/lib/commercial-record-checks.js');
  const priv = commercialRecordErrors('w', { designation: 'TBD', weeklyRunningCost: 512345, weeklyRunningCostSource: 'Industry source: weekly operating budget' });
  assert.ok(priv.some((m) => /private industry source/.test(m)));
  assert.ok(!priv.some((m) => /512/.test(m)), 'the warning never repeats the figure');
  const odc = commercialRecordWarnings('o', { designation: 'TBD', capitalization: 6500000, capitalizationBasis: 'sold', capitalizationSource: 'SEC Form D: offering up to $6,500,000, $6,200,000 sold to 113 investors.' });
  assert.ok(odc.some((m) => /ceiling 6500000/.test(m) && /6200000/.test(m)));
  assert.equal(commercialRecordWarnings('o', { designation: 'TBD', capitalization: 6200000, capitalizationBasis: 'sold', capitalizationSource: 'SEC Form D: offering up to $6,500,000, $6,200,000 sold.' }).filter((m) => /ceiling/.test(m)).length, 0);
});

test('Dec 18: a record still holding a private industry-source figure is read as range-only wherever it is loaded', () => {
  const { asRangeOnlyIfPrivate } = require('../../scripts/lib/cost-range.js');
  // A made-up figure: real private figures never go into a public file.
  const rec = { designation: 'TBD', weeklyRunningCost: 500000, weeklyRunningCostSource: 'Industry source (Nov 2026): weekly budget of $500,000', modelCostBasis: 500000, modelBreakeven: 575000 };
  const out = asRangeOnlyIfPrivate(rec);
  assert.equal(out.weeklyRunningCost, null);
  assert.deepEqual(out.weeklyRunningCostRange, { low: 480000, high: 530000 });
  assert.doesNotMatch(JSON.stringify(out), /500,000|500000|575000/, 'no field repeats or back-computes the figure');
  assert.equal(out.modelCostBasis, null);
  assert.equal(out.modelBreakeven, null);
  const pub = { weeklyRunningCost: 700000, weeklyRunningCostSource: 'Variety, Oct 2026' };
  assert.equal(asRangeOnlyIfPrivate(pub), pub, 'a published cost is untouched');
  const fs = require('node:fs');
  assert.match(fs.readFileSync(new URL('../../src/lib/data-commercial.ts', import.meta.url), 'utf8'), /const data = asRangeOnlyIfPrivate\(raw\)[^\n]*\n\s*const guarded = applyModelDisplayGuard\(data,/, 'the site loader applies it and builds every show from its result');
  assert.match(fs.readFileSync(new URL('../../scripts/generate-commercial-export.js', import.meta.url), 'utf8'), /asRangeOnlyIfPrivate/, 'the public export applies it');
});
