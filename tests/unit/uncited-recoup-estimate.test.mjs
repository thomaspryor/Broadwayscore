// BRO-9171 (Dec 16): an estimatedRecoupmentPct must cite an outlet or analyst, never our own inference.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { commercialRecordErrors, uncitedEstimateSource } = require('../../scripts/lib/commercial-record-checks.js');
const flagged = (rec) => commercialRecordErrors('x', rec).some((e) => e.includes('needs estimatedRecoupmentSource'));

test('our own inferences and missing sources are refused', () => {
  for (const src of [undefined, '', 'Inferred: 84 performances, Tony shutout', 'Estimated: ~$24M cumulative profit (57 weeks x ~$425K/week avg)', 'Deep Research: $2M+ weekly gross', 'GPT Deep Research: only ran ~4 months', 'Low end: ~5% from operating profit alone']) {
    assert.equal(flagged({ estimatedRecoupmentPct: [30, 45], estimatedRecoupmentSource: src }), true, String(src));
  }
});

test('outlets and named analysts pass; recouped records and records with no estimate are exempt', () => {
  for (const src of ['Broadway Journal (Sep 7, 2025) reported the production "hasn\'t returned any money"', 'Section C: Grosses Analysis Post confirms 10-20% recoupment estimate', 'Deep Research / Reddit Grosses Analysis (~60% recouped as of Jan 2026)', 'Reddit post-mortem: operating loss over run']) {
    assert.equal(flagged({ estimatedRecoupmentPct: [10, 20], estimatedRecoupmentSource: src }), false, src);
  }
  assert.equal(flagged({ estimatedRecoupmentPct: [80, 100], recouped: true }), false);
  assert.equal(flagged({ designation: 'Flop' }), false);
  assert.equal(uncitedEstimateSource('Playbill (May 13, 2012)'), false);
});
