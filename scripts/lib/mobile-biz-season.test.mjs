import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
const require = createRequire(import.meta.url);
require('tsx/cjs');
const { buildBizMobile } = require('../../src/lib/mobile-biz.ts');

const args = {
  generatedAt: 'fixed', headline: { productions: 0, recouped: 0, disclosedCapitalization: 0, disclosedCount: 0 },
  freshness: null, recouped: [], approaching: [], closingWatch: [], atRisk: [], allOpen: [],
  showOf: () => null, rowOf: () => { throw new Error('unexpected row'); },
};
const panel = {
  season: '2026-27',
  scoreboard: { season: '2026-27', columns: [{ key: 'current', lines: ['This season', 'so far'] }], rows: [{ label: 'Opened', values: ['12'] }], capital: [{ label: 'Raised', values: ['$100M'] }], projection: [{ value: '30', label: 'Projected openings', sub: null }] },
  box: { isSeason: true, heading: 'Box Office This Season', tiles: [{ value: '$200M', label: 'Gross', sub: null }], whyHead: 'Why gross is down', context: 'Context', findings: [{ lead: 'Fewer shows', body: 'Details' }], rowsHead: 'Shows', rows: [], total: '$200M', first: '2026-05-25', last: '2026-12-20', weeks: 30 },
};

test('season panel retains web table, projections, box office and explanation', () => {
  const result = buildBizMobile({ ...args, seasonPanel: panel });
  assert.deepEqual(result.seasonPanel, panel);
  assert.ok(gzipSync(JSON.stringify(result), { level: 9 }).length < 30 * 1024);
});

test('unavailable web panel remains explicitly empty', () => {
  const empty = { season: '', scoreboard: null, box: null };
  assert.deepEqual(buildBizMobile({ ...args, seasonPanel: empty }).seasonPanel, empty);
});
