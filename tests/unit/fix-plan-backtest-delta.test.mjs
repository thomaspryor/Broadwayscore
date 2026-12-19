import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { closingWatchDelta } = require('../../scripts/lib/fix-plan-backtest-delta.js');
const edit = { type: 'data-edit', file: 'commercial.json' };

test('commercial plan compares both actual inputs and highlights a changed share', () => {
  const before = { cost: 1000000 }, after = { cost: null };
  const seen = [];
  const run = (input) => { seen.push(input); return input.cost ? { cutoff: '2026-11-09', inWindow: 55, forecasts: 79, share: 55 / 79 } : { cutoff: '2026-11-09', inWindow: 54, forecasts: 79, share: 54 / 79 }; };
  assert.match(closingWatchDelta([edit], before, after, run), /before 55\/79 \(69\.62%\); after 54\/79 \(68\.35%\).*changed/);
  assert.deepEqual(seen, [before, after]);
  assert.match(closingWatchDelta([edit], before, before, run), /unchanged/);
  assert.equal(closingWatchDelta([{ type: 'data-edit', file: 'shows.json' }], before, after, run), null);
});

test('plan dry run invokes the comparison on completed data', () => {
  const source = fs.readFileSync(new URL('../../scripts/new-fix-plan.js', import.meta.url), 'utf8');
  assert.match(source, /dryRun && raw\.some/);
  assert.match(source, /closingWatchDelta\(actions, beforeBacktest, afterBacktest, backtest\.runClosingWatchBacktest\)/);
  assert.match(source, /commercial: cache\['commercial\.json'\]\.shows/);
});
