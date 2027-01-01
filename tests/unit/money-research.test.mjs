import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const mr = require('../../scripts/lib/money-research.js');
const rc = require('../../scripts/lib/research-cost.js');
describe('money research', () => {
  it('parses a fenced JSON answer and ignores junk', () => {
    const t = 'Here you go:\n```json\n{"claims":[{"field":"capitalization","value":16000000}]}\n```';
    assert.equal(mr.parseResearchOutput(t).claims.length, 1);
    assert.deepEqual(mr.parseResearchOutput('no json').claims, []);
    assert.deepEqual(mr.parseResearchOutput('{bad').claims, []);
  });
  it('builds a pending row from sourced facts only, keeps projections and unsourced claims out', () => {
    const row = mr.buildResearchRow([
      { topic: 'capitalization', field: 'capitalization', value: 16000000, kind: 'fact', evidence: 'x', sourceUrl: 'https://example.com/a' },
      { topic: 'runningCosts', field: 'weeklyRunningCost', value: 765000, kind: 'projection', evidence: 'y', sourceUrl: 'https://example.com/b' },
      { topic: 'losses', field: 'netLoss', value: 4000000, kind: 'fact', evidence: 'z' },
      { topic: 'x', field: 'weeklyRunningCost', value: 146, kind: 'fact', sourceUrl: 'https://example.com/c' },
    ], { now: '2026-12-11T00:00:00Z' });
    assert.equal(row.detectedBy, 'money-codex-research');
    assert.equal(row.capitalization, 16000000);
    assert.equal(row.capitalizationSource, 'https://example.com/a');
    assert.equal(row.weeklyRunningCost, undefined);
    assert.equal(row.moneyClaims.length, 1);
    assert.equal(mr.buildResearchRow([{ field: 'netLoss', value: 5e6, kind: 'fact' }], { now: 'n' }), null);
  });
  it('API triggers and spend cap', () => {
    assert.ok(mr.isApiTrigger('news-hit'));
    assert.ok(mr.isApiTrigger('quarterly'));
    assert.ok(!mr.isApiTrigger('closing'));
    assert.equal(rc.apiRunsAllowed(0), Math.floor(75 / rc.API_RUN_ESTIMATE_USD));
    assert.equal(rc.apiRunsAllowed(74.5), 0);
    assert.equal(rc.apiRunsAllowed(74.3), 1);
  });
});
