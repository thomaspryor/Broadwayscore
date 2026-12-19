/**
 * BRO-8634: four metro.us (Metro US, New York) reviews sat filed as metro-uk
 * (Metro UK, London) because the aggregator label "Metro" is a metro-uk alias.
 * The rebuild then stamped them "Cross-market: London outlet" wrongProduction,
 * and that very flag (plus an "Unknown" byline and a script's
 * duplicateClearReason breadcrumb) stopped publisherDomainCorrection from ever
 * relabelling them. A metro.us URL must never stay filed under metro-uk.
 *
 * Run: node --test scripts/lib/outlet-domain-mismatch-metro-bro8634.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const {
  publisherDomainCorrection,
  applyUrlEditionCorrection,
  isLabelDerivedCrossMarketFlag,
  scanOutletDomainMismatches,
} = require_('./outlet-mismatch-heal');

const CROSS = 'Cross-market: London outlet "metro-uk" reviewing broadway show';

// Shapes of the real specimens (1984-2017, machinal-2014).
const unknownByline = () => ({
  showId: '1984-2017', outletId: 'metro-uk', outlet: 'Metro', criticName: 'Unknown',
  url: 'https://www.metro.us/things-to-do/new-york/1984-on-broadway', source: 'playbill-verdict',
  wrongProduction: true, wrongProductionNote: CROSS,
});
const scriptBreadcrumb = () => ({
  showId: 'machinal-2014', outletId: 'metro-uk', outlet: 'Metro', criticName: 'Unknown', // placeholder: no critic-registry read
  url: 'https://www.metro.us/newyork/entertainment/arts/2014/01/16/theater-rebecca-hall-will-make-or-break-machinal/',
  source: 'bww-reviews', wrongProduction: true, wrongProductionNote: CROSS, duplicateOf: null,
  duplicateClearReason: 'audit-duplicate-of-url-mismatch.js (--fix) on 2026-05-25: sibling metro--michelle-murphy.json no longer exists',
});

test('a metro.us URL filed under metro-uk relabels to metro-us despite its label-derived cross-market flag', () => {
  for (const d of [unknownByline(), scriptBreadcrumb()]) {
    const fix = publisherDomainCorrection(d);
    assert.ok(fix, `${d.showId}: expected a correction`);
    assert.equal(fix.outletId, 'metro-us');
    assert.equal(fix.clearsLabelFlag, true);
  }
});

test('applying the relabel clears the cross-market flag the old label caused', () => {
  const d = unknownByline();
  const fix = applyUrlEditionCorrection(d, '2026-12-01');
  assert.equal(fix.outletId, 'metro-us');
  assert.equal(d.outletId, 'metro-us');
  assert.equal(d.outlet, 'Metro US');
  assert.equal(d.wrongProduction, undefined);
  assert.equal(d.wrongProductionNote, undefined);
  assert.match(d.wrongProductionAutoCleared, /metro-uk -> metro-us/);
});

test('a human or content wrongProduction verdict still blocks the relabel', () => {
  for (const extra of [
    { wrongProductionOverride: true },
    { wrongProductionManualClear: true },
    { wrongProductionProvenance: 'content' },
    { wrongProductionReason: 'review is of the 2003 West End run' },
    { wrongProductionNote: 'Different production (date)' },
  ]) {
    const d = { ...unknownByline(), ...extra };
    assert.equal(isLabelDerivedCrossMarketFlag(d), false, JSON.stringify(extra));
    assert.equal(publisherDomainCorrection(d), null, JSON.stringify(extra));
  }
});

test('an ensemble wrong-production consensus or a high-confidence content verdict keeps the flag', () => {
  const consensus = { ...unknownByline(), rejectionReason: 'wrong_production', rejectedBy: 'ensemble-scoreability-check', rejectionAgreeCount: 3 };
  assert.equal(isLabelDerivedCrossMarketFlag(consensus), false);
  const cv = { ...unknownByline(), contentVerification: { wrongProduction: true, confidence: 'high' } };
  assert.equal(isLabelDerivedCrossMarketFlag(cv), false);
  assert.equal(publisherDomainCorrection(cv), null);
});

test('a human duplicateClearReason is still an operator assertion', () => {
  const d = { ...scriptBreadcrumb(), duplicateClearReason: 'manual: confirmed this is the Metro London piece' };
  assert.equal(publisherDomainCorrection(d), null);
});

test('a metro.co.uk URL filed under metro-uk is left alone', () => {
  const d = { ...unknownByline(), url: 'https://metro.co.uk/2017/06/23/1984-review/' };
  assert.equal(publisherDomainCorrection(d), null);
});

test('scanOutletDomainMismatches reports the misfile and passes once relabelled', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8634-'));
  try {
    fs.mkdirSync(path.join(root, '1984-2017'));
    const file = path.join(root, '1984-2017', 'metro-uk--unknown.json');
    fs.writeFileSync(file, JSON.stringify(unknownByline()));
    fs.writeFileSync(path.join(root, '1984-2017', 'broken.json'), '{not json');
    const { hits, errors, scanned } = scanOutletDomainMismatches({ reviewTextsDir: root, showDirs: ['1984-2017', 'no-such-show'] });
    assert.equal(scanned, 1);
    assert.equal(errors.length, 2, 'unreadable file and missing dir are reported, not skipped');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].from, 'metro-uk');
    assert.equal(hits[0].to, 'metro-us');
    const fixed = unknownByline();
    applyUrlEditionCorrection(fixed, '2026-12-01');
    fs.writeFileSync(file, JSON.stringify(fixed));
    assert.equal(scanOutletDomainMismatches({ reviewTextsDir: root, showDirs: ['1984-2017'] }).hits.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
