import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildWeeklyCheck, buildMonthlyReport, autoModes } = require('../../scripts/lib/expense-report.js');
const { buildWeeklyHtml, buildMonthlyHtml } = require('../../scripts/lib/expense-report-email.js');
const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test('inventory covers the owner reports and records an improvement for each', () => {
  const doc = read('docs/specs/owner-digests-inventory.md');
  for (const name of ['Morning digest', 'Opening digest', 'Daily Digest', 'Traffic', 'Social', 'Ticket revenue', 'iPhone app', 'Weekly expenses', 'Monthly expenses', 'Predict the Score weekly', 'Brand mentions', 'Owner decisions', 'Inbox check']) {
    assert.match(doc, new RegExp(`\\| ${name} \\|[^\\n|]+\\|[^\\n|]+\\|`), name);
  }
  assert.match(doc, /traffic and social email threads/i);
});

test('expense templates render and their scheduled caller is wired for both modes', () => {
  const expenses = [{ date: '2026-11-05', vendorKey: 'host', vendor: 'Host', kind: 'subscription', category: 'hosting', amountUsd: 20, amountBusiness: 20 }];
  assert.match(buildWeeklyHtml(buildWeeklyCheck({ expenses, asOf: '2026-12-21' })), /Costs|spending|Spending/);
  assert.match(buildMonthlyHtml(buildMonthlyReport({ expenses, revenue: [], month: '2026-11' })), /November/);
  assert.deepEqual(autoModes('2027-02-01').sort(), ['monthly', 'weekly']);
  assert.match(read('.github/workflows/finance-ingest.yml'), /node scripts\/send-expense-report\.js --auto/);
  assert.match(read('scripts/send-expense-report.js'), /autoModes/);
});
