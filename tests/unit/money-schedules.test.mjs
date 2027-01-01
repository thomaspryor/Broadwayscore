// BRO-9171 follow-up: monthly research cap, Codex merge/rotation, closing-date blind-spot audit.
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const budget = require('../../scripts/money-research-budget.js');
const codex = require('../../scripts/money-research-codex.js');
const audit = require('../../scripts/audit-closing-date-claims.js');

const rc = require('../../scripts/lib/research-cost.js');

describe('monthly money-research cap', () => {
  const log = [
    { cost: 40, timestamp: '2026-12-02T00:00:00Z' },
    { cost: 30, timestamp: '2026-12-10T00:00:00Z' },
    { cost: 500, timestamp: '2026-11-30T23:59:59Z' },
    { status: 'timeout', timestamp: '2026-12-11T00:00:00Z' },
    null,
  ];
  it('counts only this UTC month', () => {
    assert.equal(budget.monthToDateSpend(log, '2026-12-14T08:00:00Z'), 70);
    assert.equal(budget.monthToDateSpend(log, '2027-01-01T00:00:00Z'), 0);
  });
  it('a dearer model needs more room left under the cap (BRO-10487)', () => {
    assert.ok(rc.runEstimateUsd('gpt-5.6-sol') > 1 && rc.runEstimateUsd('gpt-6.2-sol') <= rc.API_RUN_ESTIMATE_USD);
    const near = [{ cost: 74.2, timestamp: '2026-12-02T00:00:00Z' }];
    assert.equal(budget.monthlyRunsLeft(near, '2026-12-14T08:00:00Z', 0, 'gpt-6.2-sol'), 1);
    assert.equal(budget.monthlyRunsLeft(near, '2026-12-14T08:00:00Z', 0, 'gpt-5.6-sol'), 0);
  });
  it('stops once a run would cross $75, including spend inside the current run', () => {
    assert.equal(budget.monthlyRunsLeft(log, '2026-12-14T08:00:00Z'), Math.floor(5 / rc.API_RUN_ESTIMATE_USD)); // $5 left
    assert.equal(budget.monthlyRunsLeft(log, '2026-12-14T08:00:00Z', 4.5), 0);
    assert.equal(budget.monthlyRunsLeft([], '2026-12-14T08:00:00Z'), Math.floor(75 / rc.API_RUN_ESTIMATE_USD));
  });
});

describe('cost log read and wiring (review fixes)', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  it('a missing log is no spend; a malformed or non-list log throws instead of reopening the budget', () => {
    assert.deepEqual(budget.readCostLog(path.join(dir, 'none.json')), []);
    fs.writeFileSync(path.join(dir, 'bad.json'), '{oops');
    assert.throws(() => budget.readCostLog(path.join(dir, 'bad.json')));
    fs.writeFileSync(path.join(dir, 'obj.json'), '{"a":1}');
    assert.throws(() => budget.readCostLog(path.join(dir, 'obj.json')), /not a list/);
  });
  it('deep-research-commercial.js checks the cap before and during the run and writes the log after every show', () => {
    const src = fs.readFileSync(new URL('../../scripts/deep-research-commercial.js', import.meta.url), 'utf8');
    assert.ok((src.match(/monthlyRunsLeft\(/g) || []).length >= 2, 'cap checked at start and in the loop');
    assert.match(src, /flushCostLog\(\);\n\s*\/\/ Rate limit between shows/, 'log flushed inside the per-show loop');
    assert.match(src, /for \(const slug of targetSlugs\) \{\n\s*flushCostLog\(\);/, 'flushed at loop start too, so rows before a continue are written');
    assert.doesNotMatch(src, /catch \(e\) \{ \/\* first run \*\/ \}/, 'no silent cost-log read');
  });
});

describe('codex research merge and rotation', () => {
  const row = { detectedBy: 'money-codex-research', confidence: 'medium', moneyClaims: [{ field: 'closingDate', value: '2028-01-16' }, { field: 'capitalization', value: 12200000 }], capitalization: 12200000 };
  it('appends new claims to another detector row and keeps its provenance', () => {
    const ex = { detectedBy: 'money-news-watch', confidence: 'high', moneyClaims: [{ field: 'capitalization', value: 12200000 }], capitalization: 11500000 };
    const m = codex.mergeCodexRow(ex, row);
    assert.equal(m.detectedBy, 'money-news-watch');
    assert.equal(m.capitalization, 11500000);
    assert.deepEqual(m.moneyClaims.map(c => c.value), [12200000, '2028-01-16']);
  });
  it('never fills row-level figures into another detector row, and each claim keeps its own detector and source', () => {
    const ex = { detectedBy: 'money-news-watch', confidence: 'high', sourceUrl: 'https://news.example/a', moneyClaims: [{ field: 'closingDate', value: '2027-07-04' }] };
    const m = codex.mergeCodexRow(ex, { ...row, sourceUrl: 'https://codex.example/b', moneyClaims: [{ field: 'capitalization', value: 12200000, sourceUrl: 'https://codex.example/b' }, { field: 'x', value: { a: 1 } }, { field: 'x', value: { a: 2 } }] });
    assert.equal(m.capitalization, undefined);
    assert.equal(m.confidence, 'high');
    assert.deepEqual(m.moneyClaims.map(c => [c.field, c.detectedBy, c.sourceUrl || null]), [
      ['closingDate', 'money-news-watch', 'https://news.example/a'],
      ['capitalization', 'money-codex-research', 'https://codex.example/b'],
      ['x', 'money-codex-research', 'https://codex.example/b'],
      ['x', 'money-codex-research', 'https://codex.example/b'],
    ]);
  });
  it('treats a deep-research row with no detectedBy as another detector row', () => {
    const ex = { model: 'o4-mini-deep-research', confidence: 'high', capitalization: 9e6 };
    const m = codex.mergeCodexRow(ex, row);
    assert.equal(m.capitalization, 9e6);
    assert.equal(m.confidence, 'high');
    assert.equal(m.detectedBy, undefined);
    assert.equal(m.moneyClaims.length, 2);
  });
  it('takes the codex row over its own earlier row', () => {
    assert.equal(codex.mergeCodexRow(undefined, row).moneyClaims.length, 2);
  });
  it('rotation walks the whole queue across days', () => {
    const q = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    assert.deepEqual(codex.queueSlice(q, 3, null), ['a', 'b', 'c']);
    const seen = new Set();
    for (let d = 0; d < 7; d++) for (const s of codex.queueSlice(q, 3, new Date(Date.UTC(2026, 11, 1 + d)).toISOString())) seen.add(s);
    assert.equal(seen.size, q.length);
    assert.deepEqual(codex.queueSlice(['a'], 5, '2026-12-14T00:00:00Z'), ['a']);
  });
});

describe('closing-date blind spots (Operation Mincemeat 13th extension)', () => {
  // State on 2026-12-08: shows.json still said Jul 4 2027, the allowlist held that date as verified, and the
  // money pipeline had the Jan 16 2028 announcement. audit-closing-dates.yml reported MATCH.
  const shows = [
    { id: 'operation-mincemeat-2025', slug: 'operation-mincemeat', status: 'open', closingDate: '2027-07-04' },
    { id: 'oh-mary-2024', slug: 'oh-mary', status: 'open', closingDate: '2027-07-10' },
    { id: 'gone-2020', slug: 'gone', status: 'closed', closingDate: '2026-01-01' },
  ];
  const pending = { shows: { 'operation-mincemeat': { moneyClaims: [{ field: 'closingDate', value: '2028-01-16', kind: 'fact', sourceUrl: 'https://omdkc.com/x' }] }, gone: { moneyClaims: [{ field: 'closingDate', value: '2027-01-01' }] } } };
  const config = { ambiguousAllowlist: { entries: {
    'operation-mincemeat-2025': { verifiedStored: '2027-07-04', verifiedAt: '2026-08-01' },
    'oh-mary-2024': { verifiedStored: '2027-07-10', verifiedAt: '2026-12-01' },
  } } };
  it('flags a sourced later closing date the site does not show', () => {
    const r = audit.unappliedExtensions(shows, pending, { entries: [{ slug: 'operation-mincemeat', url: 'u', fields: { closingDate: '2028-01-16' } }] }, '2026-12-08');
    assert.deepEqual(r.map(x => [x.id, x.claimed]), [['operation-mincemeat-2025', '2028-01-16']]);
  });
  it('is quiet once the date is applied', () => {
    const fixed = shows.map(s => s.id === 'operation-mincemeat-2025' ? { ...s, closingDate: '2028-01-16' } : s);
    assert.equal(audit.unappliedExtensions(fixed, pending, {}, '2026-12-08').length, 0);
  });
  it('flags an allowlisted far-future date nobody re-checked in 90 days', () => {
    assert.deepEqual(audit.staleAllowlist(config, shows, '2026-12-08').map(x => x.id), ['operation-mincemeat-2025']);
    assert.equal(audit.staleAllowlist(config, shows, '2026-12-08', 200).length, 0);
  });
});
