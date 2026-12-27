/** BRO-8829: recounting an old census report. Run: node --test scripts/replay-census-recall-ledger.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { recountReport, withRemeasuredSerp } = require('./replay-census-recall-ledger.js');

const report = (generatedAt, arm = {}) => ({
  generatedAt, naivePages: 1,
  shows: [{
    showId: 's', title: 'Spring Awakening', market: 'off-broadway', sampleState: 'measured', counts: { truth: 4, onDisk: 3 },
    arms: [
      { arm: 'scoped-q0', ok: true, raw: 2, urls: ['https://a.example/spring-awakening-review'], ...arm },
      { arm: 'naive-p0', ok: true, raw: 2, urls: ['https://c.example/spring-awakening-review'], ...arm },
      { arm: 'onDisk', ok: true, raw: 3, urls: ['https://www.a.example/spring-awakening-review/', 'https://b.example/spring-awakening-review', 'https://d.example/old-run'] },
    ],
  }],
});
const off = () => new Set(['d.example/old-run']);

test('duplicates collapse and flagged files leave the count', () => {
  const e = recountReport(report('2026-10-01T00:00:00Z'), off);
  assert.equal(e.truthUrls, 3);
  assert.equal(e.offShowOnDisk, 1);
  assert.equal(e.newFromNaive, 1);
  assert.deepEqual(e.families, { naive: 0.333, onDisk: 0.667, scoped: 0.333 });
});

test('search arms of a run whose hidden links were not stored are null, not low', () => {
  const e = recountReport(report('2026-12-01T00:00:00Z'), off);
  assert.deepEqual(e.families, { naive: null, onDisk: 0.667, scoped: null });
  assert.equal(recountReport(report('2026-12-28T00:00:00Z', { hidden: [] }), off).families.naive, 0.333, 'a run that stored them counts');
  const filled = withRemeasuredSerp(e, report('2026-12-25T00:00:00Z'));
  assert.equal(filled.families.onDisk, 0.667, 'on-disk stays as recorded');
  assert.equal(typeof filled.families.naive, 'number');
  assert.equal(filled.serpUnmeasured, undefined);
  assert.throws(() => withRemeasuredSerp({ ...e, sampleIds: ['other'] }, report('2026-12-25T00:00:00Z')), /other shows/);
});
