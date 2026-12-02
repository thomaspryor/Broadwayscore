import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { shouldAutoClearWrongProductionPriorRun } = require('../../scripts/lib/wrong-production-autoclear');
const actions = require('../../data/pending-fixes/bro-8615.json').plan.actions;

test('1536 prior-run plan protects date-flagged reviews from being counted', () => {
  const priorRun = actions.find(a => a.showId === '1536-west-end-2026' && a.field === 'priorRuns');
  assert.ok(priorRun);
  const show = { priorRuns: priorRun.newValue };
  const files = [
    'guardian--miriam-gillinson.json', 'timeout-london--andrzej-lukowski.json',
    'times-uk--clive-davis.json', 'london-theatre--marianka-swain.json',
    'theatre-weekly--greg-stewart.json', 'londontheatre1--chris-omaweng.json',
  ];
  for (const file of files) {
    const review = { wrongProduction: true, wrongProductionNote: 'Date guard: early review', publishDate: '2025-05-20' };
    assert.equal(shouldAutoClearWrongProductionPriorRun(review, show), true, file);
    const action = actions.find(a => a.file === `1536-west-end-2026/${file}` && a.field === 'wrongProductionReason');
    assert.ok(action, `missing protection for ${file}`);
    assert.equal(shouldAutoClearWrongProductionPriorRun({ ...review, wrongProductionReason: action.newValue }, show), false, file);
  }
});
