// BRO-10320: check-corpus-drift.yml marks multi-critic outlets by itself. Without this line the daily audit files a
// card each time an outlet's second writer shows up (31 alerts from 2026-11-09 to 2027-01-01).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const yml = readFileSync(new URL('../../.github/workflows/check-corpus-drift.yml', import.meta.url), 'utf8');

test('the corpus-drift job heals the registry before the step that commits it', () => {
  const steps = yml.split(/\n(?= {6}- name: )/);
  const step = steps.find((s) => /^\s*(?!#).*audit-default-critic-diversity\.js --heal/m.test(s));
  assert.ok(step, 'no step runs audit-default-critic-diversity.js --heal');
  const at = (re) => step.search(re);
  assert.ok(at(/audit-default-critic-diversity\.js --heal/) < at(/git add data\/outlet-registry\.json/), 'the heal must run before the commit');
  assert.match(step, /PUSH_RECONCILE_MERGED_JSON: '1'/);
  const texts = steps.findIndex((s) => /uses: \.\/\.github\/actions\/checkout-review-texts/.test(s));
  assert.ok(texts >= 0 && texts < steps.indexOf(step), 'the review files must be checked out first');
});
