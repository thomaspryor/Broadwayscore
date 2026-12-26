// BRO-10000: only the public checkout can skip files. Both follow-up scans
// need the complete private review tree, even for a targeted gather.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const readYaml = file => require('js-yaml').load(fs.readFileSync(new URL('../../' + file, import.meta.url), 'utf8'));
const steps = readYaml('.github/workflows/gather-reviews.yml').jobs['follow-up'].steps;

test('follow-up keeps the public scripts, local actions and opening-night data without downloading media', () => {
  const [checkout, ...extra] = steps.filter(s => s.uses?.startsWith('actions/checkout@'));
  assert.equal(steps[0], checkout);
  assert.equal(extra.length, 0, 'a second public checkout would undo the saving');
  assert.equal(checkout.with.ref, 'main');
  assert.equal(checkout.with.filter, undefined, 'filter overrides sparse-checkout');
  assert.notEqual(String(checkout.with['sparse-checkout-cone-mode']), 'false');
  const paths = (checkout.with['sparse-checkout'] || '').trim().split(/\s+/).sort();
  // Cone mode also materializes files directly in data/, including the outlet registry.
  assert.deepEqual(paths, ['.github/actions', 'data/opening-night', 'scripts']);
});

test('follow-up checks out all private reviews and syncs leases before scanning', () => {
  const at = action => steps.findIndex(s => s.uses === './.github/actions/' + action);
  const reviews = at('checkout-review-texts');
  const leases = at('opening-night-lease-sync');
  const scan = steps.findIndex(s => s.run?.includes('data/review-texts'));
  assert.ok(reviews > 0 && leases > reviews && scan > leases);
  const action = readYaml('.github/actions/checkout-review-texts/action.yml');
  const sparse = steps[reviews].with?.['sparse-paths'] ?? action.inputs['sparse-paths'].default;
  assert.equal(sparse, '');
});
