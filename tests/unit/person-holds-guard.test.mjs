// BRO-9400 (owner 2026-12-15): nothing in the data and site pipelines waits for a person. A new hold that hands work to
// a person fails here; settle it with a model vote, or mark a real owner call with `// person-hold-ok: <why>`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { sitesIn, collect, loadBaseline, freshSites } = require('../../scripts/audit-person-holds.js');

test('each machine route to a person is found; comments and annotated owner calls are not', () => {
  const src = [
    "row.requiresHumanReview = true;",
    "labels: ['needs-manual-review'],",
    "await routeAlert({ conditionKey: 'x', decision: true });",
    "const body = `DECISION NEEDED: pick one`;",
    "// requiresHumanReview = true in a comment",
    " * DECISION NEEDED in a doc block",
    "await routeAlert({ decision: true }); // person-hold-ok: spending money is the owner's call",
    "// person-hold-ok: an email to real readers needs the owner",
    "const t = 'DECISION NEEDED';",
    "row.requiresHumanReview = false;",
  ].join('\n');
  assert.deepEqual(sitesIn(src).map((s) => `${s.kind}:${s.line}`), ['human-review-flag:1', 'manual-review-label:2', 'owner-decision:3', 'decision-needed:4']);
});

test('a log string that hands a case to a person is found; a plain mention in a comment is not (BRO-9550)', () => {
  const src = [
    "console.error(`Breaker tripped, holding all ${n} patch(es) this run for manual review.`);",
    "console.log('  ⚠️ transfer detection ambiguous: link manually');",
    "reason: 'possible joint credit, needs a human',",
    "// a comment that says needs a human is not a site",
    "console.log('settled nightly by resolve-date-guard-holds.js');",
  ].join('\n');
  assert.deepEqual(sitesIn(src).map((s) => `${s.kind}:${s.line}`), ['needs-a-human-text:1', 'needs-a-human-text:2', 'needs-a-human-text:3']);
});

test('a file-level annotation covers only its own kind, inside prompt text', () => {
  const src = [
    "// person-hold-ok-file manual-review-label: a classifier label the model vote settles",
    "const prompt = `pick one:",
    "- \"needs-manual-review\" when unsure`;",
    "row.requiresHumanReview = true;",
  ].join('\n');
  assert.deepEqual(sitesIn(src).map((s) => `${s.kind}:${s.line}`), ['human-review-flag:4']);
  assert.deepEqual(sitesIn("// person-hold-ok-file manual-review-label: short\nx = 'needs-manual-review';").length, 1);
});

test('only growth past the baseline counts as new', () => {
  assert.deepEqual(freshSites({ 'owner-decision|a.js': 2, 'decision-needed|b.js': 1 }, { 'owner-decision|a.js': 2 }), ['decision-needed|b.js (+1)']);
  assert.deepEqual(freshSites({ 'owner-decision|a.js': 3 }, { 'owner-decision|a.js': 2 }), ['owner-decision|a.js (+1)']);
  assert.deepEqual(freshSites({ 'owner-decision|a.js': 1 }, { 'owner-decision|a.js': 2 }), []);
});

test('no NEW person-hold sites in scripts/ beyond the 2026-12-15 baseline', () => {
  assert.deepEqual(freshSites(collect(), loadBaseline()), []);
});

test('budget decisions are explicitly identified as owner spending calls', () => {
  const counts = collect();
  assert.equal(counts['owner-decision|scripts/check-provider-spend.js'] || 0, 0);
  assert.equal(counts['owner-decision|scripts/check-linear-cap.js'] || 0, 0);
});
