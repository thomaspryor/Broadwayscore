// BRO-9604 class guard: every exclusion reason rebuild-all-reviews.js logs must be
// classified in stage-latency.js (terminal, terminal-when-abandoned, or non-terminal
// on purpose). An unclassified reason would page as "opening-night reviews stuck".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const sl = require('./lib/stage-latency.js');
const src = fs.readFileSync(path.join(import.meta.dirname, 'rebuild-all-reviews.js'), 'utf8');

// Literal reasons, plus those routed through logPostDedupExclusion and the dupe guard's return values.
const reasons = [...new Set([
  ...src.matchAll(/(?:logExclusion|logPostDedupExclusion)\(\s*["']([A-Za-z]+)["']/g),
  ...src.matchAll(/["'](skipped[A-Za-z]*(?:Dedup|Dupe|Duplicate[A-Za-z]*))["']/g),
].map(m => m[1]))];

test('rebuild logs a plausible number of literal exclusion reasons', () => {
  assert.ok(reasons.length > 40, `found ${reasons.length}`);
});

test('every logged exclusion reason is classified', () => {
  const unclassified = reasons.filter(r => !sl.TERMINAL_EXCLUSION_REASONS.has(r)
    && !sl.TERMINAL_WHEN_ABANDONED_REASONS.has(r) && !sl.NON_TERMINAL_EXCLUSION_REASONS.has(r));
  assert.deepEqual(unclassified, [], 'classify in scripts/lib/stage-latency.js: terminal (junk) or NON_TERMINAL_EXCLUSION_REASONS (a real review may sit behind it)');
});

test('no reason is both terminal and non-terminal', () => {
  const both = [...sl.NON_TERMINAL_EXCLUSION_REASONS].filter(r => sl.TERMINAL_EXCLUSION_REASONS.has(r) || sl.TERMINAL_WHEN_ABANDONED_REASONS.has(r));
  assert.deepEqual(both, []);
});

test('BRO-8871/BRO-9599 shapes: inherited-flag duplicate and abandoned unscored stub emit excluded', () => {
  const base = { url: 'https://x.test/a', outletId: 'o', firstSeenAt: new Date().toISOString() };
  assert.equal(sl.shouldEmitExcludedStage('skippedDuplicateOfInheritedFlag', base), true);
  assert.equal(sl.shouldEmitExcludedStage('skippedDuplicateTextInheritedFlag', base), true);
  assert.equal(sl.shouldEmitExcludedStage('skippedNoScore', base), false);
  assert.equal(sl.shouldEmitExcludedStage('skippedNoScore', { ...base, fetchDiscoveryAbandoned: true }), true);
});
