import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { shouldResolveStarBandAlert } = require('./lib/star-band-alert-decision.js');

test('clean or report-only-only runs resolve the alert', () => {
  assert.equal(shouldResolveStarBandAlert([]), true);
  assert.equal(shouldResolveStarBandAlert([{ kind: 'false-truncation' }]), true);
});
test('actionable findings keep it open', () => {
  assert.equal(shouldResolveStarBandAlert([{ kind: 'clobbered' }]), false);
  assert.equal(shouldResolveStarBandAlert([{ kind: 'false-truncation' }, { kind: 'unanchored' }]), false);
});
test('detector wires the decision to resolveCondition (class guard)', () => {
  const src = fs.readFileSync(new URL('./detect-star-band-regressions.js', import.meta.url), 'utf8');
  assert.match(src, /shouldResolveStarBandAlert\(findings\)/);
  assert.match(src, /resolveCondition\('star-band:regressions'/);
});

// BRO-9421 class guard: an auto-repaired (--apply) run is an info receipt, never a card-filing task row.
const { buildStarBandAlert } = require('./lib/star-band-alert-decision.js');
test('applied run is an info receipt; dry run stays actionable (BRO-9421)', () => {
  const f = [{ kind: 'unanchored', file: 'a/b.json', detail: 'x' }];
  const base = { actionable: f, byKind: { unanchored: 1, 'false-truncation': 5 }, byMarket: { broadway: 1 } };
  const applied = buildStarBandAlert({ ...base, apply: true });
  assert.equal(applied.info, true);
  assert.equal(applied.conditionKey, 'star-band:regressions');
  assert.doesNotMatch(applied.description, /false-truncation/);
  assert.equal(buildStarBandAlert({ ...base, apply: false }).info, false);
});
test('detector routes through buildStarBandAlert, no inline routeAlert payload (BRO-9421)', () => {
  const src = fs.readFileSync(new URL('./detect-star-band-regressions.js', import.meta.url), 'utf8');
  assert.match(src, /routeAlert\(buildStarBandAlert\(/);
});
